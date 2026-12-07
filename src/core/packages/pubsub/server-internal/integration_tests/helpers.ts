/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createTestEsCluster } from '@kbn/test-es-server';
import { ToolingLog } from '@kbn/tooling-log';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { PubSubEvent, PubSubHistoryLost } from '@kbn/core-pubsub-server';
import { loggerMock, type MockedLogger } from '@kbn/logging-mocks';
import {
  EVENTS_INDEX,
  REFRESH_BUDGET,
  STATE_INDEX,
  systemClock,
  timingsFor,
  type DurableTimings,
  type TimingKnobs,
  type Tuning,
} from '../src/durable/constants';
import { DurableRuntime, type DurableSubscription } from '../src/durable/durable_runtime';

// Starting Elasticsearch takes a while; each test then runs for seconds.
jest.setTimeout(10 * 60_000);

export const TOPIC = 'orders';

/**
 * Scaled-down knobs. ES refreshes every 1s, so the heartbeat interval stays above it (as 10s is
 * in production); otherwise views cannot converge within one interval. Liveness and the join
 * wait follow from these as they do in production.
 */
export const FAST_KNOBS: TimingKnobs = { heartbeatInterval: 1_500, handlerTimeout: 1_000 };

/** Waits that have no bearing on the relations between timings, shortened. */
export const FAST_TUNING: Tuning = {
  staleDocAge: 60_000,
  longPollTimeout: 2_000,
  minCycleInterval: 100,
  hungGrace: 500,
  lazyPersistInterval: 2_000,
  retryBase: 100,
  retryCap: 400,
  backpressureBase: 100,
  backpressureCap: 1_000,
  failoverGrace: 1_000,
  touchInterval: 600_000,
  noProgressWarning: 60_000,
  cleanupInterval: 300,
  cleanupBudget: 2_000,
  shutdownGrace: 300,
  storageGrace: 2_000,
};

export const FAST_TIMINGS: DurableTimings = timingsFor(FAST_KNOBS, FAST_TUNING);

export interface TestEs {
  readonly client: ElasticsearchClient;
  stop(): Promise<void>;
}

/** Elasticsearch alone, without Kibana: the runtime only needs a client. */
export const startEs = async (): Promise<TestEs> => {
  const es = createTestEsCluster({
    license: 'basic',
    log: new ToolingLog({ level: 'warning', writeTo: process.stdout }),
  });
  await es.start();
  return { client: es.getClient(), stop: () => es.cleanup() };
};

/** The concrete indices (generations) behind a pubsub alias. */
export const concreteIndices = async (
  client: ElasticsearchClient,
  alias: string
): Promise<string[]> =>
  Object.keys(
    await client.indices.get({
      index: `${alias}-*`,
      expand_wildcards: 'all',
      allow_no_indices: true,
    })
  );

export const deleteIndices = async (client: ElasticsearchClient): Promise<void> => {
  const indices = [
    ...(await concreteIndices(client, EVENTS_INDEX)),
    ...(await concreteIndices(client, STATE_INDEX)),
  ];
  if (indices.length > 0) await client.indices.delete({ index: indices });
};

/** Per-node fault injection: `killed` fails every call; `fail(api)` fails selected calls. */
export interface Faults {
  killed: boolean;
  fail?: (api: string) => boolean;
}

const tooManyRequests = (api: string) =>
  Object.assign(new Error(`injected failure of ${api}`), { meta: { statusCode: 429 } });

/** Wraps a client to count calls per API (`index`, `fleet.msearch`, ...) and inject faults. */
export const instrument = (
  client: ElasticsearchClient,
  calls: Map<string, number>,
  faults: Faults
): ElasticsearchClient => {
  const wrap = <T extends object>(target: T, prefix: string): T =>
    new Proxy(target, {
      get(obj, prop) {
        const value: unknown = Reflect.get(obj, prop);
        const name = `${prefix}${String(prop)}`;
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            calls.set(name, (calls.get(name) ?? 0) + 1);
            const searches = (args[0] as { searches?: unknown[] } | undefined)?.searches;
            if (name === 'fleet.msearch' && searches) {
              const key = 'fleet.msearch:sub-searches';
              calls.set(key, (calls.get(key) ?? 0) + searches.length / 2);
            }
            if (faults.killed || faults.fail?.(name)) {
              return Promise.reject(tooManyRequests(name));
            }
            return (value as (...a: unknown[]) => unknown).apply(obj, args);
          };
        }
        if (prop === 'fleet' || prop === 'indices') {
          return wrap(value as object, `${String(prop)}.`);
        }
        return value;
      },
    });
  return wrap(client, '');
};

