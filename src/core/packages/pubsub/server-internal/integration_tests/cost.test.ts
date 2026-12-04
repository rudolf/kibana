/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import {
  converge,
  createNode,
  deleteIndices,
  problems,
  publish,
  recordingSubscription,
  sleep,
  startEs,
  waitFor,
  type Delivery,
  type TestEs,
  type TestNode,
} from './helpers';

const TOPICS = Array.from({ length: 10 }, (_, i) => `cost.t${i}`);

const snapshot = (calls: Map<string, number>): Record<string, number> =>
  Object.fromEntries([...calls.entries()].sort(([a], [b]) => a.localeCompare(b)));

const total = (counts: Record<string, number>): number =>
  Object.entries(counts)
    .filter(([api]) => !api.includes(':'))
    .reduce((sum, [, n]) => sum + n, 0);

describe('durable pubsub request cost', () => {
  let es: TestEs;
  let client: ElasticsearchClient;
  let nodes: TestNode[] = [];
  const results: string[] = [];

  beforeAll(async () => {
    es = await startEs();
    client = es.client;
  });

  afterAll(async () => {
    process.stderr.write(`\n${results.join('\n')}\n`);
    await es?.stop();
  });

  beforeEach(async () => {
    await deleteIndices(client);
  });

  afterEach(async () => {
    const logged = nodes.flatMap(problems);
    if (logged.length > 0) {
      process.stderr.write(`${logged.slice(0, 30).join('\n')}\n`);
    }
    await Promise.all(nodes.map((n) => n.runtime.stop()));
    nodes = [];
  });

  it.each([20, 200])('measures ES requests per wake with %i keys on one node', async (keys) => {
    const perTopic = keys / TOPICS.length;
    const log: Delivery[] = [];
    const subscriptions = TOPICS.flatMap((topic) =>
      Array.from({ length: perTopic }, (_, i) =>
        recordingSubscription('n', `cost.c${i}`, log, { topic })
      )
    );
    // Long lazy-persist and cleanup intervals keep periodic work out of the measured windows.
    const consumer = createNode({
      name: 'n',
      client,
      subscriptions,
      timings: { lazyPersistInterval: 600_000, cleanupInterval: 600_000 },
    });
    const publisher = createNode({
      name: 'p',
      client,
      subscriptions: [],
      backgroundTasks: false,
    });
    nodes.push(consumer, publisher);
    expect(await consumer.runtime.start()).toBe(true);
    expect(await publisher.runtime.start()).toBe(true);
    await converge();

    const measure = async (label: string, act: () => Promise<void>) => {
      consumer.calls.clear();
      await act();
      const counts = snapshot(consumer.calls);
      results.push(`${keys} keys, ${label}: total ${total(counts)} ${JSON.stringify(counts)}`);
      return counts;
    };

    // One event on one topic: perTopic keys have work.
    const one = await measure('1 event on 1 topic', async () => {
      await publish(publisher, 'one', {}, { topic: TOPICS[0] });
      await waitFor(() => log.filter((d) => d.id === 'one').length === perTopic);
      await sleep(300);
    });
    // One event on every topic: all keys have work.
    const all = await measure('1 event on each of 10 topics', async () => {
      for (const topic of TOPICS) await publish(publisher, 'all', {}, { topic });
      await waitFor(() => log.filter((d) => d.id === 'all').length === keys);
      await sleep(300);
    });
    // No events: heartbeat/view ticks and long-poll timeouts only.
    await sleep(3_000); // let the previous wake's tail settle
    const idle = await measure('idle 15s', () => sleep(15_000));

    // Caught-up keys share their start position, so one sub-search serves all topics.
    expect(one['fleet.msearch:sub-searches'] ?? 0).toBeLessThanOrEqual(2);
    expect(all['fleet.msearch:sub-searches'] ?? 0).toBeLessThanOrEqual(3);
    expect(idle['fleet.msearch'] ?? 0).toBe(0);
    expect(idle.bulk ?? 0).toBe(0);
  });

  it('measures node-scope cost with 20 nodes x 5 node-scope consumers', async () => {
    const log: Delivery[] = [];
    // Production lazy-persist interval: node-scope positions are written only on it or on shutdown.
    const timings = { lazyPersistInterval: 60_000, cleanupInterval: 600_000 };
    const fleet = Array.from({ length: 20 }, (_, n) =>
      createNode({
        name: `node${n}`,
        client,
        backgroundTasks: n < 2,
        timings,
        subscriptions: Array.from({ length: 5 }, (__, c) =>
          recordingSubscription(`node${n}`, `cost.n${c}`, log, { scope: 'node', topic: TOPICS[0] })
        ),
      })
    );
    nodes.push(...fleet);
    for (const n of fleet) expect(await n.runtime.start()).toBe(true);
    await converge();

    fleet.forEach((n) => n.calls.clear());
    const started = Date.now();
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await publish(fleet[0], id, {}, { topic: TOPICS[0] });
      await sleep(1_000);
    }
    await waitFor(() => log.length >= 20 * 5 * 5);
    const seconds = (Date.now() - started) / 1000;
    const sum = (api: string) => fleet.reduce((n, node) => n + (node.calls.get(api) ?? 0), 0);
    const writes = sum('bulk') + sum('update');
    const all = fleet.reduce((n, node) => n + total(Object.fromEntries(node.calls.entries())), 0);
    results.push(
      `20 nodes x 5 node-scope consumers, 5 events over ${seconds.toFixed(1)}s: ` +
        `${all} requests (${(all / 20 / seconds).toFixed(1)}/node/s), cursor writes ${writes}, ` +
        `heartbeats ${sum('index')}, msearch ${sum('fleet.msearch')}, mget ${sum('mget')}`
    );
    expect(writes).toBe(0);

    // Shutdown stores every node's position once.
    fleet.forEach((n) => n.calls.clear());
    await Promise.all(fleet.map((n) => n.runtime.stop()));
    nodes = nodes.filter((n) => !fleet.includes(n));
    results.push(`20 nodes x 5 node-scope consumers, shutdown: cursor writes ${sum('bulk')}`);
    expect(sum('bulk')).toBe(20);
  });
});
