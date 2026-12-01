/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type {
  SearchSearchRequestBody,
  MsearchResponseItem,
} from '@elastic/elasticsearch/lib/api/types';
import type { Action, Sleep } from '@kbn/core-base-server-internal';
import { errorMessage, EVENTS_INDEX, PAGE_SIZE } from './constants';
import { toStoredEvent, type EventDoc } from './event_store';
import { readCheckpoint, requireLogInfo } from './indices';
import type { LoopActions } from './loop_machine';
import type { LoopConfig, LoopOutput, LoopResult, Outcome, SearchItem, Work } from './loop_model';
import { duePositions, readableIds, type Due } from './loop_rules';
import { advanceCursors, readFence, readState } from './state_store';
import type { WakeSignal } from './wake_signal';

const EVENT_FIELDS = ['topic', 'publisher', 'event_id', 'accepted_at', 'data_json'];

export interface LoopActionDeps {
  readonly client: ElasticsearchClient;
  readonly config: LoopConfig;
  readonly wake: WakeSignal;
  readonly sleep: Sleep;
  /** Aborted at shutdown: waits end, results carry `stopping`. */
  readonly stop: AbortSignal;
  readonly now: () => number;
  readonly wall: () => number;
  readonly random: () => number;
  /** Cluster-scope keys this node owns now. */
  readonly owned: () => ReadonlySet<string>;
  /** HUNG keys whose invocation has settled. */
  readonly settled: () => ReadonlySet<string>;
  readonly deliver: (
    work: readonly Work[]
  ) => Promise<{ outcomes: Outcome[]; duration: number; slowest?: string }>;
}

/** Stores positions (node scope with `touched_at`); resolves with those stored. */
export const storePositions = async (
  client: ElasticsearchClient,
  due: readonly Due[],
  touchedAt: string
): Promise<Array<{ id: string; seqNo: number }>> => {
  const positions = due.map(({ id, node, uuid, seqNo }) => ({
    key: id,
    uuid,
    seqNo,
    touchedAt: node ? touchedAt : undefined,
  }));
  const failed = new Set(await advanceCursors(client, positions));
  return due.filter(({ id }) => !failed.has(id)).map(({ id, seqNo }) => ({ id, seqNo }));
};

const itemOf = (item: MsearchResponseItem<EventDoc> | undefined): SearchItem => {
  if (!item) return { ok: false, error: 'missing response' };
  if ('error' in item) return { ok: false, error: item.error.reason ?? item.error.type };
  if (item.timed_out) return { ok: false, error: 'timed out' };
  if (item._shards.failed > 0) return { ok: false, error: 'shard failure' };
  const events = item.hits.hits.flatMap(({ _seq_no: seqNo, _source: source }) =>
    seqNo !== undefined && source ? [toStoredEvent(seqNo, source)] : []
  );
  return { ok: true, events };
};

const searchBody = (
  topics: string[],
  from: number,
  checkpoint: number
): SearchSearchRequestBody => ({
  query: {
    bool: {
      filter: [{ terms: { topic: topics } }, { range: { _seq_no: { gt: from, lte: checkpoint } } }],
    },
  },
  sort: [{ _seq_no: { order: 'asc' } }],
  size: PAGE_SIZE,
  seq_no_primary_term: true,
  track_total_hits: false,
  _source: EVENT_FIELDS,
});

/** Wraps an action: a failure becomes a result, and every result carries the facts. */
export const withFacts =
  (stop: AbortSignal, random: () => number) =>
  (perform: (signal?: AbortSignal) => Promise<LoopOutput>): Action<LoopResult> =>
  async (signal) => {
    let output: LoopOutput;
    try {
      output = await perform(signal);
    } catch (error) {
      output = { type: 'failed', error: errorMessage(error) };
    }
    return { ...output, stopping: stop.aborted, sample: random() };
  };

/** The ES and handler side of the consumption machine. Actions report failures as results. */
export const loopActions = (deps: LoopActionDeps): LoopActions => {
  const { client, config } = deps;
  const guard = withFacts(deps.stop, deps.random);
  return {
    wait: (pause, idle) =>
      guard(async () => {
        await deps.sleep(pause, deps.stop);
        // Long-poll, membership rounds and settling hung invocations wake the loop.
        if (idle > 0) await deps.wake.wait(idle, deps.sleep, deps.stop);
        return { type: 'woken' };
      }),
    read: (keys) =>
      guard(async () => {
        const owned = deps.owned();
        const settled = deps.settled();
        const at = deps.now();
        const ids = readableIds(keys, config, owned, settled, at);
        if (ids.length === 0) return { type: 'read', owned, settled, at };
        // Always a fresh checkpoint: the long-poll is only a wake signal.
        const checkpoint = await readCheckpoint(client);
        const { uuid } = await requireLogInfo(client);
        const { cursors, fence } = await readState(client, ids, uuid);
        return { type: 'read', owned, settled, at, reads: { checkpoint, uuid, cursors, fence } };
      }),
    search: ({ checkpoint, uuid }, groups) =>
      guard(async () => {
        const searches = groups.flatMap(({ keys, from }) => [
          // `wait_for_checkpoints` is only read from msearch headers; the client types omit it.
          {
            index: EVENTS_INDEX,
            wait_for_checkpoints: [checkpoint],
            wait_for_checkpoints_timeout: '10s',
            allow_partial_search_results: false,
          },
          searchBody([...new Set(keys.map(({ topic }) => topic))], from, checkpoint),
        ]);
        const response = await client.fleet.msearch<EventDoc>({ index: EVENTS_INDEX, searches });
        // ES answers with `responses` like `_msearch`; the client types call it `docs`.
        const items =
          (response as { responses?: Array<MsearchResponseItem<EventDoc>> }).responses ??
          response.docs;
        // Bracket: the pages belong to log `uuid` and no deletion passed their start.
        const [after, fence] = await Promise.all([requireLogInfo(client), readFence(client, uuid)]);
        const searched = groups.map((_, i) => itemOf(items[i]));
        return { type: 'searched', items: searched, afterUuid: after.uuid, fence };
      }),
    deliver: (work) => guard(async () => ({ type: 'delivered', ...(await deps.deliver(work)) })),
    commit: (keys, final) =>
      guard(async () => {
        const owned = deps.owned();
        const due = duePositions(keys, config, owned, deps.now(), final);
        const touchedAt = new Date(deps.wall()).toISOString();
        const stored = due.length > 0 ? await storePositions(client, due, touchedAt) : [];
        return { type: 'committed', stored, owned };
      }),
  };
};
