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
import { nodeId, raiseFence } from './state_store';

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
 * §6 step 6: deletes node-scope cursors whose node doc is absent or whose `last_seen` is older
 * than retention. The cursors are read first (search, not realtime), then the node docs
 * (realtime), and each delete is conditional on the version read; a returning node heartbeats
 * before touching its cursors, so either its heartbeat is seen or the delete conflicts.
 * Resolves with the number of cursors deleted.
 */
export const collectAbandonedCursors = async ({
  client,
  logger,
  clock,
  retention,
}: Omit<CleanupOptions, 'budget'>): Promise<number> => {
  const response = await client.search<{ node?: string }>({
    index: STATE_INDEX,
    query: { bool: { filter: [{ term: { type: 'cursor' } }, { exists: { field: 'node' } }] } },
    size: 10_000,
    seq_no_primary_term: true,
    _source: ['node'],
  });
  const cursors = response.hits.hits.flatMap(({ _id, _seq_no, _primary_term, _source }) =>
    _id && _source?.node
      ? [{ id: _id, node: _source.node, seqNo: _seq_no, term: _primary_term }]
      : []
  );
  if (cursors.length === 0) return 0;

  const nodes = [...new Set(cursors.map(({ node }) => node))];
  const { docs } = await client.mget<{ last_seen?: string }>({
    index: STATE_INDEX,
    ids: nodes.map(nodeId),
  });
  const cutoff = clock.wall() - retention;
  const abandonedNodes = new Set(
    nodes.filter((_, i) => {
      const doc = docs[i];
      if ('error' in doc) return false; // unknown: keep
      if (!doc.found) return true;
      const lastSeen = Date.parse(doc._source?.last_seen ?? '');
      return !Number.isNaN(lastSeen) && lastSeen < cutoff;
    })
  );
  const abandoned = cursors.filter(({ node }) => abandonedNodes.has(node));
  if (abandoned.length === 0) return 0;

  const result = await client.bulk({
    operations: abandoned.map(({ id, seqNo, term }) => ({
      delete: { _index: STATE_INDEX, _id: id, if_seq_no: seqNo, if_primary_term: term },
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
