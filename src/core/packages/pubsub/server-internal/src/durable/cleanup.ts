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
import { CLEANUP_PAGE_SIZE, EVENTS_INDEX, type Clock } from './constants';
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
