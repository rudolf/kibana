/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Sleep } from '@kbn/core-base-server-internal';

/**
 * Virtual time for tests with concurrent waits: `sleep` registers a timer, and `run` fires
 * timers in time order, letting promises settle in between. Nothing waits in real time.
 */
export interface Scheduler {
  readonly now: () => number;
  readonly sleep: Sleep;
  /** Fires timers until `promise` settles; fails if it would need more than `limit` ms. */
  readonly run: <T>(promise: Promise<T>, limit?: number) => Promise<T>;
  /** Fires timers due within `duration`, then moves the clock to its end. */
  readonly advance: (duration: number) => Promise<void>;
}

interface Timer {
  readonly at: number;
  readonly seq: number;
  readonly fire: () => void;
}

export const flushPromises = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

export const scheduler = (): Scheduler => {
  let time = 0;
  let seq = 0;
  let timers: Timer[] = [];
  const next = () =>
    timers.reduce<Timer | undefined>(
      (a, b) => (!a || b.at < a.at || (b.at === a.at && b.seq < a.seq) ? b : a),
      undefined
    );
  const fire = (timer: Timer) => {
    timers = timers.filter((t) => t !== timer);
    time = Math.max(time, timer.at);
    timer.fire();
  };
  return {
    now: () => time,
    sleep: (duration, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const timer: Timer = {
          at: time + Math.max(0, duration),
          seq: seq++,
          fire: () => resolve(),
        };
        timers.push(timer);
        signal?.addEventListener(
          'abort',
          () => {
            timers = timers.filter((t) => t !== timer);
            resolve();
          },
          { once: true }
        );
      }),
    run: async (promise, limit = 24 * 3600_000) => {
      let done = false;
      promise.then(
        () => (done = true),
        () => (done = true)
      );
      const end = time + limit;
      for (;;) {
        await flushPromises();
        if (done) return promise;
        const timer = next();
        if (!timer || timer.at > end) throw new Error(`still pending at ${time}ms`);
        fire(timer);
      }
    },
    advance: async (duration) => {
      const end = time + duration;
      for (;;) {
        await flushPromises();
        const timer = next();
        if (!timer || timer.at > end) break;
        fire(timer);
      }
      time = end;
      await flushPromises();
    },
  };
};
