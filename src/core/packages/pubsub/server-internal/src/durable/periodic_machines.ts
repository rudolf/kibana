/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type {
  Action,
  ActionResult,
  StateActionMachine,
  Step,
} from '@kbn/core-base-server-internal';
import { backoffDelay, type DurableTimings } from './constants';

/** An action every `interval`, first one interval after start (cleanup, node-scope touch). */
export interface PeriodicState {
  readonly started: boolean;
}
export type PeriodicEvent<R> =
  | { readonly type: 'started' }
  | { readonly type: 'ran'; readonly result: ActionResult<R> };

export const periodicModel = <R>(
  interval: number,
  state: PeriodicState,
  result: ActionResult<R | undefined>
): Step<PeriodicState, PeriodicEvent<R>> => ({
  state: { started: true },
  event: state.started ? { type: 'ran', result: result as ActionResult<R> } : { type: 'started' },
  wait: interval,
});

export const periodicMachine = <R>(
  action: Action<R>,
  interval: number
): StateActionMachine<PeriodicState, R | undefined, PeriodicEvent<R>> => ({
  initialState: { started: false },
  next: ({ started }) => (started ? action : async () => undefined),
  model: (state, result) => periodicModel(interval, state, result),
});

/**
 * The checkpoint long-poll (§5.1): a wake signal only. Each step waits for the events checkpoint
 * to move past the last one seen; failures back off.
 */
export interface PollState {
  readonly known?: number;
  readonly errors: number;
}
export type PollEvent =
  | { readonly type: 'polled'; readonly advanced: boolean }
  | { readonly type: 'failed'; readonly error: string };

export const pollModel = (
  seed: string,
  timings: DurableTimings,
  state: PollState,
  result: ActionResult<number>
): Step<PollState, PollEvent> => {
  if (result.ok) {
    return {
      state: { known: result.value, errors: 0 },
      event: { type: 'polled', advanced: result.value !== state.known },
      wait: 0,
    };
  }
  const errors = state.errors + 1;
  const { backpressureBase, backpressureCap } = timings;
  return {
    state: { ...state, errors },
    event: { type: 'failed', error: result.error.message },
    wait: backoffDelay(`${seed}\npoll`, errors, backpressureBase, backpressureCap),
  };
};

export const pollMachine = (
  poll: (known: number | undefined) => Action<number>,
  seed: string,
  timings: DurableTimings
): StateActionMachine<PollState, number, PollEvent> => ({
  initialState: { errors: 0 },
  next: ({ known }) => poll(known),
  model: (state, result) => pollModel(seed, timings, state, result),
});
