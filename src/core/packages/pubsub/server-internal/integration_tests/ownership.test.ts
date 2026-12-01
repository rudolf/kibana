/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { durableKey } from '../src/durable/constants';
import { rendezvousScore } from '../src/durable/membership';
import {
  createNode,
  deleteIndices,
  idsOf,
  problems,
  publish,
  range,
  recordingSubscription,
  sleep,
  startEs,
  TOPIC,
  waitFor,
  type Delivery,
  FAST_TIMINGS,
  type TestEs,
  type NodeOptions,
  type TestNode,
} from './helpers';

const ownerOf = (consumer: string, names: readonly string[]): string => {
  const key = durableKey(consumer, TOPIC);
  return [...names].sort((x, y) =>
    rendezvousScore(key, y).localeCompare(rendezvousScore(key, x))
  )[0];
};

const consumers = (n: number) => Array.from({ length: n }, (_, i) => `test.c${i}`);

describe('durable pubsub ownership and failover', () => {
  let es: TestEs;
  let client: ElasticsearchClient;
  let nodes: TestNode[] = [];
  let release: () => void = () => {};
  const hang = new Promise<void>((resolve) => {
    release = resolve;
  });

  beforeAll(async () => {
    es = await startEs();
    client = es.client;
  });

  afterAll(async () => {
    release();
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

  const node = (options: Omit<NodeOptions, 'client'>): TestNode => {
    const created = createNode({ ...options, client });
    nodes.push(created);
    return created;
  };

  const startAll = async (...started: TestNode[]) => {
    for (const n of started) {
      expect(await n.runtime.start()).toBe(true);
    }
  };

  it('loses nothing across a graceful restart', async () => {
    const log: Delivery[] = [];
    const publisher = node({ name: 'p', subscriptions: [], backgroundTasks: false });
    const a = node({ name: 'a', subscriptions: [recordingSubscription('a', 'test.c', log)] });
    await startAll(publisher, a);
    for (const id of range(10)) await publish(publisher, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 10);
    await a.runtime.stop();

    for (const id of range(10, 'f')) await publish(publisher, id);
    const a2 = node({ name: 'a2', subscriptions: [recordingSubscription('a2', 'test.c', log)] });
    await startAll(a2);
    await waitFor(() => idsOf(log, 'test.c', 'a2').length >= 10);
    expect(idsOf(log, 'test.c', 'a2')).toEqual(range(10, 'f'));
  });

  it('fails over a key whose owner dies mid-handler, without loss', async () => {
    const log: Delivery[] = [];
    const owner = ownerOf('test.c', ['a', 'b']);
    const sub = (name: string) =>
      recordingSubscription(name, 'test.c', log, {
        before: async (event) => {
          if (name === owner && event.id === 'e0005') await hang;
        },
      });
    const a = node({ name: 'a', subscriptions: [sub('a')] });
    const b = node({ name: 'b', subscriptions: [sub('b')] });
    await startAll(a, b);
    await sleep(4_000); // views converge
    for (const id of range(10)) await publish(a.name === owner ? b : a, id);
    await waitFor(() => idsOf(log, 'test.c', owner).length >= 5);
    const dead = owner === 'a' ? a : b;
    const survivor = owner === 'a' ? 'b' : 'a';
    dead.faults.killed = true;

    await waitFor(() => idsOf(log, 'test.c', survivor).includes('e0009'));
    const all = new Set(idsOf(log, 'test.c'));
    expect([...all].sort()).toEqual(range(10));
    const seen = idsOf(log, 'test.c', survivor);
    expect(seen).toEqual([...seen].sort());
    expect(seen[0] <= 'e0005').toBe(true);
  });

  it('balances keys by rendezvous and moves only keys won by a joining node', async () => {
    const names = consumers(24);
    const log: Delivery[] = [];
    const make = (name: string) =>
      node({ name, subscriptions: names.map((c) => recordingSubscription(name, c, log)) });
    const [a, b, c] = ['a', 'b', 'c'].map(make);
    await startAll(a, b, c);
    await sleep(4_000);
    await publish(a, 'r1');
    await waitFor(() => names.every((n) => idsOf(log, n).includes('r1')));
    const ownerAt = (id: string) =>
      Object.fromEntries(
        names.map((n) => [n, log.find((d) => d.consumer === n && d.id === id)?.node])
      );
    const before = ownerAt('r1');
    expect(before).toEqual(Object.fromEntries(names.map((n) => [n, ownerOf(n, ['a', 'b', 'c'])])));

    const d = make('d');
    await startAll(d);
    await sleep(6_000);
    await publish(a, 'r2');
    await waitFor(() => names.every((n) => idsOf(log, n).includes('r2')));
    const after = ownerAt('r2');
    expect(after).toEqual(
      Object.fromEntries(names.map((n) => [n, ownerOf(n, ['a', 'b', 'c', 'd'])]))
    );
    const moved = names.filter((n) => before[n] !== after[n]);
    expect(moved.every((n) => after[n] === 'd')).toBe(true);
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.length).toBeLessThan(names.length / 2);
  });

  it('only duplicates, never skips, while views disagree', async () => {
    const names = consumers(8);
    // A key `a` owns in its view; `b`, whose frozen view lacks `a`, also claims it.
    const shared = names.find((n) => ownerOf(n, ['a', 'b']) === 'a') as string;
    // Both nodes must be inside the handler for the first event before either finishes it, so the
    // disagreement yields a duplicate whatever the commit timing.
    const entered = new Set<string>();
    let openBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      openBarrier = resolve;
    });
    const log: Delivery[] = [];
    const make = (name: string) =>
      node({
        name,
        subscriptions: names.map((c) =>
          recordingSubscription(name, c, log, {
            before: async (event) => {
              if (c !== shared || event.id !== 'e0000') return;
              entered.add(name);
              if (entered.size === 2) openBarrier();
              await barrier;
            },
          })
        ),
      });
    // b loads a view before a exists, then its view freezes (reads fail, nobody ages):
    // b keeps claiming every key while a, which sees b, owns its rendezvous share.
    const b = make('b');
    await startAll(b);
    await sleep(2 * FAST_TIMINGS.heartbeatInterval);
    b.faults.fail = (api) => api === 'search';
    const a = make('a');
    await startAll(a);
    await sleep(4_000);
    for (const id of range(20)) await publish(a, id);
    await waitFor(() => names.every((n) => new Set(idsOf(log, n)).size === 20));
    await sleep(1_000);
    for (const n of names) {
      expect([...new Set(idsOf(log, n))].sort()).toEqual(range(20)); // no skips
      for (const nodeName of ['a', 'b']) {
        const seen = idsOf(log, n, nodeName);
        expect(seen).toEqual([...seen].sort()); // in order on each node
      }
    }
    // The disagreement produced a duplicate on the shared key.
    expect(idsOf(log, shared, 'a')).toContain('e0000');
    expect(idsOf(log, shared, 'b')).toContain('e0000');
    // Keys only b claims are handled by b alone.
    const bOnly = names.filter((n) => ownerOf(n, ['a', 'b']) === 'b');
    expect(bOnly.every((n) => idsOf(log, n, 'a').length === 0)).toBe(true);
  });

  it('does not steal keys during a view outage longer than the liveness timeout', async () => {
    const names = consumers(6);
    const log: Delivery[] = [];
    const make = (name: string) =>
      node({ name, subscriptions: names.map((c) => recordingSubscription(name, c, log)) });
    const a = make('a');
    const b = make('b');
    await startAll(a, b);
    await sleep(4_000);
    const fail = (api: string) => api === 'search';
    a.faults.fail = fail;
    b.faults.fail = fail;
    await sleep(3 * FAST_TIMINGS.peerLivenessTimeout);
    for (const id of range(5)) await publish(a, id);
    await waitFor(() => names.every((n) => idsOf(log, n).length >= 5));
    await sleep(1_500);
    for (const n of names) {
      const owner = ownerOf(n, ['a', 'b']);
      expect(log.filter((d) => d.consumer === n).map((d) => d.node)).toEqual(Array(5).fill(owner));
    }
    a.faults.fail = undefined;
    b.faults.fail = undefined;
  });

  it('retries a failing event at the head before later events', async () => {
    const log: Delivery[] = [];
    let failures = 0;
    const a = node({
      name: 'a',
      subscriptions: [
        recordingSubscription('a', 'test.c', log, {
          before: (event) => {
            if (event.id === 'e0003' && failures < 2) {
              failures++;
              throw new Error('boom');
            }
          },
        }),
      ],
    });
    await startAll(a);
    for (const id of range(8)) await publish(a, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 8);
    expect(idsOf(log, 'test.c')).toEqual(range(8));
    expect(log.find((entry) => entry.id === 'e0003')?.attempt).toBe(3);
    expect(a.logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/failed handling event "e0003"/)
    );
  });

  it('moves a key whose handler never settles to another node', async () => {
    const log: Delivery[] = [];
    const owner = ownerOf('test.c', ['a', 'b']);
    const sub = (name: string) =>
      recordingSubscription(name, 'test.c', log, {
        before: async (event) => {
          if (name === owner && event.id === 'e0002') await hang; // ignores its signal
        },
      });
    const a = node({ name: 'a', subscriptions: [sub('a')] });
    const b = node({ name: 'b', subscriptions: [sub('b')] });
    await startAll(a, b);
    await sleep(4_000);
    for (const id of range(6)) await publish(a, id);
    const other = owner === 'a' ? 'b' : 'a';
    await waitFor(() => idsOf(log, 'test.c', other).includes('e0005'));
    // The owner had not committed e0000..e0001 (commits follow the drain), so they may repeat.
    const seen = idsOf(log, 'test.c', other);
    expect(seen).toEqual([...seen].sort());
    expect(seen.slice(-4)).toEqual(['e0002', 'e0003', 'e0004', 'e0005']);
    expect(idsOf(log, 'test.c', owner)).toEqual(['e0000', 'e0001']);
  });

  it('starts no handlers while heartbeats fail on every node, then resumes without a herd', async () => {
    const names = consumers(6);
    const log: Delivery[] = [];
    const make = (name: string) =>
      node({ name, subscriptions: names.map((c) => recordingSubscription(name, c, log)) });
    const a = make('a');
    const b = make('b');
    await startAll(a, b);
    await sleep(4_000);

    const heartbeat429 = (api: string) => api === 'index';
    a.faults.fail = heartbeat429;
    b.faults.fail = heartbeat429;
    await sleep(3_500); // self-liveness lapses
    for (const id of range(5)) await publish(a, id);
    await sleep(5_000); // longer than peer liveness: each node now sees the other as dead
    expect(log).toEqual([]);

    a.faults.fail = undefined;
    b.faults.fail = undefined;
    await waitFor(() => names.every((n) => new Set(idsOf(log, n)).size === 5));
    await sleep(1_500);
    for (const n of names) {
      expect([...new Set(idsOf(log, n))].sort()).toEqual(range(5));
    }
    const duplicates = log.length - names.length * 5;
    process.stderr.write(
      `deliveries after 429 recovery: ${log.length}, duplicates: ${duplicates}\n`
    );
    expect(duplicates).toBeLessThanOrEqual(names.length * 5 * 0.25);
  });
});
