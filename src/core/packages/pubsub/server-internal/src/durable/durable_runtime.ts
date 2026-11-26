/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { randomUUID } from 'crypto';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Logger } from '@kbn/logging';
import type { PubSubHistoryLostHandler } from '@kbn/core-pubsub-server';
import {
  backoffDelay,
  CLEANUP_KEY,
  durableKey,
  errorMessage,
  EVENTS_INDEX,
  type Clock,
  type DurableTimings,
} from './constants';
import { runCleanup } from './cleanup';
import { ConsumerLoop, readCheckpoint } from './consumer_loop';
import type { ConsumerKey, DeliveryHandler } from './drain';
import { storeEvent, type PublishInput } from './event_store';
import { ensureIndices } from './indices';
import { Membership } from './membership';
import { createCursor } from './state_store';

export interface DurableSubscription {
  readonly topic: string;
  readonly consumer: string;
  readonly delivery: 'durable' | 'broadcast';
  readonly handler: DeliveryHandler;
  readonly onHistoryLost?: PubSubHistoryLostHandler;
}

export interface DurableRuntimeOptions {
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly timings: DurableTimings;
  readonly retention: number;
  readonly maxConcurrentHandlers: number;
  readonly kibanaVersion: string;
  readonly serverless: boolean;
  /** Only background-tasks nodes run durable consumers and cleanup. */
  readonly backgroundTasks: boolean;
  readonly subscriptions: readonly DurableSubscription[];
  /** Random per process by default; never `serverUuid`, which cloned data dirs duplicate. */
  readonly instanceId?: string;
}

const START_ATTEMPTS = 5;

/** The durable pub/sub runtime of one Kibana node. */
export class DurableRuntime {
  public readonly instanceId: string;
  private readonly keys: ConsumerKey[];
  private readonly stopController = new AbortController();
  private readonly timers = new Set<NodeJS.Timeout>();
  private membership: Membership | undefined;
  private loop: ConsumerLoop | undefined;

  constructor(private readonly options: DurableRuntimeOptions) {
    this.instanceId = options.instanceId ?? randomUUID();
    const now = options.clock.monotonic();
    this.keys = options.subscriptions
      .filter((s) => s.delivery === 'broadcast' || options.backgroundTasks)
      .map((s) => ({
        key: durableKey(s.consumer, s.topic),
        kind: s.delivery,
        topic: s.topic,
        consumer: s.consumer,
        handler: s.handler,
        onHistoryLost: s.onHistoryLost,
        uuid: undefined,
        position: -1,
        persisted: -1,
        persistedAt: now,
        busy: false,
        backoffUntil: -Infinity,
        attempts: 0,
        invocationStartedAt: undefined,
        lastProgressAt: now,
        regressionSince: undefined,
      }));
  }

