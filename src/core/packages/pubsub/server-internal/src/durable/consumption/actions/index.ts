/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Action, Sleep } from '@kbn/core-base-server-internal';
import { errorMessage } from '../../constants';
import type { WakeSignal } from '../../wake_signal';
import type { ConsumptionActions } from '../next';
import type {
  ConsumptionConfig,
  ConsumptionOutcome,
  ConsumptionResult,
  Outcome,
  Work,
} from '../state';
import { commitAction, submitPositions } from './commit';
import {
  deliver,
  deliverLimits,
  type DeliverDeps,
  type DeliveryHandler,
  type KeySpec,
} from './deliver';
import { readAction } from './read';
import { searchAction } from './search';

export { deliver, deliverLimits, submitPositions };
export type { DeliverDeps, DeliveryHandler, KeySpec };

export interface ConsumptionActionDeps {
  readonly client: ElasticsearchClient;
  readonly config: ConsumptionConfig;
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

/** Wraps an action: an unexpected throw becomes `retryable`, and every result carries boundary facts. */
export const withFacts =
  (stop: AbortSignal, random: () => number) =>
  (perform: (signal?: AbortSignal) => Promise<ConsumptionOutcome>): Action<ConsumptionResult> =>
  async (signal) => {
    let outcome: ConsumptionOutcome;
    try {
      outcome = await perform(signal);
    } catch (error) {
      outcome = { type: 'retryable', error: errorMessage(error) };
    }
    return { ...outcome, stopping: stop.aborted, sample: random() };
  };

/** The ES and handler side of the consumption machine. Actions classify errors into named outcomes. */
export const consumptionActions = (deps: ConsumptionActionDeps): ConsumptionActions => {
  const { client, config, wake, sleep, stop, now, random, admitted, settled } = deps;
  const guard = withFacts(stop, random);
  return {
    wait: (pause, idle) =>
      guard(async () => {
        await sleep(pause, stop);
        // Long-poll, membership rounds and settling hung invocations wake the loop.
        if (idle > 0) await wake.wait(idle, sleep, stop);
        return { type: 'woken' };
      }),
    read: (consumers) =>
      guard(() => readAction({ client, config, now, admitted, settled }, consumers)),
    search: (reads, groups) => guard(() => searchAction(client, reads, groups)),
    deliver: (work) => guard(async () => ({ type: 'delivered', ...(await deps.deliver(work)) })),
    commit: (consumers, final) =>
      guard(() => commitAction({ client, config, now }, consumers, final)),
  };
};
