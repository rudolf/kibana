/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ActionResult, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { retryLaterBounded } from '../retry';
import { next, type StartupActions } from './next';
import type {
  CreateCursorsState,
  EnsureStorageState,
  StartupEvent,
  StartupResult,
  StartupState,
} from './state';

/**
 * Startup (§3, §13) as a state-action machine: ENSURE_STORAGE → CREATE_CURSORS → ACTIVE |
 * DISABLED. Only transient Elasticsearch failures are retried (a bounded number of times via
 * `retryLaterBounded`); unusable storage and unexpected errors disable at once.
 *
 * It is a machine of its own, not a phase of the consumption machine: it runs, and decides
 * whether the node accepts durable publishes, on nodes that consume nothing; it gives up after
 * a bounded number of attempts where the loop backs off for ever; and membership and cleanup
 * start after it, not after the loop. It is not in the specs, whose traces begin once a node is
 * enrolled.
 */
export type StartupStep = Step<StartupState, StartupEvent>;

const BACKOFF_BASE = 2_000;
const BACKOFF_CAP = 30_000;
const BACKOFF_MIN = 1_000;

const disabled = (reason: string): StartupStep => ({
  state: { controlState: 'DISABLED', reason },
  event: { type: 'disabled', reason },
  wait: 0,
});

const retryStartup = (
  state: EnsureStorageState | CreateCursorsState,
  error: string,
  sample: number,
  maxAttempts: number
): StartupStep => {
  const retry = retryLaterBounded(state, error, sample, {
    base: BACKOFF_BASE,
    cap: BACKOFF_CAP,
    min: BACKOFF_MIN,
    maxAttempts,
  });
  if (retry.exhausted) return disabled(retry.reason);
  return {
    state: retry.state,
    event: { type: 'retrying', attempt: retry.state.errors, delay: retry.delay, error },
    wait: retry.delay,
  };
};

export const startupModel = (
  maxAttempts: number,
  state: StartupState,
  result: ActionResult<StartupResult>
): StartupStep => {
  if (state.controlState === 'ACTIVE' || state.controlState === 'DISABLED') {
    throw new Error(`unexpected startup result in ${state.controlState}`);
  }
  // Actions classify transient failures as `retryable`; a rejection is a bug or misconfiguration.
  if (!result.ok) return disabled(result.error.message);
  const { outcome, sample } = result.value;

  if (state.controlState === 'ENSURE_STORAGE') {
    if (outcome.type === 'unusable') return disabled(outcome.reason);
    if (outcome.type === 'retryable')
      return retryStartup(state, outcome.error, sample, maxAttempts);
    if (outcome.type === 'ready' && 'indexUuid' in outcome) {
      return {
        state: { controlState: 'CREATE_CURSORS', indexUuid: outcome.indexUuid, errors: 0 },
        event: { type: 'storageReady', indexUuid: outcome.indexUuid },
        wait: 0,
      };
    }
  }

  if (state.controlState === 'CREATE_CURSORS') {
    if (outcome.type === 'unusable') return disabled(outcome.reason);
    if (outcome.type === 'retryable')
      return retryStartup(state, outcome.error, sample, maxAttempts);
    if (outcome.type === 'ready' && 'start' in outcome) {
      return {
        state: { controlState: 'ACTIVE', start: outcome.start },
        event: { type: 'active' },
        wait: 0,
      };
    }
  }

  throw new Error(`unexpected ${outcome.type} outcome in ${state.controlState}`);
};

export const startupMachine = (
  actions: StartupActions,
  maxAttempts: number
): StateActionMachine<StartupState, StartupResult, StartupEvent> => ({
  initialState: { controlState: 'ENSURE_STORAGE', errors: 0 },
  next: next(actions),
  model: (state, result) => startupModel(maxAttempts, state, result),
});