export interface Delivery {
  readonly node: string;
  readonly consumer: string;
  readonly id: string;
  readonly attempt: number;
}

export interface TestNode {
  readonly name: string;
  readonly runtime: DurableRuntime;
  readonly calls: Map<string, number>;
  readonly faults: Faults;
  readonly logger: MockedLogger;
}

export interface NodeOptions {
  readonly name: string;
  readonly client: ElasticsearchClient;
  readonly subscriptions: readonly DurableSubscription[];
  readonly backgroundTasks?: boolean;
  readonly retention?: number;
  /** Tuning on top of `FAST_TUNING`. */
  readonly tuning?: Partial<Tuning>;
  /** Instead of the fast timings (and `tuning`). */
  readonly timings?: DurableTimings;
  readonly maxConcurrentHandlers?: number;
  /** Defaults to `name`; reuse it to simulate a restart in place. */
  readonly kibanaUuid?: string;
}

export const createNode = ({
  name,
  client,
  subscriptions,
  backgroundTasks = true,
  retention = 7 * 24 * 3600_000,
  tuning,
  timings = tuning ? timingsFor(FAST_KNOBS, { ...FAST_TUNING, ...tuning }) : FAST_TIMINGS,
  maxConcurrentHandlers = 5,
  kibanaUuid = name,
}: NodeOptions): TestNode => {
  const calls = new Map<string, number>();
  const faults: Faults = { killed: false };
  const logger = loggerMock.create();
  const runtime = new DurableRuntime({
    client: instrument(client, calls, faults),
    logger,
    clock: systemClock,
    timings,
    retention,
    maxConcurrentHandlers,
    kibanaVersion: '9.7.0',
    serverless: false,
    backgroundTasks,
    subscriptions,
    kibanaUuid,
  });
  return { name, runtime, calls, faults, logger };
};

/** Warnings and errors a node logged, for failure diagnostics. */
export const problems = (node: TestNode): string[] =>
  [...node.logger.warn.mock.calls, ...node.logger.error.mock.calls].map(
    (c) => `${node.name}: ${String(c[0])}`
  );

export type Handler = (
  event: PubSubEvent<unknown>,
  context: { signal: AbortSignal; attempt: number }
) => unknown;

/** A durable (or broadcast) subscription recording its deliveries into `log`. */
export const recordingSubscription = (
  node: string,
  consumer: string,
  log: Delivery[],
  options: {
    scope?: 'cluster' | 'node';
    topic?: string;
    before?: Handler;
    lost?: PubSubHistoryLost[];
  } = {}
): DurableSubscription => ({
  topic: options.topic ?? TOPIC,
  consumer,
  scope: options.scope ?? 'cluster',
  handler: async (event, context) => {
    await options.before?.(event, context);
    log.push({ node, consumer, id: event.id, attempt: context.attempt });
  },
  onHistoryLost: options.lost
    ? async (lost) => {
        options.lost?.push(lost);
      }
    : undefined,
});

export const publish = (
  node: TestNode,
  id: string,
  data: unknown = { id },
  { topic = TOPIC, acceptedAt = new Date().toISOString() } = {}
) =>
  node.runtime.publish({
    topic,
    publisher: 'test',
    id,
    serializedData: JSON.stringify(data),
    acceptedAt,
  });

export const waitFor = async (
  condition: () => boolean | Promise<boolean>,
  { timeout = 30_000, message = 'condition' } = {}
): Promise<void> => {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until nodes that have just started have joined (the join wait) and every node has seen
 * them (a view interval and a refresh): ownership is then what rendezvous says.
 */
export const converge = (timings: DurableTimings = FAST_TIMINGS): Promise<void> =>
  sleep(timings.joinWait + timings.heartbeatInterval + REFRESH_BUDGET);

/** Ids handled by `consumer`, in delivery order. */
export const idsOf = (log: readonly Delivery[], consumer: string, node?: string): string[] =>
  log.filter((d) => d.consumer === consumer && (!node || d.node === node)).map((d) => d.id);

export const range = (n: number, prefix = 'e'): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`);
