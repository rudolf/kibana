/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { backoffDelay } from './constants';
import { transitionsFor, type StateOf, type StepOf } from './machine_types';

/**
 * Startup (§3, §13) as a state-action machine: ENSURE_STORAGE → CREATE_CURSORS → ACTIVE, or
 * DISABLED. Transient Elasticsearch failures are retried in place, a bounded number of times for
 * the whole startup; unusable storage and unexpected errors disable at once.
 *
 * It is a machine of its own, not a phase of the consumption machine: it runs, and decides
 * whether the node accepts durable publishes, on nodes that consume nothing; it gives up after
 * a bounded number of attempts where the loop backs off for ever; and membership and cleanup
 * start after it, not after the loop. It is not in the specs, whose traces begin once a node is
 * enrolled.
 */

/**
 * Where the log stood when this node started. Node-scope keys begin here, in memory: they
 * handle what is stored after it, and nothing from before.
 */
export interface StartPosition {
  readonly indexUuid: string;
  readonly checkpoint: number;
}

export type StartupState =
  /** `errors`: transient failures so far, in this phase and the ones before. */
  | { readonly controlState: 'ENSURE_STORAGE'; readonly errors: number }
  | { readonly controlState: 'CREATE_CURSORS'; readonly indexUuid: string; readonly errors: number }
  | { readonly controlState: 'ACTIVE'; readonly start: StartPosition }
  | { readonly controlState: 'DISABLED'; readonly reason: string };

type StateName = StartupState['controlState'];
type Running = StateOf<Startup, 'ENSURE_STORAGE' | 'CREATE_CURSORS'>;

/** The startup graph; a retry is a self-loop. */
export const SUCCESSORS = {
  ENSURE_STORAGE: ['ENSURE_STORAGE', 'CREATE_CURSORS', 'DISABLED'],
  CREATE_CURSORS: ['CREATE_CURSORS', 'ACTIVE', 'DISABLED'],
  ACTIVE: [],
  DISABLED: [],
} as const satisfies Record<StateName, readonly StateName[]>;

/** A transient failure: retry. */
interface Retryable {
  readonly type: 'retryable';
  readonly error: string;
}

/** Each outcome carries a jitter sample in [0, 1), drawn by the action so the model stays pure. */
interface Sampled {
  readonly sample: number;
}

export type EnsureStorageOutcome = Sampled &
  (
    | { readonly type: 'storage_ready'; readonly indexUuid: string }
    /** Lost, foreign or misshapen storage, for an operator to repair: never retried. */
    | { readonly type: 'storage_unusable'; readonly reason: string }
    | Retryable
  );

export type CreateCursorsOutcome = Sampled &
  ({ readonly type: 'cursors_ready'; readonly start: StartPosition } | Retryable);

export type StartupEvent =
  | { readonly type: 'storageReady'; readonly indexUuid: string }
  | { readonly type: 'active' }
  | {
      readonly type: 'retrying';
      readonly attempt: number;
      readonly delay: number;
      readonly error: string;
    }
  | { readonly type: 'disabled'; readonly reason: string };

export interface StartupIO {
  readonly ensureStorage: Action<EnsureStorageOutcome>;
  readonly createCursors: (indexUuid: string) => Promise<CreateCursorsOutcome>;
}

/** The startup machine, for the shared step typing (`machine_types.ts`). */
interface Startup {
  readonly state: StartupState;
  readonly graph: typeof SUCCESSORS;
  readonly event: StartupEvent;
}

/** Nothing carries over by itself: the attempts are carried explicitly, into CREATE_CURSORS. */
const transitionTo = transitionsFor<Startup>();

const BACKOFF_BASE = 2_000;
const BACKOFF_CAP = 30_000;
const BACKOFF_MIN = 1_000;

const disabled = (state: Running, reason: string) =>
  transitionTo(state, 'DISABLED', { reason }, [{ type: 'disabled', reason }]);

/**
 * A retry is a self-loop: the same state, one more attempt, after a backoff; DISABLED once the
 * startup's attempts are used up.
 */
