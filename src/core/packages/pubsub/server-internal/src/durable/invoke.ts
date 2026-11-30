/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { runWithoutRequestContext } from '../run_without_request_context';
import { errorMessage } from './constants';

export type InvokeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      /** Set on timeout: resolves when the abandoned invocation finally settles. */
      readonly settled?: Promise<void>;
    };

/**
 * Runs `fn`. After `timeout` its signal is aborted and the result is a failure carrying
 * `settled`: the caller frees its slot but keeps the key blocked until the invocation settles,
 * so a key never has two invocations at once and a hang costs only its own key.
 */
export const invokeWithTimeout = async (
  fn: (signal: AbortSignal) => unknown,
  timeout: number,
  stopSignal: AbortSignal
): Promise<InvokeResult> => {
  const controller = new AbortController();
  const onStop = () => controller.abort(new Error('Kibana is stopping'));
  stopSignal.addEventListener('abort', onStop, { once: true });

  const outcome: Promise<InvokeResult> = (async () => {
    try {
      await runWithoutRequestContext(() => fn(controller.signal));
      return { ok: true } as const;
    } catch (error) {
      return { ok: false, error: errorMessage(error) } as const;
    } finally {
      stopSignal.removeEventListener('abort', onStop);
    }
  })();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeout);
  });
  const first = await Promise.race([outcome, timedOut]);
  clearTimeout(timer);
  if (first !== 'timeout') {
    return first;
  }
  controller.abort(new Error('handler timed out'));
  return {
    ok: false,
    error: `timed out after ${timeout}ms`,
    settled: outcome.then(() => undefined),
  };
};
