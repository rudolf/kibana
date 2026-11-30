/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

const aborted = () => new Error('aborted');

/**
 * A one-slot mailbox: the cycle sends one input to an idle key, the key's machine receives it.
 * It stays `full` from `send` until the receiver's state reflects the item (`settle`).
 */
export class Mailbox<T> {
  private value: { readonly item: T } | undefined;
  private receiver: ((item: T) => void) | undefined;
  private delivered = false;

  public get full(): boolean {
    return this.value !== undefined || this.delivered;
  }

  /** The receiver has processed what it received. */
  public settle(): void {
    this.delivered = false;
  }

  public send(item: T): void {
    if (this.receiver) {
      const receive = this.receiver;
      this.receiver = undefined;
      this.delivered = true;
      receive(item);
      return;
    }
    this.value = { item };
  }

  public receive(signal?: AbortSignal): Promise<T> {
    if (this.value) {
      const { item } = this.value;
      this.value = undefined;
      this.delivered = true;
      return Promise.resolve(item);
    }
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(aborted());
      const onAbort = () => {
        this.receiver = undefined;
        reject(aborted());
      };
      this.receiver = (item) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(item);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
