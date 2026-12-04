/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Sleep } from '@kbn/core-base-server-internal';
import { runWithoutRequestContext } from '../run_without_request_context';
import { errorMessage } from './constants';

export type InvokeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      /** Set when abandoned: resolves once the invocation finally settles. */
      readonly settled?: Promise<void>;
    };

export interface InvokeOptions {
  readonly timeout: number;
  readonly sleep: Sleep;
  /** Shutdown: aborts the handler's signal; its completion is still awaited. */
  readonly stop: AbortSignal;
  /** End of the shutdown grace: stop waiting, as on timeout. */
  readonly abandon: AbortSignal;
}

/**
 * Runs `fn`. After `timeout` (or once abandoned) its signal is aborted and the result is a
 * failure carrying `settled`: the caller frees its slot but keeps the key blocked until the
 * invocation settles, so a key never has two invocations at once.
 */
export const invokeWithTimeout = async (
  fn: (signal: AbortSignal) => unknown,
  { timeout, sleep, stop, abandon }: InvokeOptions
): Promise<InvokeResult> => {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, stop]);
  const outcome: Promise<InvokeResult> = (async () => {
    try {
      await runWithoutRequestContext(() => fn(signal));
      return { ok: true } as const;
    } catch (error) {
      return { ok: false, error: errorMessage(error) } as const;
    }
  })();
  const done = new AbortController();
  const expired = sleep(timeout, AbortSignal.any([done.signal, abandon])).then(
    () => 'expired' as const
  );
  const first = await Promise.race([outcome, expired]);
  done.abort();
  if (first !== 'expired') return first;
  controller.abort(new Error('handler timed out'));
  return {
    ok: false,
    error: abandon.aborted ? 'abandoned at shutdown' : `timed out after ${timeout}ms`,
    settled: outcome.then(() => undefined),
  };
};

/** The abandoned invocations that are still running: a key waits for its own to settle. */
export interface Settlements {
  /** Notes an abandoned invocation of `key`; `settled` resolves when it has finally ended. */
  readonly track: (key: string, settled: Promise<void>) => void;
  /** The keys among `keys` with no abandoned invocation still running. */
  readonly settled: (keys: Iterable<string>) => Set<string>;
}

/** `onSettled` is called whenever an abandoned invocation ends. */
export const settlements = (onSettled: () => void): Settlements => {
  // A key has one invocation at a time, so its name identifies the invocation.
  const running = new Set<string>();
  return {
    track: (key, settled) => {
      running.add(key);
      void settled.then(() => {
        running.delete(key);
        onSettled();
      });
    },
    settled: (keys) => new Set([...keys].filter((key) => !running.has(key))),
  };
};
