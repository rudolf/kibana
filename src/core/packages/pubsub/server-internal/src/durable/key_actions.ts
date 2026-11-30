/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Logger } from '@kbn/logging';
import type {
  PubSubEvent,
  PubSubHandlerContext,
  PubSubHistoryLostHandler,
  PubSubScope,
} from '@kbn/core-pubsub-server';
import { errorMessage } from './constants';
import type { StoredEvent } from './event_store';
import { invokeWithTimeout } from './invoke';
import type { KeyActions, KeyInput, KeyResult } from './key_machine';
import type { Mailbox } from './mailbox';
import type { Slots } from './slots';
import { advanceCursors } from './state_store';

export type DeliveryHandler = (
  event: PubSubEvent<unknown>,
  context: PubSubHandlerContext
) => unknown;

/** A durable-topic subscription on this node: what never changes about a key. */
export interface KeySpec {
  /** `<consumer>:<topic>` (cluster scope) or `<consumer>:<topic>:<kibana.uuid>` (node scope); the cursor id suffix. */
  readonly key: string;
  readonly scope: PubSubScope;
  /** Node scope: this node's `kibana.uuid`, stored on the cursor. */
  readonly node?: string;
  /** Runs only while this node is the rendezvous owner (cluster scope). */
  readonly requiresOwnership: boolean;
  /** Offered for assignment in the heartbeat (cluster scope on background-tasks nodes). */
  readonly advertised: boolean;
  /** Committed by the next cycle after each page; otherwise stored lazily only (node scope). */
  readonly commitAfterDrain: boolean;
  readonly topic: string;
  readonly consumer: string;
  readonly handler: DeliveryHandler;
  readonly onHistoryLost?: PubSubHistoryLostHandler;
}

export interface KeyActionDeps {
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly slots: Slots;
  readonly mailbox: Mailbox<KeyInput>;
  readonly handlerTimeout: number;
  /** Whether this node runs the key now (owned, or node scope). */
  readonly canRun: () => boolean;
}

const toEvent = (stored: StoredEvent): PubSubEvent<unknown> =>
  Object.freeze({
    id: stored.id,
    topic: stored.topic,
    publisher: stored.publisher,
    acceptedAt: stored.acceptedAt,
    data: JSON.parse(stored.serializedData),
  });

/** Runs `fn` in a handler slot; the slot is freed when it settles or times out. */
const inSlot = async (
  deps: KeyActionDeps,
  what: string,
  fn: (signal: AbortSignal) => unknown,
  signal: AbortSignal | undefined
): Promise<KeyResult | undefined> => {
  if (!deps.canRun() || signal?.aborted) return { type: 'abandoned' };
  const release = await deps.slots.acquire(signal);
  try {
    if (!deps.canRun()) return { type: 'abandoned' };
    const stop = signal ?? new AbortController().signal;
    const result = await invokeWithTimeout(fn, deps.handlerTimeout, stop);
    if (result.ok) return undefined;
    return result.settled
      ? { type: 'timedOut', what, error: result.error, settled: result.settled }
      : { type: 'failed', what, error: result.error };
  } finally {
    release();
  }
};

export const keyActions = (spec: KeySpec, deps: KeyActionDeps): KeyActions => ({
  receive: (signal) => deps.mailbox.receive(signal),
  deliver: (stored, attempt) => async (signal) =>
    (await inSlot(
      deps,
      `handling event "${stored.id}"`,
      (handlerSignal) => spec.handler(toEvent(stored), { signal: handlerSignal, attempt }),
      signal
    )) ?? { type: 'delivered' },
  recover: (lost, uuid) => async (signal) => {
    if (!deps.canRun() || signal?.aborted) return { type: 'abandoned' };
    const hook = spec.onHistoryLost;
    if (hook) {
      const failure = await inSlot(
        deps,
        'its history-lost hook',
        (s) => hook(lost, { signal: s }),
        signal
      );
      if (failure) return failure;
    }
    // Logged before the cursor moves, so a crash in between still leaves a record.
    deps.logger.error(
      `Pubsub consumer "${spec.consumer}" (scope: ${spec.scope}) on topic "${spec.topic}" lost events ` +
        `${lost.fromSeqNo}..${lost.toSeqNo} to retention and continues after them.`
    );
    try {
      const failed = await advanceCursors(deps.client, [
        { key: spec.key, uuid, seqNo: lost.toSeqNo },
      ]);
      if (failed.length > 0) throw new Error('cursor update failed');
    } catch (error) {
      return { type: 'failed', what: 'moving past lost history', error: errorMessage(error) };
    }
    return { type: 'recovered', fence: lost.toSeqNo };
  },
});
