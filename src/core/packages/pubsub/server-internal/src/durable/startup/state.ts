/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/**
 * State types of the startup machine (§3, §13): ENSURE_STORAGE → CREATE_CURSORS → ACTIVE |
 * DISABLED. One flat type per control state carrying only the data valid there, plus named
 * outcomes (`ready | unusable | retryable`) and typed events.
 */

/**
 * Where the log stood when this node started. Node-scope keys begin here, in memory: they
 * handle what is stored after it, and nothing from before.
 */
export interface StartPosition {
  readonly indexUuid: string;
  readonly checkpoint: number;
}

export interface EnsureStorageState {
  readonly controlState: 'ENSURE_STORAGE';
  /** Consecutive transient failures in this phase. */
  readonly errors: number;
}

export interface CreateCursorsState {
  readonly controlState: 'CREATE_CURSORS';
  /** The events index UUID verified by ENSURE_STORAGE. */
  readonly indexUuid: string;
  /** Consecutive transient failures in this phase. */
  readonly errors: number;
}

export interface ActiveState {
  readonly controlState: 'ACTIVE';
  readonly start: StartPosition;
}

export interface DisabledState {
  readonly controlState: 'DISABLED';
  readonly reason: string;
}

export type StartupState = EnsureStorageState | CreateCursorsState | ActiveState | DisabledState;

export type StartupControlState = StartupState['controlState'];
export type StartupActionState = Extract<StartupControlState, 'ENSURE_STORAGE' | 'CREATE_CURSORS'>;

export type EnsureStorageOutcome =
  | { readonly type: 'ready'; readonly indexUuid: string }
  | { readonly type: 'unusable'; readonly reason: string }
  | { readonly type: 'retryable'; readonly error: string };

export type CreateCursorsOutcome =
  | { readonly type: 'ready'; readonly start: StartPosition }
  | { readonly type: 'unusable'; readonly reason: string }
  | { readonly type: 'retryable'; readonly error: string };

export type StartupOutcome = EnsureStorageOutcome | CreateCursorsOutcome;

export interface StartupResult {
  readonly outcome: StartupOutcome;
  /** Jitter sample in [0, 1), drawn by the action so the model stays pure. */
  readonly sample: number;
}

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
