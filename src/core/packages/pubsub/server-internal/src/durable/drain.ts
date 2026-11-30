/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Logger } from '@kbn/logging';
import type {
  PubSubEvent,
  PubSubHandlerContext,
  PubSubHistoryLost,
  PubSubHistoryLostHandler,
  PubSubScope,
} from '@kbn/core-pubsub-server';
import { backoffDelay, errorMessage, type Clock, type DurableTimings } from './constants';
import type { StoredEvent } from './event_store';
import { invokeWithTimeout, type InvokeResult } from './invoke';

export type DeliveryHandler = (
  event: PubSubEvent<unknown>,
  context: PubSubHandlerContext
) => unknown;

/** In-memory state of one durable-topic subscription on this node. */
export interface ConsumerKey {
  /** `<consumer>:<topic>` (cluster scope) or `<consumer>:<topic>:<kibana.uuid>` (node scope); the cursor id suffix. */
  readonly key: string;
  readonly scope: PubSubScope;
  /** Node scope: this node's `kibana.uuid`, stored on the cursor. */
  readonly node?: string;
  /** Runs only while this node is the rendezvous owner (cluster scope). */
  readonly requiresOwnership: boolean;
  /** Offered for assignment in the heartbeat (cluster scope on background-tasks nodes). */
  readonly advertised: boolean;
  /** Commit after every drain; otherwise positions are stored lazily only (node scope). */
  readonly commitAfterDrain: boolean;
  readonly topic: string;
  readonly consumer: string;
  readonly handler: DeliveryHandler;
  readonly onHistoryLost?: PubSubHistoryLostHandler;
  /** Log that `position` refers to. */
  uuid: string | undefined;
  /** Delivered or scanned through (in memory); ≥ `persisted` within one log. */
  position: number;
  /** Last cursor value known to be stored. */
  persisted: number;
  persistedAt: number;
  /** Queued or running work, or an invocation that timed out and has not settled; excluded from cycles. */
  busy: boolean;
  /** Set while a timed-out invocation has not settled: the key stays blocked, the slot is free. */
  unsettled: Promise<void> | undefined;
  /** Stopped with an error (log identity mismatch, missing cursor, or `C > G`); never runs again. */
  stopped: boolean;
  backoffUntil: number;
  /** Consecutive failures at the head (handler or history-lost hook). */
  attempts: number;
  invocationStartedAt: number | undefined;
  lastProgressAt: number;
  /** Since when the cursor has been above the checkpoint. */
  aheadSince: number | undefined;
}

export type WorkItem =
  | {
      readonly type: 'events';
      readonly key: ConsumerKey;
      readonly uuid: string;
      readonly events: readonly StoredEvent[];
      /** Position reached once all `events` are handled (the checkpoint for a short page). */
      readonly scannedTo: number;
      /** The search page was full: more events may follow `scannedTo`. */
      readonly more: boolean;
    }
  | {
      readonly type: 'lost';
      readonly key: ConsumerKey;
      readonly lost: PubSubHistoryLost;
      /** Moves the cursor to the fence. */
      readonly recover: () => Promise<void>;
    };

export interface DrainContext {
  readonly logger: Logger;
  readonly clock: Clock;
  readonly timings: DurableTimings;
  readonly stopSignal: AbortSignal;
  /** Whether a handler for `key` may start now (alive and still the owner). */
  canRun(key: ConsumerKey): boolean;
  requeue(item: WorkItem): void;
  /** Stores `key.position` (batched with other keys); never throws. */
  commit(key: ConsumerKey): Promise<void>;
  requestCycle(delay?: number): void;
}

const toEvent = (stored: StoredEvent): PubSubEvent<unknown> =>
  Object.freeze({
    id: stored.id,
    topic: stored.topic,
    publisher: stored.publisher,
    acceptedAt: stored.acceptedAt,
    data: JSON.parse(stored.serializedData),
  });