  /** Startup (§3). Resolves `false` if durable could not start; this node then rejects durable publishes. */
  public async start(): Promise<boolean> {
    const { logger, clock, timings } = this.options;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.init();
        break;
      } catch (error) {
        if (attempt >= START_ATTEMPTS || this.stopController.signal.aborted) {
          logger.error(`Durable pubsub is disabled on this node: ${errorMessage(error)}`);
          return false;
        }
        await this.sleep(backoffDelay(clock, attempt, 2_000, 30_000) + 1_000);
      }
    }
    this.every(timings.heartbeatInterval, () => this.tick());
    if (this.options.backgroundTasks) {
      this.every(timings.cleanupInterval, () => this.cleanup());
    }
    if (this.keys.length > 0) {
      void this.wakeLoop();
    }
    return true;
  }

  public async publish(input: PublishInput): Promise<{ acceptedAt: string; duplicate: boolean }> {
    return storeEvent(this.options.client, input);
  }

  public async stop(): Promise<void> {
    this.stopController.abort();
    this.timers.forEach((timer) => clearTimeout(timer));
    await this.loop?.stop();
    await this.membership?.leave().catch(() => {});
  }

  private async init(): Promise<void> {
    const { client, subscriptions, serverless, backgroundTasks, clock, timings } = this.options;
    const { uuid } = await ensureIndices(client, serverless);
    const checkpoint = await readCheckpoint(client);
    for (const s of subscriptions.filter(({ delivery }) => delivery === 'durable')) {
      await createCursor(client, { key: durableKey(s.consumer, s.topic), uuid, seqNo: checkpoint });
    }
    this.keys
      .filter(({ kind }) => kind === 'broadcast')
      .forEach((key) => {
        key.uuid = uuid;
        key.position = checkpoint;
      });

    if (backgroundTasks) {
      this.membership = new Membership({
        client,
        clock,
        timings,
        instanceId: this.instanceId,
        kibanaVersion: this.options.kibanaVersion,
        advertisedKeys: () => this.advertisedKeys(),
      });
      await this.membership.heartbeat();
    }
    const membership = this.membership;
    this.loop = new ConsumerLoop({
      client,
      clock,
      timings,
      logger: this.options.logger,
      maxConcurrentHandlers: this.options.maxConcurrentHandlers,
      keys: this.keys,
      owns: (key) => membership?.owns(key) ?? false,
    });
  }

  /** Keys this node offers to run: none hung past the grace, none at all if every slot is hung. */
  private advertisedKeys(): string[] {
    const { clock, timings, maxConcurrentHandlers } = this.options;
    const now = clock.monotonic();
    const hungAfter = timings.handlerTimeout + timings.hungGrace;
    const durable = this.keys.filter(({ kind }) => kind === 'durable');
    const hung = new Set(
      durable
        .filter(
          (k) => k.invocationStartedAt !== undefined && now - k.invocationStartedAt > hungAfter
        )
        .map((k) => k.key)
    );
    if (hung.size >= maxConcurrentHandlers) return [];
    return [CLEANUP_KEY, ...durable.filter((k) => !hung.has(k.key)).map((k) => k.key)];
  }

  /** Heartbeat, view refresh, no-progress warnings, and a cycle (also the fallback wake). */
  private async tick(): Promise<void> {
    const { logger, clock, timings } = this.options;
    if (this.membership) {
      await this.membership
        .heartbeat()
        .catch((e) => logger.warn(`Pubsub heartbeat failed: ${errorMessage(e)}`));
      await this.membership
        .refreshView()
        .catch((e) => logger.warn(`Pubsub membership read failed: ${errorMessage(e)}`));
    }
    const now = clock.monotonic();
    for (const key of this.keys) {
      const stuck = key.attempts > 0 || key.invocationStartedAt !== undefined;
      if (stuck && now - key.lastProgressAt > timings.noProgressWarning) {
        logger.warn(
          `Pubsub consumer "${key.consumer}" on topic "${key.topic}" is not progressing.`
        );
        key.lastProgressAt = now; // warn again after another interval
      }
    }
    this.loop?.requestCycle();
  }

  private async cleanup(): Promise<void> {
    if (!this.membership?.owns(CLEANUP_KEY)) return;
    const { client, logger, clock, retention, timings } = this.options;
    try {
      const deleted = await runCleanup({
        client,
        logger,
        clock,
        retention,
        budget: timings.cleanupBudget,
      });
      if (deleted > 0) logger.debug(`Pubsub cleanup deleted ${deleted} expired events.`);
    } catch (error) {
      logger.warn(`Pubsub cleanup failed: ${errorMessage(error)}`);
    }
  }

  /** Long-polls the events index checkpoint and wakes the loop when it advances (§5.1). */
  private async wakeLoop(): Promise<void> {
    const { client, clock, timings } = this.options;
    const signal = this.stopController.signal;
    let known: number | undefined;
    let errors = 0;
    while (!signal.aborted) {
      try {
        const response = await client.fleet.globalCheckpoints(
          {
            index: EVENTS_INDEX,
            wait_for_advance: known !== undefined,
            checkpoints: known !== undefined ? [known] : [],
            timeout: `${timings.longPollTimeout}ms`,
          },
          { signal, requestTimeout: timings.longPollTimeout + 10_000 }
        );
        const checkpoint = response.global_checkpoints[0];
        if (checkpoint !== known) this.loop?.requestCycle(0, checkpoint);
        known = checkpoint;
        errors = 0;
      } catch {
        if (signal.aborted) return;
        errors += 1;
        await this.sleep(
          backoffDelay(clock, errors, timings.backpressureBase, timings.backpressureCap)
        );
      }
    }
  }

  private every(interval: number, fn: () => Promise<void>): void {
    const run = async () => {
      await fn();
      if (!this.stopController.signal.aborted) schedule();
    };
    const schedule = () => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void run();
      }, interval);
      this.timers.add(timer);
    };
    schedule();
  }

  /** Resolves after `ms`, or at once when stopping. */
  private sleep(ms: number): Promise<void> {
    const signal = this.stopController.signal;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.timers.delete(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.timers.add(timer);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
