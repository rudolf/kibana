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

/**
 * Startup (§3) as a state-action machine: ensure storage (aliases, or disabled on partial
 * storage) → create cursors → touch node-scope cursors → ACTIVE. A failed step is retried with
 * backoff; after `maxAttempts` failures in total the node is DISABLED.
 */
export type StartupState =
  | { readonly control: 'ENSURE_STORAGE'; readonly attempts: number }
  | { readonly control: 'CREATE_CURSORS'; readonly attempts: number; readonly uuid: string }
  | { readonly control: 'TOUCH_CURSORS'; readonly attempts: number; readonly uuid: string }
  | { readonly control: 'ACTIVE'; readonly uuid: string }
  | { readonly control: 'DISABLED'; readonly reason: string };

export type StartupEvent =
  | { readonly type: 'advanced' }
  | { readonly type: 'retrying'; readonly error: string; readonly delay: number }
  | { readonly type: 'disabled'; readonly reason: string };

export interface StartupActions {
  /** Creates storage on first use, else checks it is complete; resolves with the log UUID. */
  readonly ensureStorage: Action<string>;
  /** Creates missing cursors at the current checkpoint (cluster scope; this node's node scope). */
  readonly createCursors: (uuid: string) => Action<void>;
  /** Touches this node's node-scope cursors before it consumes. */
  readonly touchCursors: Action<void>;
}

export interface StartupConfig {
  /** Jitter seed (the `kibana.uuid`). */
  readonly seed: string;
  readonly maxAttempts: number;
}

const BACKOFF_BASE = 2_000;
const BACKOFF_CAP = 30_000;
const BACKOFF_MIN = 1_000;

type Result = string | void;

export const startupModel = (
  config: StartupConfig,
  state: StartupState,
  result:
    | { readonly ok: true; readonly value: Result }
    | { readonly ok: false; readonly error: Error }
): Step<StartupState, StartupEvent> => {
  if (state.control === 'ACTIVE' || state.control === 'DISABLED') {
    return { state, event: { type: 'advanced' }, wait: 0 };
  }
  if (!result.ok) {
    const attempts = state.attempts + 1;
    if (attempts >= config.maxAttempts) {
      const reason = result.error.message;
      return {
        state: { control: 'DISABLED', reason },
        event: { type: 'disabled', reason },
        wait: 0,
      };
    }
    const delay = backoffDelay(config.seed, attempts, BACKOFF_BASE, BACKOFF_CAP) + BACKOFF_MIN;
    return {
      state: { ...state, attempts },
      event: { type: 'retrying', error: result.error.message, delay },
      wait: delay,
    };
  }
  const advanced = { type: 'advanced' } as const;
  switch (state.control) {
    case 'ENSURE_STORAGE':
      return {
        state: {
          control: 'CREATE_CURSORS',
          attempts: state.attempts,
          uuid: result.value as string,
        },
        event: advanced,
        wait: 0,
      };
    case 'CREATE_CURSORS':
      return {
        state: { control: 'TOUCH_CURSORS', attempts: state.attempts, uuid: state.uuid },
        event: advanced,
        wait: 0,
      };
    case 'TOUCH_CURSORS':
      return { state: { control: 'ACTIVE', uuid: state.uuid }, event: advanced, wait: 0 };
  }
};

export const startupMachine = (
  actions: StartupActions,
  config: StartupConfig
): StateActionMachine<StartupState, Result, StartupEvent> => ({
  initialState: { control: 'ENSURE_STORAGE', attempts: 0 },
  next: (state) => {
    switch (state.control) {
      case 'ENSURE_STORAGE':
        return actions.ensureStorage;
      case 'CREATE_CURSORS':
        return actions.createCursors(state.uuid);
      case 'TOUCH_CURSORS':
        return actions.touchCursors;
      default:
        return null;
    }
  },
  model: (state, result) => startupModel(config, state, result),
});