const fail = (ctx: DrainContext, key: ConsumerKey, what: string, error: string): void => {
  key.attempts += 1;
  const delay = backoffDelay(ctx.clock, key.attempts, ctx.timings.retryBase, ctx.timings.retryCap);
  key.backoffUntil = ctx.clock.monotonic() + delay;
  ctx.logger.warn(
    `Pubsub consumer "${key.consumer}" (scope: ${key.scope}) on topic "${key.topic}" failed ${what} (attempt ${key.attempts}), retrying in ${delay}ms: ${error}`
  );
  ctx.requestCycle(delay);
};

/** Runs one invocation; a timed-out one keeps the key blocked (not the slot) until it settles. */
const invoke = async (
  ctx: DrainContext,
  key: ConsumerKey,
  fn: (signal: AbortSignal) => unknown
): Promise<InvokeResult> => {
  key.invocationStartedAt = ctx.clock.monotonic();
  const result = await invokeWithTimeout(fn, ctx.timings.handlerTimeout, ctx.stopSignal);
  if (!result.ok && result.settled) {
    key.unsettled = result.settled.then(() => {
      key.invocationStartedAt = undefined;
      key.unsettled = undefined;
      key.busy = false;
      ctx.requestCycle();
    });
  } else {
    key.invocationStartedAt = undefined;
  }
  return result;
};

const drainEvents = async (
  ctx: DrainContext,
  item: Extract<WorkItem, { type: 'events' }>
): Promise<boolean> => {
  const { key, uuid, events, scannedTo } = item;
  const started = ctx.clock.monotonic();
  let index = 0;
  for (; index < events.length; index++) {
    if (ctx.stopSignal.aborted || key.uuid !== uuid || !ctx.canRun(key)) {
      break;
    }
    if (index > 0 && ctx.clock.monotonic() - started > ctx.timings.drainBudget) {
      await ctx.commit(key);
      ctx.requeue({ ...item, events: events.slice(index) });
      return true;
    }
    const stored = events[index];
    const attempt = key.attempts + 1;
    const result = await invoke(ctx, key, (signal) =>
      key.handler(toEvent(stored), { signal, attempt })
    );
    if (!result.ok) {
      fail(ctx, key, `handling event "${stored.id}"`, result.error);
      break;
    }
    key.attempts = 0;
    key.position = Math.max(key.position, stored.seqNo);
    key.lastProgressAt = ctx.clock.monotonic();
  }
  if (index === events.length && key.uuid === uuid) {
    key.position = Math.max(key.position, scannedTo);
  }
  await ctx.commit(key);
  if (index === events.length && item.more) {
    ctx.requestCycle();
  }
  return false;
};

const recoverHistory = async (
  ctx: DrainContext,
  { key, lost, recover }: Extract<WorkItem, { type: 'lost' }>
): Promise<void> => {
  const hook = key.onHistoryLost;
  if (ctx.stopSignal.aborted || !ctx.canRun(key)) {
    return;
  }
  if (hook) {
    const result = await invoke(ctx, key, (signal) => hook(lost, { signal }));
    if (!result.ok) {
      fail(ctx, key, 'its history-lost hook', result.error);
      return;
    }
  }
  // Logged before the cursor moves, so a crash in between still leaves a record.
  ctx.logger.error(
    `Pubsub consumer "${key.consumer}" (scope: ${key.scope}) on topic "${key.topic}" lost events ` +
      `${lost.fromSeqNo}..${lost.toSeqNo} to retention and continues after them.`
  );
  try {
    await recover();
  } catch (error) {
    fail(ctx, key, 'moving past lost history', errorMessage(error));
    return;
  }
  key.attempts = 0;
  ctx.requestCycle();
};

/** Runs one ready-queue item. The key stays busy if the item was re-queued or an invocation is unsettled. */
export const runWork = async (ctx: DrainContext, item: WorkItem): Promise<void> => {
  let requeued = false;
  try {
    if (item.type === 'events') {
      requeued = await drainEvents(ctx, item);
    } else {
      await recoverHistory(ctx, item);
    }
  } finally {
    item.key.busy = requeued || item.key.unsettled !== undefined;
  }
};
