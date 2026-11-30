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
import { CLEANUP_PAGE_SIZE, EVENTS_INDEX, STATE_INDEX, type Clock } from './constants';
import { readCheckpoint } from './consumer_loop';
import { requireLogInfo } from './indices';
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

/**
 * Deletes the leading `_seq_no` prefix of expired events (§6), raising the fence before deleting.
 * Concurrent cleaners are harmless: fences are maxima and deletes are conditional.
 * Resolves with the number of events deleted.
 */
export const runCleanup = async ({
  client,
  logger,
  clock,
  retention,
  budget,
}: CleanupOptions): Promise<number> => {
  const started = clock.monotonic();
  let deleted = 0;
  while (clock.monotonic() - started < budget) {
    const { uuid } = await requireLogInfo(client);
    const checkpoint = await readCheckpoint(client);
    if (checkpoint < 0) break;

    const response = await client.fleet.search<{ accepted_at: string }>({
      index: EVENTS_INDEX,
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

    // Stop at the first young event: a skewed publisher clock delays deletion, never jumps it.
    const now = clock.wall();
    const cutoff = now - retention;
    const { hits } = response.hits;
    const firstYoung = hits.findIndex((hit) => {
      const acceptedAt = Date.parse(hit._source?.accepted_at ?? '');
      return Number.isNaN(acceptedAt) || Math.min(acceptedAt, now) >= cutoff;
    });
    const prefix = firstYoung === -1 ? hits : hits.slice(0, firstYoung);
    if (prefix.length === 0) break;

    await raiseFence(client, uuid, prefix[prefix.length - 1]._seq_no as number);
    if ((await requireLogInfo(client)).uuid !== uuid) break;

    const result = await client.bulk({
      operations: prefix.map((hit) => ({
        delete: {
          _index: EVENTS_INDEX,
          _id: hit._id,
          if_seq_no: hit._seq_no,
          if_primary_term: hit._primary_term,
        },
      })),
    });
    result.items.forEach((item) => {
      const status = item.delete?.status ?? 200;
      if (item.delete?.error && status !== 404 && status !== 409) {
        logger.warn(`Pubsub cleanup could not delete an event: ${item.delete.error.reason}`);
      }
    });
    deleted += prefix.length;
    if (prefix.length < CLEANUP_PAGE_SIZE) break;
  }
  return deleted;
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
    if (!item.delete?.error) deleted++;
    else if (item.delete.status !== 404 && item.delete.status !== 409) {
      logger.warn(`Pubsub cleanup could not delete a node cursor: ${item.delete.error.reason}`);
    }
  });
  return deleted;
};