const retry = <TState extends Running>(
  state: TState,
  error: string,
  sample: number,
  maxAttempts: number
): Step<TState | StateOf<Startup, 'DISABLED'>, readonly StartupEvent[]> => {
  const errors = state.errors + 1;
  if (errors >= maxAttempts) return disabled(state, `${error} (after ${errors} attempts)`);
  const delay = backoffDelay(sample, errors, BACKOFF_BASE, BACKOFF_CAP) + BACKOFF_MIN;
  return {
    state: { ...state, errors },
    event: [{ type: 'retrying', attempt: errors, delay, error }],
    wait: delay,
  };
};

const STEPS = {
  /** In ENSURE_STORAGE, create or check both indices; then CREATE_CURSORS in the events index. */
  ENSURE_STORAGE: (
    state: StateOf<Startup, 'ENSURE_STORAGE'>,
    io: StartupIO,
    maxAttempts: number
  ): StepOf<Startup, 'ENSURE_STORAGE', EnsureStorageOutcome> => ({
    action: io.ensureStorage,
    transition: (result) => {
      // A rejected action is a bug or a misconfiguration: not retried.
      if (!result.ok) return disabled(state, result.error.message);
      const outcome = result.value;
      switch (outcome.type) {
        case 'storage_ready': {
          const { indexUuid } = outcome;
          // One budget for the whole startup: the attempts so far carry over.
          const event = { type: 'storageReady', indexUuid } as const;
          return transitionTo(state, 'CREATE_CURSORS', { indexUuid, errors: state.errors }, [
            event,
          ]);
        }
        case 'storage_unusable':
          return disabled(state, outcome.reason);
        case 'retryable':
          return retry(state, outcome.error, outcome.sample, maxAttempts);
      }
    },
  }),

  /** In CREATE_CURSORS, create every cluster-scope cursor at the checkpoint; then ACTIVE. */
  CREATE_CURSORS: (
    state: StateOf<Startup, 'CREATE_CURSORS'>,
    io: StartupIO,
    maxAttempts: number
  ): StepOf<Startup, 'CREATE_CURSORS', CreateCursorsOutcome> => ({
    action: () => io.createCursors(state.indexUuid),
    transition: (result) => {
      if (!result.ok) return disabled(state, result.error.message);
      const outcome = result.value;
      switch (outcome.type) {
        case 'cursors_ready':
          return transitionTo(state, 'ACTIVE', { start: outcome.start }, [{ type: 'active' }]);
        case 'retryable':
          return retry(state, outcome.error, outcome.sample, maxAttempts);
      }
    },
  }),
} as const satisfies Record<'ENSURE_STORAGE' | 'CREATE_CURSORS', unknown>;

type StartupOutcome = EnsureStorageOutcome | CreateCursorsOutcome;

/** The step of a running state: the one cast of the dispatch. */
export const startupStep = (
  state: Running,
  io: StartupIO,
  maxAttempts: number
): StepOf<Startup, StateName, StartupOutcome> =>
  (
    STEPS[state.controlState] as unknown as (
      state: Running,
      io: StartupIO,
      maxAttempts: number
    ) => StepOf<Startup, StateName, StartupOutcome>
  )(state, io, maxAttempts);

const isRunning = (state: StartupState): state is Running =>
  state.controlState === 'ENSURE_STORAGE' || state.controlState === 'CREATE_CURSORS';

export const startupMachine = (
  io: StartupIO,
  maxAttempts: number
): StateActionMachine<StartupState, StartupOutcome, readonly StartupEvent[]> => ({
  initialState: { controlState: 'ENSURE_STORAGE', errors: 0 },
  next: (state) => (isRunning(state) ? startupStep(state, io, maxAttempts).action : null),
  model: (state, result) => {
    if (!isRunning(state)) throw new Error(`unexpected startup result in ${state.controlState}`);
    return startupStep(state, io, maxAttempts).transition(result);
  },
});
