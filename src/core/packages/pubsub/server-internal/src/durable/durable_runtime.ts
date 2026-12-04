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
import { realClock, run, type StateActionMachine, type Step } from '@kbn/core-base-server-internal';
import {
  CLEANUP_KEY,
  durableKey,
  errorMessage,
  SLOW_COMMIT_WARNING,
  SLOW_DELIVER_WARNING,
  type Clock,
  type DurableTimings,
} from './constants';
import { collectAbandonedCursors, runCleanup } from './cleanup';
import { deliver, type DeliveryHandler, type KeySpec } from './deliver';
import { storeEvent, type PublishInput } from './event_store';
import { readCheckpoint } from './indices';
import { loopActions } from './loop_actions';
import { loopMachine } from './loop_machine';
import type { KeyInfo, Keys, LoopEvent } from './loop_model';
import { initialRecord } from './loop_rules';
import {
  initialMembership,
  leave,
  membershipActions,
  membershipMachine,
  owns,
  type NodeDocVersion,
} from './membership';
import { pollDelay, repeat } from './repeat';
import { startupAction, startupMachine, type StartupState } from './startup';
import { touchCursors } from './state_store';
import { WakeSignal } from './wake_signal';

export type { DeliveryHandler } from './deliver';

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
const { sleep } = realClock;

/**
 * The durable pub/sub runtime of one node: the startup machine, then the membership machine, the
 * consumption machine, and plain repeats for cleanup, the node-scope touch and the long-poll.
 */
export class DurableRuntime {
  private readonly specs: ReadonlyMap<string, KeySpec>;
  private readonly infos: ReadonlyMap<string, KeyInfo>;
  /** Aborted at shutdown: no new invocations, waits end, handlers' signals abort. */
  private readonly stopping = new AbortController();
  /** Aborted at the end of the shutdown grace: running invocations are abandoned. */
  private readonly abandon = new AbortController();
  private readonly wake = new WakeSignal();
  /** Keys with an abandoned invocation, and whether it has settled. */
  private readonly hung = new Map<string, boolean>();
  /** Overlap signals seen on this node (see `ReplaySignal`). */
  private replays = 0;
  private membership = initialMembership;
  /** Version of this node's last acknowledged heartbeat. */
  private nodeDoc: NodeDocVersion | undefined;
  private membershipRun: Promise<void> = Promise.resolve();
  private keys: Keys = new Map();
  private loop: Promise<void> = Promise.resolve();

  constructor(private readonly options: DurableRuntimeOptions) {
    const { kibanaUuid, backgroundTasks, subscriptions } = options;
    const specs = subscriptions
      .filter(({ scope }) => scope === 'node' || backgroundTasks)
      .map((s): KeySpec => {
        const node = s.scope === 'node' ? kibanaUuid : undefined;
        const key = durableKey(s.consumer, s.topic);
        return { ...s, key: node ? `${key}:${node}` : key, node };
      });
    this.specs = new Map(specs.map((spec) => [spec.key, spec]));
    this.infos = new Map(
      specs.map(({ key, topic, scope }) => [key, { id: key, topic, cluster: scope === 'cluster' }])
    );
  }

  /** Startup (§3). Resolves `false` if durable could not start; this node then rejects durable publishes. */
  public async start(): Promise<boolean> {
    const { client, serverless, subscriptions, clock, kibanaUuid, logger, timings } = this.options;
    const action = startupAction({
      client,
      serverless,
      clusterKeys: subscriptions
        .filter(({ scope }) => scope === 'cluster')
        .map((s) => durableKey(s.consumer, s.topic)),
      nodeKeys: this.nodeKeys(),
      node: kibanaUuid,
      wall: () => clock.wall(),
      random: () => clock.random(),
      sleep,
      storageGrace: timings.storageGrace,
    });
    const machine = startupMachine(action, START_ATTEMPTS);
    let state: StartupState = machine.initialState;
    await this.drive('startup', machine, (step) => {
      state = step.state;
      const { event } = step;
      if (event.type === 'retrying') {
        logger.warn(
          `Pubsub startup failed (attempt ${event.attempt}), retrying in ${event.delay}ms: ${event.error}`
        );
      }
      if (event.type === 'disabled') {
        logger.error(`Durable pubsub is disabled on this node: ${event.reason}`);
      }
    });
    // Still STARTING: Kibana is stopping, or the machine failed (logged by `drive`).
    if (state.type !== 'ACTIVE') return false;
    this.startBackground();
    return true;
  }

  public async publish(input: PublishInput): Promise<{ acceptedAt: string; duplicate: boolean }> {
    return storeEvent(this.options.client, input);
  }

