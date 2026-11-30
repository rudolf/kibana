/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { MsearchResponseItem } from '@elastic/elasticsearch/lib/api/types';
import { EVENTS_INDEX, PAGE_SIZE } from './constants';
import {
  duePositions,
  type CycleActions,
  type CycleConfig,
  type KeySnapshot,
  type Ledger,
  type SearchItem,
} from './cycle_machine';
import { toStoredEvent, type EventDoc } from './event_store';
import { requireLogInfo } from './indices';
import type { KeyInput } from './key_machine';
import type { Mailbox } from './mailbox';
import type { WakeSignal } from './wake_signal';
import { advanceCursors, readFence, readState } from './state_store';

const EVENT_FIELDS = ['topic', 'publisher', 'event_id', 'accepted_at', 'data_json'];

/** Reads the events index global checkpoint (−1 when empty). */
export const readCheckpoint = async (client: ElasticsearchClient): Promise<number> => {
  const response = await client.fleet.globalCheckpoints({ index: EVENTS_INDEX, checkpoints: [] });
  return response.global_checkpoints[0];
};

/** Stores positions; resolves with those stored. */
export const storePositions = async (
  client: ElasticsearchClient,
  due: ReturnType<typeof duePositions>,
  touchedAt: string
): Promise<Array<{ id: string; seqNo: number }>> => {
  const failed = new Set(
    await advanceCursors(
      client,
      due.map(({ id, node, uuid, seqNo }) => ({
        key: id,
        uuid,
        seqNo,
        touchedAt: node ? touchedAt : undefined,
      }))
    )
  );
  return due.filter(({ id }) => !failed.has(id)).map(({ id, seqNo }) => ({ id, seqNo }));
};

const itemOf = (item: MsearchResponseItem<EventDoc> | undefined): SearchItem => {
  if (!item) return { ok: false, error: 'missing response' };
  if ('error' in item) return { ok: false, error: item.error.reason ?? item.error.type };
  if (item.timed_out) return { ok: false, error: 'timed out' };
  if (item._shards.failed > 0) return { ok: false, error: 'shard failure' };
  return {
    ok: true,
    events: item.hits.hits.map((hit) =>
      toStoredEvent(hit._seq_no as number, hit._source as EventDoc)
    ),
  };
};

export interface CycleActionDeps {
  readonly client: ElasticsearchClient;
  readonly config: CycleConfig;
  readonly wake: WakeSignal;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly wall: () => number;
  readonly snapshot: () => readonly KeySnapshot[];
  readonly mailbox: (id: string) => Mailbox<KeyInput>;
}

export const cycleActions = (deps: CycleActionDeps): CycleActions => {
  const { client, config } = deps;
  return {
    wait: async () => {
      // The long-poll, membership rounds and keys wake the cycle; the interval is a fallback.
      await deps.wake.wait(config.timings.heartbeatInterval, deps.signal);
      return { type: 'woken' };
    },
    read: async (ledger: Ledger) => {
      const snapshot = deps.snapshot();
      // Flushed every cycle, whether or not any key can read now.
      const due = duePositions(snapshot, ledger, deps.now(), config);
      const persisted = await storePositions(client, due, new Date(deps.wall()).toISOString());
      const candidates = snapshot.filter(({ runnable, ready }) => runnable && ready);
      if (candidates.length === 0) return { type: 'read', snapshot, persisted };
      // Always a fresh checkpoint: the long-poll is only a wake signal.
      const checkpoint = await readCheckpoint(client);
      const { uuid } = await requireLogInfo(client);
      const { cursors, fence } = await readState(
        client,
        candidates.map(({ id }) => id),
        uuid
      );
      return { type: 'read', snapshot, persisted, reads: { checkpoint, uuid, cursors, fence } };
    },
    search: async ({ groups, checkpoint, uuid }) => {
      const searches = groups.flatMap(({ keys, from }) => {
        // `wait_for_checkpoints` is only read from msearch headers; the client types omit it.
        const header = {
          index: EVENTS_INDEX,
          wait_for_checkpoints: [checkpoint],
          wait_for_checkpoints_timeout: '10s',
          allow_partial_search_results: false,
        };
        const topics = [...new Set(keys.map(({ topic }) => topic))];
        const body = {
          query: {
            bool: {
              filter: [
                { terms: { topic: topics } },
                { range: { _seq_no: { gt: from, lte: checkpoint } } },
              ],
            },
          },
          sort: [{ _seq_no: { order: 'asc' as const } }],
          size: PAGE_SIZE,
          seq_no_primary_term: true,
          track_total_hits: false,
          _source: EVENT_FIELDS,
        };
        return [header, body];
      });
      const response = await client.fleet.msearch<EventDoc>({ index: EVENTS_INDEX, searches });
      // ES answers with `responses` like `_msearch`; the client types call it `docs`.
      const items =
        (response as { responses?: Array<MsearchResponseItem<EventDoc>> }).responses ??
        response.docs;
      // Bracket: the pages belong to log `uuid` and no deletion passed their start.
      const [after, fence] = await Promise.all([requireLogInfo(client), readFence(client, uuid)]);
      return {
        type: 'searched',
        items: groups.map((_, i) => itemOf(items[i])),
        afterUuid: after.uuid,
        fence,
      };
    },
    dispatch: async ({ inputs, again }) => {
      for (const [id, input] of inputs) {
        const mailbox = deps.mailbox(id);
        if (!mailbox.full) mailbox.send(input);
      }
      if (again) deps.wake.wake();
      return { type: 'dispatched' };
    },
  };
};
