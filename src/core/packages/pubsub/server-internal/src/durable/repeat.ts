/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Sleep } from '@kbn/core-base-server-internal';

export interface RepeatOptions {
  /** Delay before each run; `failures` counts consecutive failures (0 after a success). */
  readonly delay: (failures: number) => number;
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly onError: (error: unknown) => void;
}

/**
 * Runs `task` repeatedly, each run after `delay`, until `signal` aborts. Used for cleanup, the
 * node-scope touch and the checkpoint long-poll: loops with nothing to decide need no machine.
 */
export const repeat = async (
  task: (signal: AbortSignal) => Promise<void>,
  { delay, sleep, signal, onError }: RepeatOptions
): Promise<void> => {
  let failures = 0;
  while (!signal.aborted) {
    await sleep(delay(failures), signal);
    if (signal.aborted) return;
    try {
      await task(signal);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (!signal.aborted) onError(error);
    }
  }
};