  /** Stops new invocations, accepts completions during the grace, stores positions, leaves. */
  public async stop(): Promise<void> {
    const { client, kibanaUuid, timings } = this.options;
    this.stopping.abort();
    void sleep(timings.shutdownGrace).then(() => this.abandon.abort());
    await this.loop;
    // The membership machine has ended (no heartbeat is in flight) before the doc is deleted.
    await this.membershipRun;
    await leave(client, kibanaUuid, this.nodeDoc).catch(() => {});
  }

  private startBackground(): void {
    const { client, clock, timings, logger, backgroundTasks, kibanaUuid, kibanaVersion } =
      this.options;
    const signal = this.stopping.signal;
    const warn = (what: string) => (error: unknown) =>
      logger.warn(`Pubsub ${what} failed: ${errorMessage(error)}`);
    if (backgroundTasks) {
      const actions = membershipActions({
        client,
        kibanaUuid,
        kibanaVersion,
        advertised: () => this.advertisedKeys(),
        now: () => clock.monotonic(),
        wall: () => clock.wall(),
        onAck: (version) => (this.nodeDoc = version),
      });
      const machine = membershipMachine(actions, { kibanaUuid, timings });
      this.membershipRun = this.drive('membership', machine, ({ state, event }) => {
        // Each step's state is visible to `owns` at once: a view before its heartbeat is sent.
        this.membership = state;
        if (event.type === 'initial') return;
        if (event.error) warn(event.type === 'view' ? 'membership read' : 'heartbeat')(event.error);
        this.wake.wake();
      });
      const delay = () => timings.cleanupInterval;
      void repeat(() => this.cleanup(), { delay, sleep, signal, onError: warn('cleanup') });
    }
    const nodeKeys = this.nodeKeys();
    if (nodeKeys.length > 0) {
      const touch = () => touchCursors(client, nodeKeys, new Date(clock.wall()).toISOString());
      const delay = () => timings.touchInterval;
      void repeat(touch, { delay, sleep, signal, onError: warn('touching node positions') });
    }
    if (this.specs.size === 0) return;
    this.pollCheckpoint();
    this.startLoop();
  }

  /** The checkpoint long-poll only wakes the loop; every cycle reads a fresh checkpoint. */
  private pollCheckpoint(): void {
    const { client, clock, timings, logger } = this.options;
    let known: number | undefined;
    const poll = async (signal: AbortSignal) => {
      const after = known;
      const timeout = timings.longPollTimeout;
      const advance = after === undefined ? undefined : { after, timeout, signal };
      const checkpoint = await readCheckpoint(client, { poll: advance });
      if (checkpoint !== known) this.wake.wake();
      known = checkpoint;
    };
    // The loop pauses `minCycleInterval` between cycles anyway, so pausing the poll as long
    // delays no wake-up that the loop could have acted on.
    const { minCycleInterval: floor, backpressureBase: base, backpressureCap: cap } = timings;
    void repeat(poll, {
      delay: (failures) => pollDelay(failures, clock.random(), { floor, base, cap }),
      sleep,
      signal: this.stopping.signal,
      onError: (error) => logger.debug(`Pubsub checkpoint poll failed: ${errorMessage(error)}`),
    });
  }

  private startLoop(): void {
    const { client, clock, timings, logger, maxConcurrentHandlers } = this.options;
    const now = () => clock.monotonic();
    const config = { keys: this.infos, timings };
    const stop = this.stopping.signal;
    const handlers = {
      logger,
      specs: this.specs,
      maxConcurrentHandlers,
      handlerTimeout: timings.handlerTimeout,
      deadline: timings.drainBudget,
      now,
      sleep,
      admitted: (id: string) => this.specs.get(id)?.scope === 'node' || this.owns(id),
      stop,
      abandon: this.abandon.signal,
      onHung: (id: string, settled: Promise<void>) => {
        this.hung.set(id, false);
        void settled.then(() => {
          if (this.hung.has(id)) this.hung.set(id, true);
          this.wake.wake();
        });
      },
    };
    const actions = loopActions({
      client,
      config,
      wake: this.wake,
      sleep,
      stop,
      now,
      wall: () => clock.wall(),
      random: () => clock.random(),
      admitted: () => new Set([...this.infos.keys()].filter((id) => this.owns(id))),
      settled: () => new Set([...this.hung].flatMap(([id, settled]) => (settled ? [id] : []))),
      deliver: (work) => deliver(handlers, work),
    });
    const start = now();
    this.keys = new Map([...this.infos.keys()].map((id) => [id, initialRecord(start)]));
    this.loop = this.drive('consumption', loopMachine(actions, config, this.keys), (step) => {
      this.keys = step.state.keys;
      for (const id of this.hung.keys()) {
        if (this.keys.get(id)?.status.type !== 'HUNG') this.hung.delete(id);
      }
      if (!('type' in step.event)) this.report(step.event);
    });
  }

