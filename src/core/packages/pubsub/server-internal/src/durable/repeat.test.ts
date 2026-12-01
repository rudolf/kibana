/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { pollDelay, repeat } from './repeat';
import { scheduler } from './scheduler_test_helpers';

describe('repeat', () => {
  it('runs after each delay, backs off on failures, reports errors and ends on abort', async () => {
    const time = scheduler();
    const stop = new AbortController();
    const runs: number[] = [];
    const errors: string[] = [];
    const done = repeat(
      async () => {
        runs.push(time.now());
        if (runs.length === 2) throw new Error('boom');
      },
      {
        delay: (failures) => (failures === 0 ? 100 : 1_000),
        sleep: time.sleep,
        signal: stop.signal,
        onError: (error) => errors.push(String(error)),
      }
    );
    await time.advance(1_300);
    expect(runs).toEqual([100, 200, 1_200, 1_300]);
    expect(errors).toEqual(['Error: boom']);
    stop.abort();
    await time.run(done);
  });
});

describe('pollDelay', () => {
  const limits = { floor: 1_000, base: 1_000, cap: 60_000 };

  it.each<[string, number, number, number]>([
    ['after a success: the floor, never zero', 0, 0.9, 1_000],
    ['after a failure with little jitter: still the floor', 1, 0.1, 1_000],
    ['after repeated failures: full-jitter backoff', 4, 0.5, 4_000],
    ['capped', 20, 0.5, 30_000],
  ])('%s', (_, failures, sample, expected) => {
    expect(pollDelay(failures, sample, limits)).toBe(expected);
  });

  it('keeps a poll that answers at once without advancing from spinning', async () => {
    const time = scheduler();
    const stop = new AbortController();
    let polls = 0;
    const done = repeat(async () => void polls++, {
      delay: (failures) => pollDelay(failures, 0.5, limits),
      sleep: time.sleep,
      signal: stop.signal,
      onError: () => {},
    });
    await time.advance(10_000);
    expect(polls).toBe(10);
    stop.abort();
    await time.run(done);
  });
});
