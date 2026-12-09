/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { backoffDelay } from './constants';

export interface RetryState {
  readonly errors: number;
}

export interface RetryPolicy {
  readonly base: number;
  readonly cap: number;
  readonly min?: number;
}

export interface BoundedRetryPolicy extends RetryPolicy {
  readonly maxAttempts: number;
}

export interface RetryStep<S extends RetryState> {
  readonly exhausted: false;
  readonly state: S;
  readonly delay: number;
}

export type BoundedRetryStep<S extends RetryState> =
  | RetryStep<S>
  | { readonly exhausted: true; readonly reason: string };

/**
 * Advances the failure count and computes full-jitter exponential backoff for an unbounded retry.
 */
export const retryLater = <S extends RetryState>(
  state: S,
  sample: number,
  { base, cap, min = 0 }: RetryPolicy
): RetryStep<S> => {
  const errors = state.errors + 1;
  const delay = backoffDelay(sample, errors, base, cap) + min;
  return { exhausted: false, state: { ...state, errors }, delay };
};

/**
 * Advances the failure count for a bounded retry, reporting exhaustion once `maxAttempts` is hit.
 */
export const retryLaterBounded = <S extends RetryState>(
  state: S,
  error: string,
  sample: number,
  { base, cap, min = 0, maxAttempts }: BoundedRetryPolicy
): BoundedRetryStep<S> => {
  const errors = state.errors + 1;
  if (errors >= maxAttempts) {
    return { exhausted: true, reason: `${error} (after ${errors} attempts)` };
  }
  const delay = backoffDelay(sample, errors, base, cap) + min;
  return { exhausted: false, state: { ...state, errors }, delay };
};
