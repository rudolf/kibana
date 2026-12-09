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
import { runCleanup } from './cleanup';
import {
  consumptionActions,
  consumptionMachine,
  deliver,
  deliverLimits,
  initialRecord,
  type ConsumerInfo,
  type Consumers,
  type ConsumptionEvent,
  type DeliveryHandler,
  type KeySpec,
} from './consumption';
import { storeEvent, type PublishInput } from './event_store';
import { readCheckpoint } from './indices';
import { settlements } from './invoke';
import {
  initialMembership,
  leave,
  membershipActions,
  membershipMachine,
  owns,
  type NodeDocVersion,
} from './membership';
import { pollDelay, repeat } from './repeat';
import { startupActions, startupMachine, type StartPosition, type StartupState } from './startup';
import { WakeSignal } from './wake_signal';

export type { DeliveryHandler } from './consumption';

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
  /** `kibana.uuid`: membership identity. Duplicates are not handled. */
  readonly kibanaUuid: string;
}

const START_ATTEMPTS = 5;
const { sleep } = realClock;

/**
 * The durable pub/sub runtime of one node: the startup machine, then the membership machine, the
 * consumption machine, and plain repeats for cleanup and the long-poll.
 *
 * After startup, a node that runs no cluster-scope key and no cleanup (a UI node) writes
 * nothing but the events it publishes: node-scope positions are in memory.
 */
export class DurableRuntime {
  private readonly specs: ReadonlyMap<string, KeySpec>;
  private readonly infos: ReadonlyMap<string, ConsumerInfo>;
  /** Aborted at shutdown: no new invocations, waits end, handlers' signals abort. */
  private readonly stopping = new AbortController();
  /** Aborted at the end of the shutdown grace: running invocations are abandoned. */
  private readonly abandon = new AbortController();
  private readonly wake = new WakeSignal();
  private readonly settlements = settlements(() => this.wake.wake());
  /** Overlap signals seen on this node (see `ReplaySignal`). */
  private replays = 0;
  private membership = initialMembership;
  /** Version of this node's last acknowledged heartbeat. */
  private nodeDoc: NodeDocVersion | undefined;
  private membershipRun: Promise<void> = Promise.resolve();
  private consumers: Consumers = new Map();
  private loop: Promise<void> = Promise.resolve();

  constructor(private readonly options: DurableRuntimeOptions) {
    const { backgroundTasks, subscriptions } = options;
    const specs = subscriptions
      .filter(({ scope }) => scope === 'node' || backgroundTasks)
      .map((s): KeySpec => ({ ...s, key: durableKey(s.consumer, s.topic) }));
    this.specs = new Map(specs.map((spec) => [spec.key, spec]));
    this.infos = new Map(
      specs.map(({ key, topic, scope }) => [key, { id: key, topic, cluster: scope === 'cluster' }])
    );
  }

