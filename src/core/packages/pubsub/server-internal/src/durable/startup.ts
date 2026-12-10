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
  Action,
  ActionResult,
  Sleep,
  StateActionMachine,
  Step,
} from '@kbn/core-base-server-internal';
import { backoffDelay } from './constants';
import { ensureStorage, readCheckpoint, retryableOutcome } from './indices';
import { ensureCursor } from './state_store';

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
type StateOf<TName extends StateName> = Extract<StartupState, { controlState: TName }>;

/** The startup graph; a retry is a self-loop. */
export const SUCCESSORS = {
  ENSURE_STORAGE: ['ENSURE_STORAGE', 'CREATE_CURSORS', 'DISABLED'],
  CREATE_CURSORS: ['CREATE_CURSORS', 'ACTIVE', 'DISABLED'],
  ACTIVE: [],
  DISABLED: [],
} as const satisfies Record<StateName, readonly StateName[]>;

type SuccessorsOf<TName extends StateName> = (typeof SUCCESSORS)[TName][number];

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

type Transition<TName extends StateName> = Step<
  StateOf<SuccessorsOf<TName>>,
  readonly StartupEvent[]
>;

interface StepOf<TName extends StateName, TOutcome> {
  readonly action: Action<TOutcome>;
  /** A rejected action is a bug or a misconfiguration: DISABLED, not retried. */
  readonly transition: (result: ActionResult<TOutcome>) => Transition<TName>;
}

const BACKOFF_BASE = 2_000;
const BACKOFF_CAP = 30_000;
const BACKOFF_MIN = 1_000;

const disabled = (reason: string): Step<StateOf<'DISABLED'>, readonly StartupEvent[]> => ({
  state: { controlState: 'DISABLED', reason },
  event: [{ type: 'disabled', reason }],
  wait: 0,
});

/** Retries `state` after a backoff, or DISABLED once the startup's attempts are used up. */
const retry = <TState extends StateOf<'ENSURE_STORAGE' | 'CREATE_CURSORS'>>(
  state: TState,
  error: string,
  sample: number,
  maxAttempts: number
): Step<TState | StateOf<'DISABLED'>, readonly StartupEvent[]> => {
  const errors = state.errors + 1;
  if (errors >= maxAttempts) return disabled(`${error} (after ${errors} attempts)`);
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
    state: StateOf<'ENSURE_STORAGE'>,
    io: StartupIO,
    maxAttempts: number
  ): StepOf<'ENSURE_STORAGE', EnsureStorageOutcome> => ({
    action: io.ensureStorage,
    transition: (result) => {
      if (!result.ok) return disabled(result.error.message);
      const outcome = result.value;
      switch (outcome.type) {
        case 'storage_ready': {
          const { indexUuid } = outcome;
          return {
            state: { controlState: 'CREATE_CURSORS', indexUuid, errors: state.errors },
            event: [{ type: 'storageReady', indexUuid }],
            wait: 0,
          };
        }
        case 'storage_unusable':
          return disabled(outcome.reason);
        case 'retryable':
          return retry(state, outcome.error, outcome.sample, maxAttempts);
      }
    },
  }),

  /** In CREATE_CURSORS, create every cluster-scope cursor at the checkpoint; then ACTIVE. */
  CREATE_CURSORS: (
    state: StateOf<'CREATE_CURSORS'>,
    io: StartupIO,
    maxAttempts: number
  ): StepOf<'CREATE_CURSORS', CreateCursorsOutcome> => ({
    action: () => io.createCursors(state.indexUuid),
    transition: (result) => {
      if (!result.ok) return disabled(result.error.message);
      const outcome = result.value;
      switch (outcome.type) {
        case 'cursors_ready':
          return {
            state: { controlState: 'ACTIVE', start: outcome.start },
            event: [{ type: 'active' }],
            wait: 0,
          };
        case 'retryable':
          return retry(state, outcome.error, outcome.sample, maxAttempts);
      }
    },
  }),
} as const satisfies Record<'ENSURE_STORAGE' | 'CREATE_CURSORS', unknown>;

type StartupOutcome = EnsureStorageOutcome | CreateCursorsOutcome;

/** The step of a running state: the one cast of the dispatch. */
export const startupStep = (
  state: StateOf<'ENSURE_STORAGE' | 'CREATE_CURSORS'>,
  io: StartupIO,
  maxAttempts: number
): StepOf<StateName, StartupOutcome> =>
  (
    STEPS[state.controlState] as unknown as (
      state: StartupState,
      io: StartupIO,
      maxAttempts: number
    ) => StepOf<StateName, StartupOutcome>
  )(state, io, maxAttempts);

const isRunning = (state: StartupState): state is StateOf<'ENSURE_STORAGE' | 'CREATE_CURSORS'> =>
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

/**
 * Startup's invariant (Lamport §5.1.1), asserted by its tests after every transition: the
 * transition is in `SUCCESSORS`, and the attempts stay within one budget for the whole startup.
 */
export const assertStartupInvariants = (
  state: StartupState,
  maxAttempts: number,
  previous?: StartupState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`startup invariant violated in ${state.controlState}: ${clause}`);
  };
  if (isRunning(state)) {
    check(state.errors >= 0 && state.errors < maxAttempts, 'attempts within the budget');
  }
  if (!previous) return;
  const successors: readonly StateName[] = SUCCESSORS[previous.controlState];
  check(
    successors.includes(state.controlState),
    `${previous.controlState} → ${state.controlState}`
  );
  if (isRunning(previous) && isRunning(state)) {
    check(state.errors >= previous.errors, 'one budget: attempts are never reset');
  }
};

export interface StartupDeps {
  readonly client: ElasticsearchClient;
  readonly serverless: boolean;
  /**
   * Every cluster-scope key. Their cursors are created by whichever node starts first, also one
   * that runs none of them: it may publish before a node that does has started, and those
   * events must not be skipped.
   */
  readonly clusterKeys: readonly string[];
  readonly random: () => number;
  readonly sleep: Sleep;
  /** How long incomplete storage is polled before it is reported. */
  readonly storageGrace: number;
}

/**
 * The startup machine's two idempotent actions. Each reports a transient Elasticsearch failure
 * as `retryable` and throws anything else.
 */
export const startupIO = ({
  client,
  serverless,
  clusterKeys,
  random,
  sleep,
  storageGrace,
}: StartupDeps): StartupIO => ({
  ensureStorage: async (signal) => {
    const storage = await ensureStorage({ client, serverless, grace: storageGrace, sleep, signal });
    const sample = random();
    switch (storage.type) {
      case 'ready':
        return { type: 'storage_ready', indexUuid: storage.uuid, sample };
      case 'unusable':
        return { type: 'storage_unusable', reason: storage.reason, sample };
      case 'retryable':
        return { ...storage, sample };
    }
  },
  createCursors: async (indexUuid) => {
    try {
      const checkpoint = await readCheckpoint(client);
      for (const key of clusterKeys) {
        await ensureCursor(client, { key, uuid: indexUuid, seqNo: checkpoint });
      }
      return { type: 'cursors_ready', start: { indexUuid, checkpoint }, sample: random() };
    } catch (error) {
      return { ...retryableOutcome(error), sample: random() };
    }
  },
});
