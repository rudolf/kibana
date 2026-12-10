/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { DEFAULT_KNOBS, REFRESH_BUDGET, timingsFor } from '../src/durable/constants';
import {
  converge,
  createNode,
  deleteIndices,
  FAST_TIMINGS,
  idsOf,
  problems,
  publish,
  range,
  recordingSubscription,
  sleep,
  startEs,
  waitFor,
  type Delivery,
  type NodeOptions,
  type TestEs,
  type TestNode,
} from './helpers';

const consumers = (n: number) => Array.from({ length: n }, (_, i) => `test.c${i}`);

/** The `p`-th percentile (0–1) of `values`. */
const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

describe('durable pubsub handoff', () => {
  let es: TestEs;
  let client: ElasticsearchClient;
  let nodes: TestNode[] = [];

  beforeAll(async () => {
    es = await startEs();
    client = es.client;
  });

  afterAll(async () => es?.stop());

  beforeEach(async () => {
    await deleteIndices(client);
  });

  afterEach(async () => {
    await Promise.all(nodes.map((n) => n.runtime.stop()));
    nodes = [];
  });

  const node = (options: Omit<NodeOptions, 'client'>): TestNode => {
    const created = createNode({ ...options, client });
    nodes.push(created);
    return created;
  };

  it('hands every key over across a rolling restart without handling an event twice', async () => {
    const names = consumers(12);
    const log: Delivery[] = [];
    const make = (name: string) =>
      node({ name, subscriptions: names.map((c) => recordingSubscription(name, c, log)) });
    const publisher = node({ name: 'p', subscriptions: [], backgroundTasks: false });
    const fleet = ['a', 'b', 'c'].map((name) => make(`${name}1`));
    for (const n of [publisher, ...fleet]) expect(await n.runtime.start()).toBe(true);

    const { heartbeatInterval } = FAST_TIMINGS;
    /** A node has joined and every other node has seen it. */
    const joined = converge;
    /** Every other node has seen a node leave. */
    const left = () => sleep(2 * heartbeatInterval + REFRESH_BUDGET);
    await joined();

    // Events keep arriving throughout, so every handoff happens on a busy key.
    let publishing = true;
    let published = 0;
    const feed = (async () => {
      while (publishing) {
        await publish(publisher, `e${String(published++).padStart(4, '0')}`);
        await sleep(40);
      }
    })();

    // Surge: the replacement joins before the old node leaves.
    const a2 = make('a2');
    expect(await a2.runtime.start()).toBe(true);
    await joined();
    await fleet[0].runtime.stop();
    await left();
    // Replace: the old node leaves before its replacement starts.
    await fleet[1].runtime.stop();
    await left();
    const b2 = make('b2');
    expect(await b2.runtime.start()).toBe(true);
    await joined();
    // Both at once.
    const c2 = make('c2');
    const [started] = await Promise.all([c2.runtime.start(), fleet[2].runtime.stop()]);
    expect(started).toBe(true);
    await joined();

    publishing = false;
    await feed;
    const all = range(published);
    await waitFor(() => names.every((c) => new Set(idsOf(log, c)).size === all.length), {
      message: 'every consumer to handle every event',
    });

    // The new nodes took keys over: the restart did exercise handoffs.
    const handlers = new Set(log.map((d) => d.node));
    expect([...handlers].filter((name) => name.endsWith('2')).length).toBeGreaterThan(0);
    // No consumer handled an event twice, in order, and no node noticed an overlap.
    for (const consumer of names) {
      expect({ consumer, ids: idsOf(log, consumer) }).toEqual({ consumer, ids: all });
    }
    expect(nodes.flatMap(problems).filter((line) => /overlapped|handled twice/.test(line))).toEqual(
      []
    );
  });

  it('measures publish-to-handler latency with the production timings', async () => {
    const latencies: number[] = [];
    const publishedAt = new Map<string, number>();
    const log: Delivery[] = [];
    const subscription = recordingSubscription('a', 'test.c', log, {
      before: (event) => {
        const at = publishedAt.get(event.id);
        if (at !== undefined) latencies.push(Date.now() - at);
      },
    });
    // Production loop and membership timings; only the startup grace stays short.
    const timings = timingsFor(DEFAULT_KNOBS, { storageGrace: FAST_TIMINGS.storageGrace });
    const a = node({ name: 'a', subscriptions: [subscription], timings });
    expect(await a.runtime.start()).toBe(true);
    // The first delivery waits for the join wait.
    await publish(a, 'warmup');
    await waitFor(() => idsOf(log, 'test.c').includes('warmup'), {
      timeout: timings.joinWait + 30_000,
      message: 'the node to join',
    });

    const ids = range(60);
    for (const id of ids) {
      publishedAt.set(id, Date.now());
      await publish(a, id);
      await sleep(50 + Math.random() * 400);
    }
    await waitFor(() => latencies.length === ids.length, { message: 'every event to be handled' });

    const [p50, p99] = [percentile(latencies, 0.5), percentile(latencies, 0.99)];
    process.stdout.write(
      `\npubsub publish-to-handler latency over ${ids.length} events: ` +
        `p50 ${p50}ms, p99 ${p99}ms, max ${Math.max(...latencies)}ms\n`
    );
    // A cycle starts at most `minCycleInterval` after the previous one; allow one more for load.
    expect(p50).toBeLessThan(timings.minCycleInterval + 500);
    expect(p99).toBeLessThan(2 * timings.minCycleInterval + 1_000);
  });
});
