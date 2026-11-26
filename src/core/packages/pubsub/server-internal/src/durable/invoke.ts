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

export type InvokeResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * Runs `fn` until it settles. After `timeout` its signal is aborted and the result is a failure,
 * but the promise still waits for `fn` to settle, so a key never runs two invocations at once.
 */
export const invokeWithTimeout = async (
  fn: (signal: AbortSignal) => unknown,
  timeout: number,
  stopSignal: AbortSignal
): Promise<InvokeResult> => {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('handler timed out'));
  }, timeout);
  const onStop = () => controller.abort(new Error('Kibana is stopping'));
  stopSignal.addEventListener('abort', onStop, { once: true });

  try {
    await runWithoutRequestContext(() => fn(controller.signal));
    return timedOut ? { ok: false, error: `timed out after ${timeout}ms` } : { ok: true };
  } catch (error) {
    return { ok: false, error: timedOut ? `timed out after ${timeout}ms` : errorMessage(error) };
  } finally {
    clearTimeout(timer);
    stopSignal.removeEventListener('abort', onStop);
  }
};