  /** Startup (§3). Resolves `false` if durable could not start; this node then rejects durable publishes. */
  public async start(): Promise<boolean> {
    const { client, serverless, subscriptions, clock, logger, timings } = this.options;
    const actions = startupActions({
      client,
      serverless,
      clusterKeys: subscriptions
        .filter(({ scope }) => scope === 'cluster')
        .map((s) => durableKey(s.consumer, s.topic)),
      random: () => clock.random(),
      sleep,
      storageGrace: timings.storageGrace,
    });
    const machine = startupMachine(actions, START_ATTEMPTS);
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
        logger.error(
          `Pubsub startup failed: ${event.reason}. Durable pub/sub is disabled on this node.`
        );
      }
    });
    // Not ACTIVE: Kibana is stopping, or startup disabled/failed (logged by `drive`).
    if (state.controlState !== 'ACTIVE') return false;
    this.startBackground(state.start);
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

  private startBackground(start: StartPosition): void {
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
        if (event.type === 'viewFailed') warn('membership read')(event.error);
        if (event.type === 'heartbeatFailed') warn('heartbeat')(event.error);
        this.wake.wake();
      });
      const delay = () => timings.cleanupInterval;
      void repeat(() => this.cleanup(), { delay, sleep, signal, onError: warn('cleanup') });
    }
    if (this.specs.size === 0) return;
    this.pollCheckpoint();
    this.startLoop(start);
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

  private startLoop({ indexUuid, checkpoint }: StartPosition): void {
    const { client, clock, timings, logger, maxConcurrentHandlers } = this.options;
    const now = () => clock.monotonic();
    const config = { keys: this.infos, timings };
    const stop = this.stopping.signal;
    const handlers = {
      logger,
      specs: this.specs,
      maxConcurrentHandlers,
      ...deliverLimits(timings),
      now,
      sleep,
      admitted: (id: string) => this.specs.get(id)?.scope === 'node' || this.owns(id),
      stop,
      abandon: this.abandon.signal,
      onHung: this.settlements.track,
    };
    const actions = consumptionActions({
      client,
      config,
      wake: this.wake,
      sleep,
      stop,
      now,
      random: () => clock.random(),
      admitted: () => new Set([...this.infos.keys()].filter((id) => this.owns(id))),
      settled: () => this.settlements.settled(this.infos.keys()),
      deliver: (work) => deliver(handlers, work),
    });
    const at = now();
    this.consumers = new Map(
      [...this.infos.values()].map(({ id, cluster }) => [
        id,
        // Node scope begins where the log stood at startup; cluster scope at its cursor.
        initialRecord(at, cluster ? undefined : { indexUuid, position: checkpoint }),
      ])
    );
    this.loop = this.drive(
      'consumption',
      consumptionMachine(actions, config, this.consumers),
      (step) => {
        this.consumers = step.state.consumers;
        if (Array.isArray(step.event)) this.report(step.event);
      }
    );
  }

  private report(events: readonly ConsumptionEvent[]): void {
    const { logger } = this.options;
    const name = (id: string) => {
      const spec = this.specs.get(id);
      return `Pubsub consumer "${spec?.consumer}" (scope: ${spec?.scope}) on topic "${spec?.topic}"`;
    };
    for (const event of events) {
      switch (event.type) {
        case 'cycleFailed': {
          const backoff = event.delay > 0 ? `, backing off ${event.delay}ms` : '';
          logger.warn(`Pubsub cycle failed${backoff}: ${event.error}`);
          break;
        }
        case 'consumerStopped':
          logger.error(
            `${name(event.id)} stopped: ${
              event.reason
            }. The pubsub indices were lost or replaced; ` +
              'restore both or delete both and restart Kibana.'
          );
          break;
        case 'consumerFailed': {
          const { id, what, attempt, delay, error } = event.failure;
          logger.warn(
            `${name(id)} failed ${what} (attempt ${attempt}), retrying in ${delay}ms: ${error}`
          );
          break;
        }
        case 'consumerStuck':
          logger.warn(`${name(event.id)} is not progressing.`);
          break;
        case 'replayDetected': {
          const { id, signal, position } = event.replay;
          this.replays += 1;
          const how =
            signal === 'noop'
              ? `the position ${position} it stored was saved already`
              : `the saved position moved to ${position} while this node ran it`;
          logger.warn(
            `${name(
              id
            )} overlapped with another node: ${how}. Events may have been handled twice ` +
              `(overlaps on this node so far: ${this.replays}).`
          );
          break;
        }
        case 'committed':
          if (event.duration > SLOW_COMMIT_WARNING) {
            logger.warn(
              `Pubsub took ${event.duration}ms to store positions; a handoff during such a ` +
                'write can handle events twice.'
            );
          }
          break;
        case 'unsavedAtShutdown':
          logger.error(
            `${name(event.candidate.id)} could not store its position ${
              event.candidate.position
            } at shutdown; ` + 'the events after its saved position will be handled again.'
          );
          break;
        case 'delivered':
          logger.debug(`Pubsub DELIVER took ${event.duration}ms.`);
          if (event.duration > SLOW_DELIVER_WARNING && event.slowest) {
            logger.warn(
              `Pubsub delivery took ${event.duration}ms, delaying other consumers on this node; ` +
                `slowest: ${name(event.slowest)}. Handlers should be cheap side effects.`
            );
          }
          break;
      }
    }
  }

  private async cleanup(): Promise<void> {
    if (!this.owns(CLEANUP_KEY)) return;
    const { client, logger, clock, retention, timings } = this.options;
    const budget = timings.cleanupBudget;
    const { deleted, stopped } = await runCleanup({ client, logger, clock, retention, budget });
    if (deleted > 0) logger.debug(`Pubsub cleanup deleted ${deleted} events (${stopped}).`);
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
      const status = this.consumers.get(id)?.status;
      return cluster && !(status?.type === 'HUNG' && now - status.since > timings.hungGrace);
    });
    return [CLEANUP_KEY, ...offered.map(({ id }) => id)];
  }
}
