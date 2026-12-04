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
import { CLEANUP_PAGE_SIZE, STATE_INDEX, type Clock } from './constants';
import { indexMissing, readCheckpoint, readGeneration } from './indices';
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
  /** The generation this pass was bound to is gone; no event of another one was deleted. */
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

/** The expired leading events of the generation at `index`; `empty` if nothing was published. */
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
 * (`DurableLog.tla`: CleanStart, CleanFence, CleanDelete): raise the fence over the page, then
 * delete exact versions. A crash or failure anywhere leaves at most a fence without deletes (a
 * false history-lost signal), never a delete without a fence. Concurrent cleaners are harmless:
 * fences are maxima and deletes are conditional.
 *
 * The pass is bound to the generation it starts with: the fence is that generation's, and the
 * checkpoint, the search and the deletes go to its concrete index, by a name no later generation
 * has. If the log is replaced meanwhile, they find no index instead of the new generation
 * (which is how a replacement is noticed: there is no separate `CleanRecheck` read).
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
  const { uuid, index } = await readGeneration(client);
  const replaced = (): CleanupResult => {
    logger.error(
      `Pubsub cleanup stopped: the events index "${index}" (${uuid}) it was cleaning is gone. ` +
        'No event of another index was deleted.'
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

/**
 * §6 step 6 (v4): deletes node-scope cursors whose own `touched_at` is older than retention. Live
 * nodes touch their cursors at start, on every lazy persist and at least hourly; the delete is
 * conditional on the version read, so a node that touches in between keeps its cursor.
 * Resolves with the number of cursors deleted.
 */
export const collectAbandonedCursors = async ({
  client,
  logger,
  clock,
  retention,
}: Omit<CleanupOptions, 'budget'>): Promise<number> => {
  const response = await client.search({
    index: STATE_INDEX,
    query: {
      bool: {
        filter: [
          { term: { type: 'cursor' } },
          { exists: { field: 'node' } },
          { range: { touched_at: { lt: new Date(clock.wall() - retention).toISOString() } } },
        ],
      },
    },
    size: 10_000,
    seq_no_primary_term: true,
    _source: false,
  });
  const { hits } = response.hits;
  if (hits.length === 0) return 0;

  const result = await client.bulk({
    operations: hits.map(({ _id, _seq_no, _primary_term }) => ({
      delete: { _index: STATE_INDEX, _id, if_seq_no: _seq_no, if_primary_term: _primary_term },
    })),
  });
  let deleted = 0;
  result.items.forEach((item) => {
    if (item.delete?.result === 'deleted') deleted++;
    else if (item.delete?.error && item.delete.status !== 404 && item.delete.status !== 409) {
      logger.warn(`Pubsub cleanup could not delete a node cursor: ${item.delete.error.reason}`);
    }
  });
  return deleted;
};
