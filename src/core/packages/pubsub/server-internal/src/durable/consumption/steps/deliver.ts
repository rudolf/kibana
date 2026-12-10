/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { afterDeliver, foldConsumers } from '../consumer';
import type { ConsumptionIO, DeliverOutcome } from '../io';
import {
  go,
  transitionTo,
  type ConsumptionConfig,
  type Cycle,
  type Outcome,
  type StepOf,
  type Work,
} from '../state';

export const Name = 'DELIVER' as const;

export interface State extends Cycle {
  readonly controlState: typeof Name;
  /** At most one item per consumer, each for a READY consumer. */
  readonly work: readonly Work[];
  /** More work is known (a full page): skip waiting for a wake after COMMIT. */
  readonly more: boolean;
  /** A sub-search failed: back off after COMMIT. */
  readonly failure?: string;
}

/** Whether DELIVER left work that the next READ should pick up at once. */
export const unfinished = (outcome: Outcome): boolean =>
  outcome.type === 'none' ||
  outcome.type === 'reportedLost' ||
  (outcome.type === 'handled' && !outcome.drained && !outcome.failure);

/**
 * In DELIVER (`DurableLog.tla`: DELIVERInvoke … DELIVERFold), invoke the handlers and fold each
 * consumer's outcome into its record (`afterDeliver`). COMMIT follows at once, whatever
 * happened: the join wait covers DELIVER and this one write.
 */
export const step = (
  state: State,
  io: ConsumptionIO,
  config: ConsumptionConfig
): StepOf<typeof Name, DeliverOutcome> => ({
  action: () => io.deliver(state.work),
  transition: (result, now) => {
    const { errors } = state;
    if (result.type === 'retryable') {
      // Nothing was earned; COMMIT still stores what is due.
      return result.stopping
        ? go(transitionTo({ consumers: state.consumers }, 'FINAL_COMMIT', {}))
        : go(
            transitionTo({ consumers: state.consumers, errors }, 'COMMIT', {
              more: false,
              failure: result.error,
            })
          );
    }

    const outcomes = new Map(result.outcomes.map((outcome) => [outcome.id, outcome]));
    const { sample } = result;
    const folded = foldConsumers(state.consumers, config, (record, info) => {
      const outcome = outcomes.get(info.id);
      return outcome && afterDeliver(record, info, outcome, { now, sample }, config.timings);
    });
    const { consumers } = folded;
    const { duration, slowest } = result;
    const events = [...folded.events, { type: 'delivered', duration, slowest } as const];
    // What was earned is kept, also when stopping.
    if (result.stopping) {
      return go(transitionTo({ consumers }, 'FINAL_COMMIT', {}), events);
    }
    // Work cut short (deadline, admission) or a loss reported: read again at once.
    const more = state.more || result.outcomes.some(unfinished);
    return go(
      transitionTo({ consumers, errors }, 'COMMIT', { more, failure: state.failure }),
      events
    );
  },
});
