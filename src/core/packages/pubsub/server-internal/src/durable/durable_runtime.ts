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
import type { PubSubHistoryLostHandler, PubSubScope } from '@kbn/core-pubsub-server';
import {
  backoffDelay,
  CLEANUP_KEY,
  durableKey,
  errorMessage,
  EVENTS_INDEX,
  type Clock,
  type DurableTimings,
} from './constants';
import { collectAbandonedCursors, runCleanup } from './cleanup';
import { ConsumerLoop, readCheckpoint } from './consumer_loop';
import type { ConsumerKey, DeliveryHandler } from './drain';
import { storeEvent, type PublishInput } from './event_store';
import { ensureIndices } from './indices';
import { Membership } from './membership';
import { createCursor, touchCursors } from './state_store';

export interface DurableSubscription {
  readonly topic: string;
  readonly consumer: string;
  readonly scope: PubSubScope;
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
  /** Only background-tasks nodes run cluster-scope consumers and cleanup. */
  readonly backgroundTasks: boolean;
  readonly subscriptions: readonly DurableSubscription[];
  /** `kibana.uuid`: membership identity and node-scope cursor suffix. Duplicates are not handled. */
  readonly kibanaUuid: string;
}

const START_ATTEMPTS = 5;

/** The durable pub/sub runtime of one Kibana node. */
export class DurableRuntime {
  private readonly keys: ConsumerKey[];
  private readonly stopController = new AbortController();
  private readonly timers = new Set<NodeJS.Timeout>();
  private membership: Membership | undefined;
  private loop: ConsumerLoop | undefined;

  constructor(private readonly options: DurableRuntimeOptions) {
    const { kibanaUuid, backgroundTasks } = options;
    const now = options.clock.monotonic();
    this.keys = options.subscriptions
      .filter((s) => s.scope === 'node' || backgroundTasks)
      .map((s) => ({
        ...(s.scope === 'node'
          ? {
              key: `${durableKey(s.consumer, s.topic)}:${kibanaUuid}`,
              node: kibanaUuid,
              requiresOwnership: false,
              advertised: false,
              commitAfterDrain: false,
            }
          : {
              key: durableKey(s.consumer, s.topic),
              requiresOwnership: true,
              advertised: true,
              commitAfterDrain: true,
            }),
        scope: s.scope,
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
        aheadSince: undefined,
        unsettled: undefined,
        stopped: false,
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
    if (this.nodeKeys().length > 0) {
      this.every(timings.touchInterval, () => this.touch());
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

    // Heartbeats exist only for cluster-scope membership and cleanup ownership.
    if (backgroundTasks) {
      this.membership = new Membership({
        client,
        clock,
        timings,
        kibanaUuid: this.options.kibanaUuid,
        kibanaVersion: this.options.kibanaVersion,
        advertisedKeys: () => this.advertisedKeys(),
      });
      await this.membership.heartbeat();
    }
    // Cluster-scope cursors on every node (UI nodes publish too); node-scope ones for this node.
    for (const s of subscriptions.filter(({ scope }) => scope === 'cluster')) {
      await createCursor(client, { key: durableKey(s.consumer, s.topic), uuid, seqNo: checkpoint });
    }
    const touchedAt = new Date(clock.wall()).toISOString();
    for (const { key, node } of this.nodeKeys()) {
      await createCursor(client, { key, node, uuid, seqNo: checkpoint, touchedAt });
    }
    // Before consuming: an existing cursor's version changes, so a racing cleanup delete fails.
    await touchCursors(
      client,
      this.nodeKeys().map(({ key }) => key),
      touchedAt
    );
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

  private nodeKeys(): ConsumerKey[] {
    return this.keys.filter(({ node }) => node !== undefined);
  }

  /** Refreshes `touched_at` on this node's node-scope cursors, independent of progress. */
  private async touch(): Promise<void> {
    const keys = this.nodeKeys().map(({ key }) => key);
    const now = new Date(this.options.clock.wall()).toISOString();
    await touchCursors(this.options.client, keys, now).catch((error) => {
      this.options.logger.warn(`Pubsub could not touch node positions: ${errorMessage(error)}`);
    });
  }

  /**
   * Cleanup and the cluster-scope keys this background-tasks node offers. A key hung past the
   * grace is withdrawn on its own so rendezvous moves it; cleanup is never withdrawn.
   */
  private advertisedKeys(): string[] {
    const { clock, timings } = this.options;
    const now = clock.monotonic();
    const hungAfter = timings.handlerTimeout + timings.hungGrace;
    const hung = new Set(
      this.keys
        .filter(
          (k) => k.invocationStartedAt !== undefined && now - k.invocationStartedAt > hungAfter
        )
        .map((k) => k.key)
    );
    const offered = this.keys.filter((k) => k.advertised && !hung.has(k.key));
    return [CLEANUP_KEY, ...offered.map((k) => k.key)];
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
          `Pubsub consumer "${key.consumer}" (scope: ${key.scope}) on topic "${key.topic}" is not progressing.`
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
      const cursors = await collectAbandonedCursors({ client, logger, clock, retention });
      if (cursors > 0) logger.debug(`Pubsub cleanup deleted ${cursors} abandoned node cursors.`);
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
        if (checkpoint !== known) this.loop?.requestCycle();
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
