/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { StateActionMachine } from '@kbn/core-base-server-internal';
import { errorMessage } from '../constants';
import type { ConsumptionIO, ConsumptionOutcome, ConsumptionResult } from './io';
import type {
  Consumers,
  ConsumptionConfig,
  ConsumptionEvent,
  ConsumptionState,
  ConsumptionStep,
  NonTerminalState,
  StateName,
} from './state';
import { STEPS } from './successors';

/**
 * The step of `state`. Each step accepts only its own state and its action's result: this is
 * the one cast of the dispatch.
 */
export const consumptionStep = (
  state: NonTerminalState,
  io: ConsumptionIO,
  config: ConsumptionConfig
): ConsumptionStep<StateName, ConsumptionOutcome> =>
  (
    STEPS[state.controlState] as unknown as (
      state: NonTerminalState,
      io: ConsumptionIO,
      config: ConsumptionConfig
    ) => ConsumptionStep<StateName, ConsumptionOutcome>
  )(state, io, config);

/**
 * The node's consumption machine (§14), run by Core's state-action driver: WAIT → READ → SEARCH
 * → DELIVER → COMMIT → WAIT, the phases of `DurableLog.tla`. Each control state's step (in
 * `steps/`) names its action and its transitions; `SUCCESSORS` is the graph. On shutdown the
 * machine stores every candidate (FINAL_COMMIT) and ends (DONE).
 */
export const consumptionMachine = (
  io: ConsumptionIO,
  config: ConsumptionConfig,
  initialConsumers: Consumers
): StateActionMachine<ConsumptionState, ConsumptionResult, readonly ConsumptionEvent[]> => {
  const stepOf = (state: NonTerminalState) => consumptionStep(state, io, config);
  return {
    initialState: { controlState: 'READ', consumers: initialConsumers, errors: 0 },
    next: (state) => (state.controlState === 'DONE' ? null : stepOf(state).action),
    model: (state, result) => {
      if (state.controlState === 'DONE') return { state, event: [], wait: 0 };
      try {
        // Actions turn their errors into `retryable`: a rejection is a bug, like a throw below.
        if (!result.ok) throw result.error;
        return stepOf(state).transition(result.value, result.completedAt);
      } catch (error) {
        // A bug must not end the machine silently: report it, then wait and read again. This
        // is the one transition outside SUCCESSORS.
        const { consumers, errors } = state;
        const message = `pubsub consumption step failed: ${errorMessage(error)}`;
        if (result.ok && result.value.stopping) {
          const event = [{ type: 'cycleFailed', error: message, delay: 0 } as const];
          return { state: { controlState: 'DONE', consumers, errors }, event, wait: 0 };
        }
        const pause = config.timings.backpressureCap;
        const event = [{ type: 'cycleFailed', error: message, delay: pause } as const];
        const waiting = {
          controlState: 'WAIT',
          consumers,
          errors: errors + 1,
          pause,
          idle: 0,
        } as const;
        return { state: waiting, event, wait: 0 };
      }
    },
  };
};
