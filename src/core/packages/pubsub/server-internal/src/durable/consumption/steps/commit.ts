/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { backoffDelay } from '../../constants';
import { afterCommit, foldConsumers } from '../consumer';
import type { CommitOutcome, ConsumptionIO } from '../io';
import {
  go,
  transitionTo,
  type Consumers,
  type ConsumptionConfig,
  type ConsumptionEvent,
  type CursorWrite,
  type Cycle,
  type StepOf,
  type Transition,
} from '../state';

export const Name = 'COMMIT' as const;

export interface State extends Cycle {
  readonly controlState: typeof Name;
  /** More work is known: skip waiting for a wake. */
  readonly more: boolean;
  /** The cycle failed with this error: back off after committing. */
  readonly failure?: string;
}

/** Folds every acknowledged cursor write into its consumer's record (`afterCommit`). */
export const foldWrites = (
  before: Consumers,
  config: ConsumptionConfig,
  { writes, duration }: CommitOutcome,
  now: number
): { readonly consumers: Consumers; readonly events: readonly ConsumptionEvent[] } => {
  const byId = new Map<string, CursorWrite>(writes.map((write) => [write.id, write]));
  const { consumers, events } = foldConsumers(before, config, (record, info) => {
    const write = byId.get(info.id);
    return write && afterCommit(record, info, write, now);
  });
  return { consumers, events: [{ type: 'committed', duration }, ...events] };
};

/** How long WAIT may idle: until the next backoff expires, at most the fallback interval. */
export const idleFor = (consumers: Consumers, now: number, fallback: number): number =>
  [...consumers.values()].reduce(
    (min, { status }) =>
      status.type === 'BACKOFF' ? Math.min(min, Math.max(0, status.until - now)) : min,
    fallback
  );

/**
 * In COMMIT (`DurableLog.tla`: COMMITSubmit … COMMITFold), write the due commit candidates and
 * fold each acknowledged write. Then WAIT: the minimum pause after a good cycle, a backoff
 * after a failed one. A failed write keeps its candidate for the next COMMIT.
 */
export const step = (
  state: State,
  io: ConsumptionIO,
  config: ConsumptionConfig
): StepOf<typeof Name, CommitOutcome> => ({
  action: () => io.commit(state.consumers, false),
  transition: (result, now) => {
    const { timings } = config;
    const backOff = (
      consumers: Consumers,
      error: string,
      events: readonly ConsumptionEvent[] = []
    ): Transition<typeof Name> => {
      const errors = state.errors + 1;
      const pause = backoffDelay(
        result.sample,
        errors,
        timings.backpressureBase,
        timings.backpressureCap
      );
      return go(transitionTo({ consumers }, 'WAIT', { errors, pause, idle: 0 }), [
        ...events,
        { type: 'cycleFailed', error, delay: pause },
      ]);
    };

    if (result.type === 'retryable') {
      return result.stopping
        ? go(transitionTo({ consumers: state.consumers }, 'FINAL_COMMIT', {}))
        : backOff(state.consumers, result.error);
    }

    const { consumers, events } = foldWrites(state.consumers, config, result, now);
    if (result.stopping) {
      return go(transitionTo({ consumers }, 'FINAL_COMMIT', {}), events);
    }
    const failed = result.writes.find(({ outcome }) => outcome === 'failed');
    const failure =
      state.failure ??
      (failed && `could not store the position of "${failed.id}": ${failed.error}`);
    if (failure !== undefined) {
      return backOff(consumers, failure, events);
    }
    const pause = timings.minCycleInterval;
    const idle = state.more
      ? 0
      : Math.max(0, idleFor(consumers, now, timings.heartbeatInterval) - pause);
    return go(transitionTo({ consumers }, 'WAIT', { errors: 0, pause, idle }), events);
  },
});
