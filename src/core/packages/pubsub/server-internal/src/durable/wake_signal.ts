/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/** A latched wake-up: a `wake()` before `wait()` makes the next wait resolve at once. */
export class WakeSignal {
  private woken = false;
  private waiter: (() => void) | undefined;

  public wake(): void {
    this.woken = true;
    this.waiter?.();
  }

  /** Resolves `true` when woken, `false` after `timeout` or on abort. */
  public async wait(timeout: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.woken && !signal?.aborted) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort = () => {};
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        onAbort = () => resolve();
        timer = setTimeout(resolve, timeout);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.waiter = undefined;
    }
    const woken = this.woken;
    this.woken = false;
    return woken;
  }
}