  private report(event: LoopEvent): void {
    const { failure, stopped, failed, stuck, delivered, committed, replays, unsaved } = event;
    const { logger } = this.options;
    const name = (id: string) => {
      const spec = this.specs.get(id);
      return `Pubsub consumer "${spec?.consumer}" (scope: ${spec?.scope}) on topic "${spec?.topic}"`;
    };
    if (failure) {
      const backoff = failure.delay > 0 ? `, backing off ${failure.delay}ms` : '';
      logger.warn(`Pubsub cycle failed${backoff}: ${failure.error}`);
    }
    stopped?.forEach(({ id, reason }) =>
      logger.error(
        `${name(id)} stopped: ${reason}. The pubsub indices were lost or replaced; ` +
          'restore both or delete both and restart Kibana.'
      )
    );
    failed?.forEach(({ id, what, attempt, delay, error }) =>
      logger.warn(
        `${name(id)} failed ${what} (attempt ${attempt}), retrying in ${delay}ms: ${error}`
      )
    );
    stuck?.forEach((id) => logger.warn(`${name(id)} is not progressing.`));
    replays?.forEach(({ id, signal, position }) => {
      this.replays += 1;
      // Another node ran the key too: its events up to `position` may have been handled twice.
      const how =
        signal === 'noop'
          ? `the position ${position} it stored was saved already`
          : `the saved position moved to ${position} while this node ran it`;
      logger.warn(
        `${name(id)} overlapped with another node: ${how}. Events may have been handled twice ` +
          `(overlaps on this node so far: ${this.replays}).`
      );
    });
    if (committed && committed.duration > SLOW_COMMIT_WARNING) {
      logger.warn(
        `Pubsub took ${committed.duration}ms to store positions; a handoff during such a ` +
          'write can handle events twice.'
      );
    }
    unsaved?.forEach(({ id, position }) =>
      logger.error(
        `${name(id)} could not store its position ${position} at shutdown; ` +
          'the events after its saved position will be handled again.'
      )
    );
    if (delivered) {
      const { duration, slowest } = delivered;
      logger.debug(`Pubsub DELIVER took ${duration}ms.`);
      if (duration > SLOW_DELIVER_WARNING && slowest) {
        logger.warn(
          `Pubsub delivery took ${duration}ms, delaying other consumers on this node; ` +
            `slowest: ${name(slowest)}. Handlers should be cheap side effects.`
        );
      }
    }
  }

  private async cleanup(): Promise<void> {
    if (!this.owns(CLEANUP_KEY)) return;
    const { client, logger, clock, retention, timings } = this.options;
    const budget = timings.cleanupBudget;
    const { deleted, stopped } = await runCleanup({ client, logger, clock, retention, budget });
    const cursors = await collectAbandonedCursors({ client, logger, clock, retention });
    if (deleted + cursors > 0) {
      logger.debug(
        `Pubsub cleanup deleted ${deleted} events (${stopped}) and ${cursors} node cursors.`
      );
    }
  }

  /** Runs a machine until it ends or the runtime stops; a failing step is logged, never silent. */
  private async drive<S, R, E>(
    name: string,
    machine: StateActionMachine<S, R, E>,
    onStep: (step: Step<S, E | { type: 'initial' }>) => void
  ): Promise<void> {
    const { clock, logger } = this.options;
    const driverClock = { now: () => clock.monotonic(), sleep };
    // The consumption machine ends itself (DONE) so it can accept completions during the grace.
    const signal = name === 'consumption' ? undefined : this.stopping.signal;
    try {
      for await (const step of run(machine, driverClock, signal)) {
        try {
          onStep(step);
        } catch (error) {
          logger.error(`Pubsub ${name} step failed: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      logger.error(`Pubsub ${name} machine failed: ${errorMessage(error)}`);
    }
  }

  private owns(key: string): boolean {
    const { kibanaUuid, timings, clock } = this.options;
    const now = clock.monotonic();
    return owns(this.membership, key, this.advertisedKeys(), now, { kibanaUuid, timings });
  }

  /** Cleanup and the cluster-scope keys offered; a key hung past the grace is withdrawn. */
  private advertisedKeys(): string[] {
    const { clock, timings, backgroundTasks } = this.options;
    if (!backgroundTasks) return [];
    const now = clock.monotonic();
    const offered = [...this.infos.values()].filter(({ id, cluster }) => {
      const status = this.keys.get(id)?.status;
      return cluster && !(status?.type === 'HUNG' && now - status.since > timings.hungGrace);
    });
    return [CLEANUP_KEY, ...offered.map(({ id }) => id)];
  }

  private nodeKeys(): string[] {
    return [...this.specs.values()].flatMap(({ key, node }) => (node ? [key] : []));
  }
}
