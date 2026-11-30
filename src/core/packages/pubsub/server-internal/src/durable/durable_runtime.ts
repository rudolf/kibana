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
  realClock,
  run,
  type Clock as DriverClock,
  type StateActionMachine,
  type Step,
} from '@kbn/core-base-server-internal';
import {
  CLEANUP_KEY,
  durableKey,
  errorMessage,
  type Clock,
  type DurableTimings,
} from './constants';
import { collectAbandonedCursors, runCleanup } from './cleanup';
import { cycleActions, storePositions } from './cycle_actions';
import { cycleMachine, duePositions, type CycleState, type KeySnapshot } from './cycle_machine';
import { storeEvent, type PublishInput } from './event_store';
import { keyActions, type DeliveryHandler, type KeySpec } from './key_actions';
import { initialKeyState, keyMachine, type KeyInput, type KeyState } from './key_machine';
import {
  initialMembership,
  leave,
  membershipMachine,
  membershipRound,
  owns,
  type MembershipState,
} from './membership';
import { periodicMachine, pollMachine } from './periodic_machines';
import { pollCheckpoint, startupActions, touchNodeCursors } from './runtime_actions';
import { Mailbox } from './mailbox';
import { Slots } from './slots';
import { WakeSignal } from './wake_signal';
import { startupMachine } from './startup_machine';

export type { DeliveryHandler } from './key_actions';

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

interface RunningKey {
  readonly spec: KeySpec;
  readonly mailbox: Mailbox<KeyInput>;
  latest: KeyState;
}

/**
 * The durable pub/sub runtime of one Kibana node: startup, then membership, cleanup, node-scope
 * touch, checkpoint long-poll, the consumption cycle and one machine per key, each a
 * state-action machine on Core's driver. This class only wires them and keeps their latest states.
 */
export class DurableRuntime {
  private readonly keys: RunningKey[];
  private readonly keysById: ReadonlyMap<string, RunningKey>;
  private readonly startedAt: number;
  private readonly stopController = new AbortController();
  private readonly wake = new WakeSignal();
  private readonly slots: Slots;
  private readonly driverClock: DriverClock;
  private readonly keyRuns: Array<Promise<void>> = [];
  private membership: MembershipState = initialMembership;
  private cycle: CycleState | undefined;

  constructor(private readonly options: DurableRuntimeOptions) {
    const { kibanaUuid, backgroundTasks, clock } = options;
    this.driverClock = { now: () => clock.monotonic(), sleep: realClock.sleep };
    this.slots = new Slots(options.maxConcurrentHandlers);
    const start = clock.monotonic();
    this.startedAt = start;
    this.keys = options.subscriptions
      .filter((s) => s.scope === 'node' || backgroundTasks)
      .map((s) => {
        const node = s.scope === 'node';
        const spec: KeySpec = {
          key: node
            ? `${durableKey(s.consumer, s.topic)}:${kibanaUuid}`
            : durableKey(s.consumer, s.topic),
          node: node ? kibanaUuid : undefined,
          requiresOwnership: !node,
          advertised: !node,
          commitAfterDrain: !node,
          ...s,
        };
        return { spec, mailbox: new Mailbox<KeyInput>(), latest: initialKeyState(start) };
      });
    this.keysById = new Map(this.keys.map((key) => [key.spec.key, key]));
  }

  /** Startup (§3). Resolves `false` if durable could not start; this node then rejects durable publishes. */
  public async start(): Promise<boolean> {
    const { client, serverless, subscriptions, clock, kibanaUuid, logger } = this.options;
    const nodeKeys = this.nodeKeys();
    const actions = startupActions({
      client,
      serverless,
      clusterKeys: subscriptions
        .filter(({ scope }) => scope === 'cluster')
        .map((s) => durableKey(s.consumer, s.topic)),
      nodeKeys,
      wall: () => clock.wall(),
    });
    let outcome: string | undefined;
    await this.drive(
      startupMachine(actions, { seed: kibanaUuid, maxAttempts: START_ATTEMPTS }),
      ({ state }) => {
        if (state.control === 'ACTIVE') outcome = 'active';
        if (state.control === 'DISABLED') outcome = state.reason;
      }
    );
    if (outcome !== 'active') {
      if (outcome !== undefined)
        logger.error(`Durable pubsub is disabled on this node: ${outcome}`);
      return false;
    }
    this.startBackground();
    return true;
  }

