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
import { ensureStorage, readCheckpoint, retryableOutcome, type StorageOutcome } from './indices';
import { ensureCursor } from './state_store';

/**
 * Startup (§3, §13) as a state-action machine with one idempotent action: STARTING until the
 * action reports the storage and the cluster-scope cursors ready (ACTIVE), or durable pub/sub
 * cannot run here (DISABLED). Only transient Elasticsearch failures are retried, a bounded number of times;
 * unusable storage and unexpected errors disable at once.
 *
 * It is a machine of its own, not a phase of the consumption machine: it runs, and decides
 * whether the node accepts durable publishes, on nodes that consume nothing; it gives up after
 * a bounded number of attempts where the loop backs off for ever; and membership and cleanup
 * start after it, not after the loop. It is not in the specs, whose traces begin
 * once a node is enrolled.
 */
/**
 * Where the log stood when this node started. Node-scope keys begin here, in memory: they
 * handle what is stored after it, and nothing from before.
 */
export interface StartPosition {
  readonly generation: string;
  readonly checkpoint: number;
}

export type StartupState =
  /** `failures`: transient failures so far. */
  | { readonly type: 'STARTING'; readonly failures: number }
  | { readonly type: 'ACTIVE'; readonly start: StartPosition }
  | { readonly type: 'DISABLED'; readonly reason: string };

export type StartupOutcome =
  | { readonly type: 'ready'; readonly start: StartPosition }
  | Exclude<StorageOutcome, { type: 'ready' }>;

export interface StartupResult {
  readonly outcome: StartupOutcome;
  /** Jitter sample in [0, 1), drawn by the action so the model stays pure. */
  readonly sample: number;
}

export type StartupEvent =
  | { readonly type: 'active' }
  | {
      readonly type: 'retrying';
      readonly attempt: number;
      readonly delay: number;
      readonly error: string;
    }
  | { readonly type: 'disabled'; readonly reason: string };

type StartupStep = Step<StartupState, StartupEvent>;

const BACKOFF_BASE = 2_000;
const BACKOFF_CAP = 30_000;
const BACKOFF_MIN = 1_000;

const disabled = (reason: string): StartupStep => ({
  state: { type: 'DISABLED', reason },
  event: { type: 'disabled', reason },
  wait: 0,
});

export const startupModel = (
  maxAttempts: number,
  state: StartupState,
  result: ActionResult<StartupResult>
): StartupStep => {
  if (state.type !== 'STARTING') {
    throw new Error(`unexpected startup result in ${state.type}`);
  }
  // The action reports transient failures itself: a rejection is a bug or a misconfiguration.
  if (!result.ok) return disabled(result.error.message);
  const { outcome, sample } = result.value;
  if (outcome.type === 'ready') {
    return { state: { type: 'ACTIVE', start: outcome.start }, event: { type: 'active' }, wait: 0 };
  }
  if (outcome.type === 'unusable') return disabled(outcome.reason);
  const failures = state.failures + 1;
  if (failures >= maxAttempts) {
    return disabled(`${outcome.error} (after ${failures} attempts)`);
  }
  const delay = backoffDelay(sample, failures, BACKOFF_BASE, BACKOFF_CAP) + BACKOFF_MIN;
  return {
    state: { type: 'STARTING', failures },
    event: { type: 'retrying', attempt: failures, delay, error: outcome.error },
    wait: delay,
  };
};

export const startupMachine = (
  action: Action<StartupResult>,
  maxAttempts: number
): StateActionMachine<StartupState, StartupResult, StartupEvent> => ({
  initialState: { type: 'STARTING', failures: 0 },
  next: (state) => (state.type === 'STARTING' ? action : null),
  model: (state, result) => startupModel(maxAttempts, state, result),
});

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
 * Ensures the storage, then the cluster-scope cursors at the current checkpoint. Safe to
 * repeat: once the storage and the cursors exist, it writes nothing.
 */
const initialise = async (
  { client, serverless, clusterKeys, sleep, storageGrace }: StartupDeps,
  signal?: AbortSignal
): Promise<StartupOutcome> => {
  const storage = await ensureStorage({ client, serverless, grace: storageGrace, sleep, signal });
  if (storage.type !== 'ready') return storage;
  const { uuid } = storage;
  try {
    const checkpoint = await readCheckpoint(client);
    for (const key of clusterKeys) {
      await ensureCursor(client, { key, uuid, seqNo: checkpoint });
    }
    return { type: 'ready', start: { generation: uuid, checkpoint } };
  } catch (error) {
    return retryableOutcome(error);
  }
};

/** The startup machine's action: one attempt, reporting what it found. */
export const startupAction =
  (deps: StartupDeps): Action<StartupResult> =>
  async (signal) => ({ outcome: await initialise(deps, signal), sample: deps.random() });
