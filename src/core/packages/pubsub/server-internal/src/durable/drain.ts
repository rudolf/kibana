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
  PubSubHistoryLost,
  PubSubHistoryLostHandler,
} from '@kbn/core-pubsub-server';
import {
  backoffDelay,
  errorMessage,
  PAGE_SIZE,
  type Clock,
  type DurableTimings,
} from './constants';
import type { StoredEvent } from './event_store';
import { invokeWithTimeout } from './invoke';
import { advanceCursors, recordRetry } from './state_store';

export type DeliveryHandler = (
  event: PubSubEvent<unknown>,
  context: PubSubHandlerContext
) => unknown;

/** In-memory state of one durable or broadcast subscription on this node. */
export interface ConsumerKey {
  /** Durable key `<consumer>:<topic>`; also the cursor id suffix. */
  readonly key: string;
  readonly kind: 'durable' | 'broadcast';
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
  /** Queued or running work; excluded from cycles. */
  busy: boolean;
  backoffUntil: number;
  /** Consecutive failures at the head (handler or history-lost hook). */
  attempts: number;
  invocationStartedAt: number | undefined;
  lastProgressAt: number;
  regressionSince: number | undefined;
}

export type WorkItem =
  | {
      readonly type: 'events';
      readonly key: ConsumerKey;
      readonly uuid: string;
      readonly events: readonly StoredEvent[];
      /** Position reached once all `events` are handled (the checkpoint for a short page). */
      readonly scannedTo: number;
    }
  | {
      readonly type: 'lost';
      readonly key: ConsumerKey;
      readonly lost: PubSubHistoryLost;
      /** Moves the cursor to the recovery target. */
      readonly recover: () => Promise<void>;
    };

export interface DrainContext {
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly timings: DurableTimings;
  readonly stopSignal: AbortSignal;
  /** Whether a handler for `key` may start now (alive and still the owner). */
  canRun(key: ConsumerKey): boolean;
  requeue(item: WorkItem): void;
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
    `Pubsub consumer "${key.consumer}" on topic "${key.topic}" failed ${what} (attempt ${key.attempts}), retrying in ${delay}ms: ${error}`
  );
  ctx.requestCycle(delay);
};

/** Persists `key.position` if it is ahead of the stored cursor. */
export const commit = async (ctx: DrainContext, key: ConsumerKey, uuid: string): Promise<void> => {
  if (key.kind !== 'durable' || key.uuid !== uuid || key.position <= key.persisted) {
    return;
  }
  const position = key.position;
  try {
    const failed = await advanceCursors(ctx.client, [{ key: key.key, uuid, seqNo: position }]);
    if (failed.length === 0) {
      key.persisted = Math.max(key.persisted, position);
      key.persistedAt = ctx.clock.monotonic();
    }
  } catch (error) {
    ctx.logger.warn(`Pubsub could not store the position of "${key.key}": ${errorMessage(error)}`);
  }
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
      await commit(ctx, key, uuid);
      ctx.requeue({ ...item, events: events.slice(index) });
      return true;
    }
    const stored = events[index];
    const attempt = key.kind === 'durable' ? key.attempts + 1 : 1;
    key.invocationStartedAt = ctx.clock.monotonic();
    const result = await invokeWithTimeout(
      (signal) => key.handler(toEvent(stored), { signal, attempt }),
      ctx.timings.handlerTimeout,
      ctx.stopSignal
    );
    key.invocationStartedAt = undefined;

    if (!result.ok && key.kind === 'durable') {
      fail(ctx, key, `handling event "${stored.id}"`, result.error);
      void recordRetry(
        ctx.client,
        { key: key.key, uuid, seqNo: key.persisted },
        stored.seqNo,
        key.attempts,
        result.error
      ).catch(() => {});
      break;
    }
    if (!result.ok) {
      ctx.logger.error(
        `Pubsub consumer "${key.consumer}" failed handling topic "${key.topic}" event "${stored.id}": ${result.error}`
      );
    }
    key.attempts = 0;
    key.position = Math.max(key.position, stored.seqNo);
    key.lastProgressAt = ctx.clock.monotonic();
  }
  if (index === events.length && key.uuid === uuid) {
    key.position = Math.max(key.position, scannedTo);
  }
  await commit(ctx, key, uuid);
  if (index === events.length && events.length >= PAGE_SIZE) {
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
    key.invocationStartedAt = ctx.clock.monotonic();
    const result = await invokeWithTimeout(
      (signal) => hook(lost, { signal }),
      ctx.timings.handlerTimeout,
      ctx.stopSignal
    );
    key.invocationStartedAt = undefined;
    if (!result.ok) {
      fail(ctx, key, 'its history-lost hook', result.error);
      return;
    }
  }
  try {
    await recover();
  } catch (error) {
    fail(ctx, key, 'moving past lost history', errorMessage(error));
    return;
  }
  key.attempts = 0;
  ctx.logger.error(
    `Pubsub consumer "${key.consumer}" on topic "${key.topic}" lost events (reason: ${
      lost.reason
    }, from: ${lost.fromSeqNo ?? 'n/a'}, to: ${lost.toSeqNo ?? 'n/a'}) and continues after them.`
  );
  ctx.requestCycle();
};

/** Runs one ready-queue item. The key stays busy only if the item was re-queued. */
export const runWork = async (ctx: DrainContext, item: WorkItem): Promise<void> => {
  let requeued = false;
  try {
    if (item.type === 'events') {
      requeued = await drainEvents(ctx, item);
    } else {
      await recoverHistory(ctx, item);
    }
  } finally {
    item.key.busy = requeued;
  }
};