  public async publish(input: PublishInput): Promise<{ acceptedAt: string; duplicate: boolean }> {
    return storeEvent(this.options.client, input);
  }

  /** Stops starting handlers, waits up to the grace for running ones, stores positions, leaves. */
  public async stop(): Promise<void> {
    const { client, clock, timings, kibanaUuid, logger } = this.options;
    this.stopController.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(this.keyRuns),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timings.shutdownGrace);
      }),
    ]);
    clearTimeout(timer);
    if (this.cycle) {
      const due = duePositions(
        this.snapshot(),
        this.cycle.ledger,
        clock.monotonic(),
        this.cycleConfig(),
        true
      );
      await storePositions(client, due, new Date(clock.wall()).toISOString()).catch((error) =>
        logger.warn(`Pubsub could not store positions: ${errorMessage(error)}`)
      );
    }
    await leave(client, kibanaUuid, this.membership.written).catch(() => {});
  }

  private startBackground(): void {
    const { client, clock, timings, kibanaUuid, kibanaVersion, logger, backgroundTasks } =
      this.options;
    if (backgroundTasks) {
      const round = membershipRound(
        client,
        kibanaUuid,
        kibanaVersion,
        () => this.advertisedKeys(),
        () => clock.wall()
      );
      void this.drive(membershipMachine(round, { kibanaUuid, timings }), ({ state, event }) => {
        this.membership = state;
        if (event.type !== 'round') return;
        if (event.heartbeatError) logger.warn(`Pubsub heartbeat failed: ${event.heartbeatError}`);
        if (event.viewError) logger.warn(`Pubsub membership read failed: ${event.viewError}`);
        this.wake.wake();
      });
      void this.drive(
        periodicMachine(() => this.cleanup(), timings.cleanupInterval),
        ({ event }) => {
          if (event.type === 'ran' && !event.result.ok) {
            logger.warn(`Pubsub cleanup failed: ${event.result.error.message}`);
          }
        }
      );
    }
    const nodeKeys = this.nodeKeys();
    if (nodeKeys.length > 0) {
      const touch = touchNodeCursors(client, nodeKeys, () => clock.wall());
      void this.drive(periodicMachine(touch, timings.touchInterval), ({ event }) => {
        if (event.type === 'ran' && !event.result.ok) {
          logger.warn(`Pubsub could not touch node positions: ${event.result.error.message}`);
        }
      });
    }
    if (this.keys.length === 0) return;
    this.keys.forEach((key) => this.keyRuns.push(this.runKey(key)));
    const poll = pollCheckpoint(client, timings.longPollTimeout);
    void this.drive(pollMachine(poll, kibanaUuid, timings), ({ event }) => {
      if (event.type === 'polled' && event.advanced) this.wake.wake();
    });
    const actions = cycleActions({
      client,
      config: this.cycleConfig(),
      wake: this.wake,
      signal: this.stopController.signal,
      now: () => clock.monotonic(),
      wall: () => clock.wall(),
      snapshot: () => this.snapshot(),
      mailbox: (id) => this.keyById(id).mailbox,
    });
    void this.drive(cycleMachine(actions, this.cycleConfig()), ({ state, event }) => {
      this.cycle = state;
      if (event.type !== 'cycle') return;
      if (event.failure) {
        logger.warn(
          `Pubsub cycle failed, backing off ${event.failure.delay}ms: ${event.failure.error}`
        );
      }
      event.stuck.forEach((id) => {
        const { consumer, scope, topic } = this.keyById(id).spec;
        logger.warn(
          `Pubsub consumer "${consumer}" (scope: ${scope}) on topic "${topic}" is not progressing.`
        );
      });
    });
  }

  private runKey(key: RunningKey): Promise<void> {
    const { client, logger, timings, kibanaUuid } = this.options;
    const { spec } = key;
    const actions = keyActions(spec, {
      client,
      logger,
      slots: this.slots,
      mailbox: key.mailbox,
      handlerTimeout: timings.handlerTimeout,
      canRun: () => this.canRun(key),
    });
    const machine = keyMachine(
      actions,
      { seed: `${kibanaUuid}\n${spec.key}`, timings },
      key.latest
    );
    const name = `Pubsub consumer "${spec.consumer}" (scope: ${spec.scope}) on topic "${spec.topic}"`;
    return this.drive(machine, ({ state, event }) => {
      key.latest = state;
      key.mailbox.settle();
      if (event.type === 'changed' && event.wake) this.wake.wake();
      if (event.type === 'failed') {
        logger.warn(
          `${name} failed ${event.what} (attempt ${event.attempt}), retrying in ${event.delay}ms: ${event.error}`
        );
      }
      if (event.type === 'stopped') {
        logger.error(
          `${name} stopped: ${event.reason}. ` +
            'The pubsub indices were lost or replaced; restore both or delete both and restart Kibana.'
        );
      }
    });
  }

  private async cleanup(): Promise<{ deleted: number; cursors: number } | undefined> {
    if (!this.owns(CLEANUP_KEY)) return undefined;
    const { client, logger, clock, retention, timings } = this.options;
    const deleted = await runCleanup({
      client,
      logger,
      clock,
      retention,
      budget: timings.cleanupBudget,
    });
    const cursors = await collectAbandonedCursors({ client, logger, clock, retention });
    if (deleted + cursors > 0)
      logger.debug(`Pubsub cleanup deleted ${deleted} events and ${cursors} node cursors.`);
    return { deleted, cursors };
  }

  /** Runs a machine until it ends or the runtime stops, reporting each step. */
  private async drive<S, R, E>(
    machine: StateActionMachine<S, R, E>,
    onStep: (step: Step<S, E | { type: 'initial' }>) => void
  ): Promise<void> {
    for await (const step of run(machine, this.driverClock, this.stopController.signal)) {
      onStep(step);
    }
  }

  private owns(key: string): boolean {
    const { kibanaUuid, timings, clock } = this.options;
    return owns(this.membership, key, this.advertisedKeys(), clock.monotonic(), {
      kibanaUuid,
      timings,
    });
  }

  private canRun({ spec, latest }: RunningKey): boolean {
    return latest.control.type !== 'STOPPED' && (!spec.requiresOwnership || this.owns(spec.key));
  }

  /** Cleanup and the cluster-scope keys this node offers; a key hung past the grace is withdrawn. */
  private advertisedKeys(): string[] {
    const { clock, timings, backgroundTasks } = this.options;
    if (!backgroundTasks) return [];
    const now = clock.monotonic();
    const offered = this.keys.filter(({ spec, latest: { control } }) => {
      const hung = control.type === 'HUNG' && now - control.since > timings.hungGrace;
      return spec.advertised && !hung;
    });
    return [CLEANUP_KEY, ...offered.map(({ spec }) => spec.key)];
  }

  private snapshot(): KeySnapshot[] {
    return this.keys.map((key) => {
      const { spec, mailbox, latest } = key;
      const idle = latest.control.type === 'IDLE' || latest.control.type === 'AHEAD';
      return {
        id: spec.key,
        topic: spec.topic,
        node: spec.node,
        commitAfterDrain: spec.commitAfterDrain,
        runnable: this.canRun(key),
        ready: idle && !mailbox.full,
        state: latest,
      };
    });
  }

  private cycleConfig() {
    const { kibanaUuid, timings } = this.options;
    return { seed: kibanaUuid, timings, startedAt: this.startedAt };
  }

  private keyById(id: string): RunningKey {
    return this.keysById.get(id) as RunningKey;
  }

  private nodeKeys(): KeySpec[] {
    return this.keys.filter(({ spec }) => spec.node !== undefined).map(({ spec }) => spec);
  }
}
