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
import { realClock, run, type StateActionMachine } from '@kbn/core-base-server-internal';
import {
  CLEANUP_KEY,
  durableKey,
  errorMessage,
  type Clock,
  type DurableTimings,
} from './constants';
import { runCleanup } from './cleanup';
import {
  deliver,
  deliverLimits,
  type DeliveryHandler,
  type KeySpec,
} from './consumption/actions/deliver';
import { initialRecord } from './consumption/consumer';
import { consumptionIO } from './consumption/io';
import { consumptionMachine } from './consumption/machine';
import type { ConsumerInfo, Consumers } from './consumption/state';
import { storeEvent, type PublishInput } from './event_store';
import { readCheckpoint } from './indices';
import { settlements } from './invoke';
import { createEventLogger, type DurableEvent } from './log_events';
import { initialMembership, membershipMachine, owns } from './membership';
import { leave, membershipIO, type NodeDocVersion } from './membership_io';
import { pollDelay, repeat } from './repeat';
import { startupMachine, type StartPosition, type StartupState } from './startup';
import { startupIO } from './startup_io';
import { WakeSignal } from './wake_signal';

export type { DeliveryHandler } from './consumption/actions/deliver';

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
 * The durable pub/sub runtime of one node: wires the startup, membership, and consumption
 * state-action machines (sharing one generic event→log handler) plus plain repeats for cleanup
 * and the checkpoint long-poll.
 *
 * After startup, a node that runs no cluster-scope key and no cleanup (a UI node) writes
 * nothing but the events it publishes: node-scope positions are in memory.
 */
export class DurableRuntime {
  private readonly specs: ReadonlyMap<string, KeySpec>;
  private readonly infos: ReadonlyMap<string, ConsumerInfo>;
  private readonly logEvents: (events: readonly DurableEvent[]) => void;
  /** Aborted at shutdown: no new invocations, waits end, handlers' signals abort. */
  private readonly stopping = new AbortController();
  /** Aborted at the end of the shutdown grace: running invocations are abandoned. */
  private readonly abandon = new AbortController();
  private readonly wake = new WakeSignal();
  private readonly settlements = settlements(() => this.wake.wake());
  private membership = initialMembership;
  /** Version of this node's last acknowledged heartbeat. */
  private nodeDoc: NodeDocVersion | undefined;
  private membershipRun: Promise<void> = Promise.resolve();
  private consumers: Consumers = new Map();
  private loop: Promise<void> = Promise.resolve();

  constructor(private readonly options: DurableRuntimeOptions) {
    const { backgroundTasks, subscriptions, logger } = options;
    const specs = subscriptions
      .filter(({ scope }) => scope === 'node' || backgroundTasks)
      .map((s): KeySpec => ({ ...s, key: durableKey(s.consumer, s.topic) }));
    this.specs = new Map(specs.map((spec) => [spec.key, spec]));
    this.infos = new Map(
      specs.map(({ key, topic, scope }) => [key, { id: key, topic, cluster: scope === 'cluster' }])
    );
    this.logEvents = createEventLogger(logger, this.specs);
  }

  /** Startup (§3). Resolves `false` if durable could not start; this node then rejects durable publishes. */
  public async start(): Promise<boolean> {
    const { client, serverless, subscriptions, clock, timings } = this.options;
    const io = startupIO({
      client,
      serverless,
      clusterKeys: subscriptions
        .filter(({ scope }) => scope === 'cluster')
        .map((s) => durableKey(s.consumer, s.topic)),
      random: () => clock.random(),
      sleep,
      storageGrace: timings.storageGrace,
    });
    const machine = startupMachine(io, START_ATTEMPTS);
    let state: StartupState = machine.initialState;
    await this.drive('startup', machine, this.stopping.signal, (next) => {
      state = next;
    });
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
    if (backgroundTasks) {
      const io = membershipIO({
        client,
        kibanaUuid,
        kibanaVersion,
        advertised: () => this.advertisedKeys(),
        wall: () => clock.wall(),
        onAck: (version) => (this.nodeDoc = version),
      });
      const machine = membershipMachine(io, { kibanaUuid, timings });
      this.membershipRun = this.drive('membership', machine, signal, (state) => {
        // Each step's state is visible to `owns` at once: a view before its heartbeat is sent.
        this.membership = state;
        this.wake.wake();
      });
      void repeat(() => this.cleanup(), {
        delay: () => timings.cleanupInterval,
        sleep,
        signal,
        onError: (error) => logger.warn(`Pubsub cleanup failed: ${errorMessage(error)}`),
      });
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
      admitted: (id: string) => this.admitted(id),
      stop,
      abandon: this.abandon.signal,
      onHung: this.settlements.track,
    };
    const io = consumptionIO({
      client,
      config,
      wake: this.wake,
      sleep,
      stop,
      now,
      random: () => clock.random(),
      admitted: () => this.admittedIds(),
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
    // The consumption machine ends itself (DONE) so it can accept completions during the grace.
    this.loop = this.drive(
      'consumption',
      consumptionMachine(io, config, this.consumers),
      undefined,
      (state) => {
        this.consumers = state.consumers;
      }
    );
  }

  private async cleanup(): Promise<void> {
    if (!this.admitted(CLEANUP_KEY)) return;
    const { client, logger, clock, retention, timings } = this.options;
    const budget = timings.cleanupBudget;
    const { deleted, stopped } = await runCleanup({ client, logger, clock, retention, budget });
    if (deleted > 0) logger.debug(`Pubsub cleanup deleted ${deleted} events (${stopped}).`);
  }

  /** Runs a machine until it ends or `signal` aborts, logging each step's typed events. */
  private async drive<S, R, E extends DurableEvent>(
    name: string,
    machine: StateActionMachine<S, R, readonly E[]>,
    signal: AbortSignal | undefined,
    onState: (state: S) => void
  ): Promise<void> {
    const { clock, logger } = this.options;
    const driverClock = { now: () => clock.monotonic(), sleep };
    try {
      for await (const { state, event } of run(machine, driverClock, signal)) {
        // The initial step only reports the initial state.
        if (!Array.isArray(event)) continue;
        try {
          onState(state);
          this.logEvents(event);
        } catch (error) {
          logger.error(`Pubsub ${name} step failed: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      logger.error(`Pubsub ${name} machine failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Whether this node may start new work for `key` now (`Handoff.tla`: Admitted): a node-scope
   * key always; a cluster-scope key, and cleanup, while this node owns it (§4).
   */
  private admitted(key: string): boolean {
    if (this.infos.get(key)?.cluster === false) return true;
    const { kibanaUuid, timings, clock } = this.options;
    const now = clock.monotonic();
    return owns(this.membership, key, this.advertisedKeys(), now, { kibanaUuid, timings });
  }

  /** The consumer keys this node may start new work for now. */
  private admittedIds(): ReadonlySet<string> {
    return new Set([...this.infos.keys()].filter((id) => this.admitted(id)));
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
