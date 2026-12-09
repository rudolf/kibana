/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { retryLater, retryLaterBounded } from './retry';

describe('retryLater', () => {
  it.each<[number, number, number, number]>([
    [0, 0.5, 1, 500],
    [1, 0.5, 2, 1_000],
    [2, 0.5, 3, 2_000],
    [10, 0.5, 11, 5_000], // capped at 10_000 * 0.5
  ])('errors=%i sample=%f → errors=%i delay=%i', (errors, sample, nextErrors, delay) => {
    const step = retryLater({ errors, tag: 'x' }, sample, { base: 1_000, cap: 10_000 });
    expect(step).toEqual({ exhausted: false, state: { errors: nextErrors, tag: 'x' }, delay });
  });
});

describe('retryLaterBounded', () => {
  const policy = { base: 2_000, cap: 30_000, min: 1_000, maxAttempts: 3 };

  it('retries with min + jittered exponential delay until maxAttempts', () => {
    expect(retryLaterBounded({ errors: 0 }, '503', 0.5, policy)).toEqual({
      exhausted: false,
      state: { errors: 1 },
      delay: 2_000,
    });
    expect(retryLaterBounded({ errors: 1 }, '503', 0.5, policy)).toEqual({
      exhausted: false,
      state: { errors: 2 },
      delay: 3_000,
    });
  });

  it('reports exhaustion once attempts reach maxAttempts', () => {
    expect(retryLaterBounded({ errors: 2 }, '503', 0.5, policy)).toEqual({
      exhausted: true,
      reason: '503 (after 3 attempts)',
    });
  });
});
