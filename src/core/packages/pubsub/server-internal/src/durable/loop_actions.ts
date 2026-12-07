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
import { indexMissing, readCheckpoint, readEventsIndex, StorageLost } from './indices';
import type { LoopActions } from './loop_machine';
import type {
  CommitCandidate,
  CursorWrite,
  LoopConfig,
  LoopOutput,
  LoopResult,
  Outcome,
  SearchItem,
  Work,
} from './loop_model';
import { planCommit, readableIds } from './loop_rules';
import { advanceCursors, readCursors, readFence } from './state_store';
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
  readonly random: () => number;
  /** Cluster-scope keys this node is admitted for now (membership's `owns`). */
  readonly admitted: () => ReadonlySet<string>;
  /** HUNG keys whose invocation has settled. */
  readonly settled: () => ReadonlySet<string>;
  readonly deliver: (
    work: readonly Work[]
  ) => Promise<{ outcomes: Outcome[]; duration: number; slowest?: string }>;
}

/**
 * Submits the candidates and resolves with each write as Elasticsearch acknowledged it
 * (`DurableLog.tla`: Submit, CursorApply, CursorAck).
 */
export const submitPositions = async (
  client: ElasticsearchClient,
  candidates: readonly CommitCandidate[]
): Promise<CursorWrite[]> => {
  const positions = candidates.map(({ id, indexUuid, position }) => ({
    key: id,
    uuid: indexUuid,
    seqNo: position,
  }));
  const outcomes = await advanceCursors(client, positions);
  return candidates.map(({ id, position }, i) => ({ id, position, ...outcomes[i] }));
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

/** No events index UUID to compare with: the pages are not justified, and the next READ stops the keys. */
const noEventsIndex = (error: unknown): undefined => {
  if (error instanceof StorageLost) return undefined;
  throw error;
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
        const admitted = deps.admitted();
        const settled = deps.settled();
        const at = deps.now();
        const ids = readableIds(keys, config, admitted, settled, at);
        const facts = { type: 'read', admitted, settled, at } as const;
        if (ids.length === 0) return facts;
        try {
          // Always a fresh checkpoint, sampled first: the long-poll is only a wake signal.
          const checkpoint = await readCheckpoint(client);
          const { uuid: indexUuid } = await readEventsIndex(client);
          // Only cluster scope has cursors; the fence is read once, after SEARCH.
          const saved = ids.filter((id) => config.keys.get(id)?.cluster);
          const cursors = await readCursors(client, saved);
          return { ...facts, reads: { checkpoint, indexUuid, cursors } };
        } catch (error) {
          // A missing index or an alias that is not one log is not retried: every key stops (§13).
          if (indexMissing(error)) return { ...facts, storageLost: errorMessage(error) };
          throw error;
        }
      }),
    search: ({ checkpoint, indexUuid }, groups) =>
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
        // Bracket: the pages belong to this events index, and cleanup raises the fence before
        // deleting, so any deletion that could affect the search is visible in the fence read now.
        const [indexUuidAfter, retentionFence] = await Promise.all([
          readEventsIndex(client).then(({ uuid }) => uuid, noEventsIndex),
          readFence(client, indexUuid),
        ]);
        const searched = groups.map((_, i) => itemOf(items[i]));
        return { type: 'searched', items: searched, indexUuidAfter, retentionFence };
      }),
    deliver: (work) => guard(async () => ({ type: 'delivered', ...(await deps.deliver(work)) })),
    commit: (keys, final) =>
      guard(async () => {
        const started = deps.now();
        const candidates = planCommit(keys, config, started, final);
        const writes = candidates.length > 0 ? await submitPositions(client, candidates) : [];
        return { type: 'committed', writes, duration: deps.now() - started };
      }),
  };
};
