/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Sleep } from '@kbn/core-base-server-internal';
import { errorMessage } from '../constants';
import type { StoredEvent } from '../event_store';
import type { WakeSignal } from '../wake_signal';
import { commitAction } from './actions/commit';
import { readAction } from './actions/read';
import { searchAction } from './actions/search';
import type {
  Consumers,
  ConsumptionConfig,
  CursorWrite,
  Group,
  Outcome,
  Reads,
  Work,
} from './state';

/**
 * The side of the consumption machine that talks to Elasticsearch and the handlers. Each action
 * resolves with a named outcome; any error it throws becomes `retryable` (the one place errors
 * are caught), and every result carries the facts sampled at the action boundary.
 */

/** Facts every result carries, so the transitions stay pure. */
export interface ActionFacts {
  /** The node is shutting down. */
  readonly stopping: boolean;
  /** A random sample in [0, 1) for backoff jitter. */
  readonly sample: number;
}

export interface Retryable {
  readonly type: 'retryable';
  readonly error: string;
}

/** An action's named outcome, or `retryable`, with the boundary facts. */
export type Result<TOutcome> = ActionFacts & (TOutcome | Retryable);

export interface WaitOutcome {
  readonly type: 'woken';
}

/** What READ sampled: admission and settlement first, then the reads. */
interface ReadFacts {
  /** The keys this node is admitted for now (node scope always). */
  readonly admitted: ReadonlySet<string>;
  /** HUNG keys whose invocation has settled. */
  readonly settled: ReadonlySet<string>;
  /** Monotonic time admission was decided at. */
  readonly at: number;
}

export type ReadOutcome =
  /** `reads` is absent when no key could read. */
  | (ReadFacts & { readonly type: 'read'; readonly reads?: Reads })
  /** The events or state index is gone (§13): not retried, every key stops. */
  | (ReadFacts & { readonly type: 'storage_lost'; readonly reason: string });

export type SearchItem =
  | { readonly ok: true; readonly events: readonly StoredEvent[] }
  | { readonly ok: false; readonly error: string };

export type SearchOutcome =
  | {
      readonly type: 'searched';
      /** One page per group, in order. */
      readonly items: readonly SearchItem[];
      readonly retentionFence: number;
    }
  /** The events index UUID changed (or the index went away) during the search. */
  | { readonly type: 'index_replaced' };

export interface DeliverOutcome {
  readonly type: 'delivered';
  readonly outcomes: readonly Outcome[];
  readonly duration: number;
  readonly slowest?: string;
}

export interface CommitOutcome {
  readonly type: 'committed';
  readonly writes: readonly CursorWrite[];
  readonly duration: number;
}

export type ConsumptionOutcome =
  | WaitOutcome
  | ReadOutcome
  | SearchOutcome
  | DeliverOutcome
  | CommitOutcome;

export type ConsumptionResult = Result<ConsumptionOutcome>;

export interface ConsumptionIO {
  /** Sleep `pause`, then wait up to `idle` for a wake. */
  readonly wait: (pause: number, idle: number) => Promise<Result<WaitOutcome>>;
  readonly read: (consumers: Consumers) => Promise<Result<ReadOutcome>>;
  readonly search: (reads: Reads, groups: readonly Group[]) => Promise<Result<SearchOutcome>>;
  readonly deliver: (work: readonly Work[]) => Promise<Result<DeliverOutcome>>;
  /** Writes the due commit candidates, or every candidate when `final`. */
  readonly commit: (consumers: Consumers, final: boolean) => Promise<Result<CommitOutcome>>;
}

/** Runs an action: a thrown error becomes `retryable`, and the result carries the facts. */
export const withFacts =
  (stop: AbortSignal, random: () => number) =>
  async <TOutcome>(perform: () => Promise<TOutcome>): Promise<Result<TOutcome>> => {
    let outcome: TOutcome | Retryable;
    try {
      outcome = await perform();
    } catch (error) {
      outcome = { type: 'retryable', error: errorMessage(error) };
    }
    return { ...outcome, stopping: stop.aborted, sample: random() };
  };

export interface ConsumptionIODeps {
  readonly client: ElasticsearchClient;
  readonly config: ConsumptionConfig;
  readonly wake: WakeSignal;
  readonly sleep: Sleep;
  /** Aborted at shutdown: waits end, results carry `stopping`. */
  readonly stop: AbortSignal;
  readonly now: () => number;
  readonly random: () => number;
  /** The keys this node is admitted for now: node scope always, cluster scope by `owns`. */
  readonly admitted: () => ReadonlySet<string>;
  /** HUNG keys whose invocation has settled. */
  readonly settled: () => ReadonlySet<string>;
  readonly deliver: (work: readonly Work[]) => Promise<Omit<DeliverOutcome, 'type'>>;
}

export const consumptionIO = (deps: ConsumptionIODeps): ConsumptionIO => {
  const { client, config, wake, sleep, stop, now, admitted, settled } = deps;
  const guard = withFacts(stop, deps.random);
  return {
    wait: (pause, idle) =>
      guard(async () => {
        await sleep(pause, stop);
        // Long-poll, membership rounds and settling hung invocations wake the loop.
        if (idle > 0) await wake.wait(idle, sleep, stop);
        return { type: 'woken' } as const;
      }),
    read: (consumers) =>
      guard(() => readAction({ client, config, now, admitted, settled }, consumers)),
    search: (reads, groups) => guard(() => searchAction(client, reads, groups)),
    deliver: (work) =>
      guard(async () => ({ type: 'delivered', ...(await deps.deliver(work)) } as const)),
    commit: (consumers, final) =>
      guard(() => commitAction({ client, config, now }, consumers, final)),
  };
};
