/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Logger } from '@kbn/logging';
import { CLEANUP_PAGE_SIZE, type Clock } from './constants';
import { indexMissing, readCheckpoint, readEventsIndex } from './indices';
import { raiseFence } from './state_store';

export interface CleanupOptions {
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly clock: Clock;
  /** Retention in ms. */
  readonly retention: number;
  /** Time budget in ms. */
  readonly budget: number;
}

/** Why a cleanup pass ended. */
export type CleanupStop =
  /** Nothing has been published. */
  | 'empty'
  | 'nothing_expired'
  /** The page ended the expired prefix. */
  | 'done'
  /** The events index this pass started on is gone or was replaced; no event of another was deleted. */
  | 'log_replaced'
  /** Some deletes failed; the next pass retries them instead of searching again now. */
  | 'deletes_failed'
  | 'budget';

export interface CleanupResult {
  /** Events this pass deleted. */
  readonly deleted: number;
  readonly stopped: CleanupStop;
}

/**
 * The leading run of `hits` (ascending `_seq_no`) accepted more than `retention` ago. It ends at
 * the first younger or undated event, so a skewed publisher clock delays deletion and never lets
 * the fence jump over a young event; a future-dated event counts as accepted now.
 */
export const expiredPrefix = <T extends { readonly _source?: { readonly accepted_at?: string } }>(
  hits: readonly T[],
  now: number,
  retention: number
): T[] => {
  const cutoff = now - retention;
  const firstYoung = hits.findIndex((hit) => {
    const acceptedAt = Date.parse(hit._source?.accepted_at ?? '');
    return Number.isNaN(acceptedAt) || Math.min(acceptedAt, now) >= cutoff;
  });
  return firstYoung === -1 ? [...hits] : hits.slice(0, firstYoung);
};

/** The expired leading events of the events index at `index`; `empty` if nothing was published. */
const expiredPage = async (
  { client, clock, retention }: Pick<CleanupOptions, 'client' | 'clock' | 'retention'>,
  index: string
) => {
  const checkpoint = await readCheckpoint(client, { index });
  if (checkpoint < 0) return 'empty' as const;
  const response = await client.fleet.search<{ accepted_at: string }>({
    index,
    wait_for_checkpoints: [checkpoint],
    allow_partial_search_results: false,
    query: { range: { _seq_no: { lte: checkpoint } } },
    sort: [{ _seq_no: { order: 'asc' } }],
    size: CLEANUP_PAGE_SIZE,
    seq_no_primary_term: true,
    track_total_hits: false,
    _source: ['accepted_at'],
  });
  if (response.timed_out || response._shards.failed > 0) {
    throw new Error('cleanup search failed');
  }
  return expiredPrefix(response.hits.hits, clock.wall(), retention);
};

/**
 * Deletes the leading `_seq_no` prefix of expired events (§6), a page at a time, in a fixed order
 * (`DurableLog.tla`: CleanIdentity, CleanCheckpoint, CleanSearch, CleanRaise, CleanRecheck,
 * CleanDelete): raise the fence over the page, re-check the events index UUID, then delete exact
 * versions. A crash or failure anywhere leaves at most a fence without deletes (a false
 * history-lost signal), never a delete without a fence. Concurrent cleaners are harmless: fences
 * are maxima and deletes are conditional.
 *
 * Deletes go to the fixed concrete index name (`.kibana_pubsub_events_001`). Re-checking the
 * events index UUID immediately before the bulk delete stops if the index was replaced meanwhile.
 * An index replaced in the narrow window between that re-check and the bulk delete applying is
 * the accepted §13 disaster case (see `Alias` / `ReusedName` in `DurableLog.tla`); a third UUID
 * read after the deletes makes it visible in the logs rather than silent.
 */
export const runCleanup = async ({
  client,
  logger,
  clock,
  retention,
  budget,
}: CleanupOptions): Promise<CleanupResult> => {
  const started = clock.monotonic();
  let deleted = 0;
  const stop = (stopped: CleanupStop): CleanupResult => ({ deleted, stopped });
  const { uuid, index } = await readEventsIndex(client);
  const replaced = (): CleanupResult => {
    logger.error(
      `Pubsub cleanup stopped: the events index "${index}" (${uuid}) it was cleaning is gone or ` +
        'was replaced. No event of another index was deleted.'
    );
    return stop('log_replaced');
  };
  while (clock.monotonic() - started < budget) {
    const page = await expiredPage({ client, clock, retention }, index).catch((error) => {
      if (indexMissing(error)) return 'replaced' as const;
      throw error;
    });
    if (page === 'replaced') return replaced();
    if (page === 'empty') return stop('empty');
    if (page.length === 0) return stop('nothing_expired');

    await raiseFence(client, uuid, page[page.length - 1]._seq_no as number);
    // CleanRecheck: the concrete name is fixed, so confirm the UUID still matches right before
    // deleting. A replacement between this check and the bulk delete is the accepted §13 disaster.
    const current = await readEventsIndex(client).catch((error) => {
      if (indexMissing(error)) return undefined;
      throw error;
    });
    if (current?.uuid !== uuid) return replaced();

    const result = await client.bulk({
      operations: page.map((hit) => ({
        delete: {
          _index: index,
          _id: hit._id,
          if_seq_no: hit._seq_no,
          if_primary_term: hit._primary_term,
        },
      })),
    });
    const errors = result.items.flatMap(({ delete: item }) => (item?.error ? [item] : []));
    deleted += result.items.filter((item) => item.delete?.result === 'deleted').length;
    if (errors.some(({ error }) => error?.type === 'index_not_found_exception')) return replaced();
    // Detection, not prevention: if the index was replaced while the deletes ran, some of them may
    // have applied to it (only for a document with the same id, _seq_no and primary term). Say so.
    const after = await readEventsIndex(client).catch((error) => {
      if (indexMissing(error)) return undefined;
      throw error;
    });
    if (after?.uuid !== uuid) {
      logger.error(
        `Pubsub cleanup: the events index "${index}" was replaced while ${page.length} deletes ` +
          `were applied (${uuid} → ${after?.uuid ?? 'missing'}); events of the new index with ` +
          'matching versions may have been deleted.'
      );
      return stop('log_replaced');
    }
    // 404 and 409: another cleaner deleted it first.
    const failures = errors.filter(({ status }) => status !== 404 && status !== 409);
    if (failures.length > 0) {
      const [{ error }] = failures;
      logger.warn(
        `Pubsub cleanup could not delete ${failures.length} events: ${error?.reason ?? error?.type}`
      );
      return stop('deletes_failed');
    }
    if (page.length < CLEANUP_PAGE_SIZE) return stop('done');
  }
  return stop('budget');
};
