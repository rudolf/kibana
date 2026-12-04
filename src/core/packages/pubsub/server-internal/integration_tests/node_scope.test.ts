/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import { loggerMock } from '@kbn/logging-mocks';
import { collectAbandonedCursors } from '../src/durable/cleanup';
import { durableKey, EVENTS_INDEX, STATE_INDEX, systemClock } from '../src/durable/constants';
import { rendezvousScore } from '../src/durable/membership';
import { cursorId } from '../src/durable/state_store';
import {
  converge,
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
  type NodeOptions,
  type TestEs,
  type TestNode,
} from './helpers';

const DAY = 24 * 3600_000;
const nodeCursor = (consumer: string, uuid: string) =>
  cursorId(`${durableKey(consumer, TOPIC)}:${uuid}`);

describe('durable pubsub node scope', () => {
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

  const node = async (options: Omit<NodeOptions, 'client'>): Promise<TestNode> => {
    const created = createNode({ ...options, client });
    nodes.push(created);
    expect(await created.runtime.start()).toBe(true);
    return created;
  };

  const cursor = async (id: string) => {
    const doc = await client.get<{ seq_no: number }>({ index: STATE_INDEX, id }, { ignore: [404] });
    return doc.found ? doc._source : undefined;
  };

  it('replays missed events after a restart in place; a new kibana.uuid starts at the newest', async () => {
    const log: Delivery[] = [];
    const sub = (label: string) => [recordingSubscription(label, 'test.n', log, { scope: 'node' })];
    const publisher = await node({ name: 'p', subscriptions: [], backgroundTasks: false });
    const first = await node({ name: 'n1', subscriptions: sub('n1'), backgroundTasks: false });
    for (const id of range(3)) await publish(publisher, id);
    await waitFor(() => idsOf(log, 'test.n', 'n1').length >= 3);
    await first.runtime.stop();

    for (const id of range(3, 'missed')) await publish(publisher, id);
    await node({ name: 'n1-again', kibanaUuid: 'n1', subscriptions: sub('n1-again') });
    await node({ name: 'n2', subscriptions: sub('n2') });
    await sleep(1_000);
    await publish(publisher, 'after');
    await waitFor(() => idsOf(log, 'test.n', 'n2').includes('after'));
    await waitFor(() => idsOf(log, 'test.n', 'n1-again').includes('after'));
    expect(idsOf(log, 'test.n', 'n1-again')).toEqual([...range(3, 'missed'), 'after']);
    expect(idsOf(log, 'test.n', 'n2')).toEqual(['after']);
  });

  const ageCursor = (id: string) =>
    client.update({
      index: STATE_INDEX,
      id,
      doc: { touched_at: new Date(Date.now() - 10 * DAY).toISOString() },
      refresh: true,
    });

  it('collects cursors not touched within retention, and keeps fresh ones', async () => {
    const log: Delivery[] = [];
    const sub = (label: string) => [recordingSubscription(label, 'test.n', log, { scope: 'node' })];
    const gone = await node({ name: 'gone', subscriptions: sub('gone'), backgroundTasks: false });
    await node({ name: 'live', subscriptions: sub('live'), backgroundTasks: false });
    await gone.runtime.stop();
    await ageCursor(nodeCursor('test.n', 'gone')); // as if stopped more than retention ago

    await node({ name: 'cleaner', subscriptions: [] });
    await waitFor(async () => (await cursor(nodeCursor('test.n', 'gone'))) === undefined);
    expect(await cursor(nodeCursor('test.n', 'live'))).toBeDefined();
  });

  it('replays after stop, publish, cleanup and a restart in place within retention', async () => {
    const log: Delivery[] = [];
    const sub = (label: string) => [recordingSubscription(label, 'test.n', log, { scope: 'node' })];
    const cleaner = await node({ name: 'cleaner', subscriptions: [] });
    const first = await node({ name: 'n1', subscriptions: sub('n1'), backgroundTasks: false });
    await publish(cleaner, 'before');
    await waitFor(() => idsOf(log, 'test.n', 'n1').includes('before'));
    await first.runtime.stop(); // graceful: no node doc for UI nodes, cursor stays
    for (const id of range(3, 'missed')) await publish(cleaner, id);
    await sleep(3_000); // several cleanup passes run
    expect(await cursor(nodeCursor('test.n', 'n1'))).toBeDefined();

    await node({ name: 'n1-again', kibanaUuid: 'n1', subscriptions: sub('n1-again') });
    await waitFor(() => idsOf(log, 'test.n', 'n1-again').length >= 3);
    expect(idsOf(log, 'test.n', 'n1-again')).toEqual(range(3, 'missed'));
  });

  it('never collects the cursor of a live UI node stuck past retention: it gets onHistoryLost', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    let failing = true;
    await node({
      name: 'ui',
      backgroundTasks: false,
      subscriptions: [
        recordingSubscription('ui', 'test.n', log, {
          scope: 'node',
          lost,
          before: () => {
            if (failing) throw new Error('poison');
          },
        }),
      ],
    });
    const cleaner = await node({ name: 'cleaner', subscriptions: [] });
    for (const id of range(5, 'old')) {
      await publish(cleaner, id, {}, { acceptedAt: new Date(Date.now() - 10 * DAY).toISOString() });
    }
    // Cleanup deletes every event (the fence passes the stuck cursor), once the cleaner has
    // joined, and then runs cursor GC repeatedly.
    await waitFor(async () => {
      await client.indices.refresh({ index: EVENTS_INDEX });
      return (await client.count({ index: EVENTS_INDEX })).count === 0;
    });
    await sleep(1_500);
    expect(await cursor(nodeCursor('test.n', 'ui'))).toBeDefined();
    failing = false;
    await waitFor(() => lost.length > 0);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 4 }]);
    await publish(cleaner, 'fresh');
    await waitFor(() => idsOf(log, 'test.n', 'ui').includes('fresh'));
  });

  it('keeps the cursor of a node that restarts in place while a cleanup delete is in flight', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const sub = (label: string) => [
      recordingSubscription(label, 'test.n', log, { scope: 'node', lost }),
    ];
    const publisher = await node({ name: 'p', subscriptions: [], backgroundTasks: false });
    const first = await node({ name: 'n1', subscriptions: sub('n1'), backgroundTasks: false });
    await first.runtime.stop();
    await publish(publisher, 'missed');
    await ageCursor(nodeCursor('test.n', 'n1'));

    // The cleaner has read the stale cursor; the node restarts (and touches) before the delete.
    let restarted: Promise<TestNode> | undefined;
    const gated = new Proxy(client, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop);
        if (prop === 'bulk' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            restarted ??= node({
              name: 'n1-again',
              kibanaUuid: 'n1',
              subscriptions: sub('n1-again'),
              backgroundTasks: false,
            });
            await restarted;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });
    const deleted = await collectAbandonedCursors({
      client: gated,
      logger: loggerMock.create(),
      clock: systemClock,
      retention: 7 * DAY,
    });

    expect(restarted).toBeDefined(); // the gate was reached
    expect(deleted).toBe(0);
    expect(await cursor(nodeCursor('test.n', 'n1'))).toBeDefined();
    await waitFor(() => idsOf(log, 'test.n', 'n1-again').includes('missed'));
    expect(lost).toEqual([]);
  });

  it('lets a node that lost a key store the position it reached, never lowering a saved one', async () => {
    const log: Delivery[] = [];
    const key = durableKey('test.c', TOPIC);
    // `winner` outranks `loser` for the key, so `loser` owns it only until `winner` joins.
    const [winner, loser] = ['w1', 'w2', 'w3', 'w4'].sort((x, y) =>
      rendezvousScore(key, y).localeCompare(rendezvousScore(key, x))
    );
    const timings = { lazyPersistInterval: 600_000 };
    const sub = (label: string) => [recordingSubscription(label, 'test.c', log)];
    const saved = async () => (await cursor(cursorId(key)))?.seq_no;
    const old = await node({ name: loser, subscriptions: sub(loser), timings });
    await converge();
    // Events on another topic: the owner's scan position for the key advances, unsaved.
    for (const id of range(5)) await publish(old, id, {}, { topic: 'other' });
    await sleep(2_000);
    expect(await saved()).toBe(-1);
    const next = await node({ name: winner, subscriptions: sub(winner), timings });
    await converge(); // the old owner sees the new one and loses the key

    // The new owner handles events and saves their position at once.
    for (const id of range(3)) await publish(next, id);
    await waitFor(() => idsOf(log, 'test.c', winner).length >= 3);
    await waitFor(async () => (await saved()) === 7);
    // At shutdown the old node stores what it reached (4): a maximum, so nothing is lowered.
    await old.runtime.stop();
    expect(await saved()).toBe(7);
    expect(idsOf(log, 'test.c')).toEqual(range(3));
    // A position it only scanned is no sign that events were handled twice.
    expect(problems(old).filter((line) => /overlapped/.test(line))).toEqual([]);
  });

  it('lets hung node-scope handlers block only their own keys, not other keys or cleanup', async () => {
    const log: Delivery[] = [];
    const key = durableKey('test.c', TOPIC);
    const [owner, other] = ['h1', 'h2'].sort((x, y) =>
      rendezvousScore(key, y).localeCompare(rendezvousScore(key, x))
    );
    const nodeSubs = Array.from({ length: 5 }, (_, i) =>
      recordingSubscription(owner, `test.n${i}`, log, { scope: 'node', before: () => hang })
    );
    await node({
      name: owner,
      subscriptions: [...nodeSubs, recordingSubscription(owner, 'test.c', log)],
    });
    await node({ name: other, subscriptions: [recordingSubscription(other, 'test.c', log)] });
    await converge();
    await publish(
      nodes[0],
      'old',
      {},
      { acceptedAt: new Date(Date.now() - 10 * DAY).toISOString() }
    );
    await publish(nodes[0], 'e0');
    // Five hung invocations (slots: 5) time out and free their slots; the owner keeps its key.
    await waitFor(() => idsOf(log, 'test.c', owner).includes('e0'), { timeout: 20_000 });
    expect(idsOf(log, 'test.c', other)).toEqual([]);
    // Cleanup still runs: the expired event is deleted.
    await waitFor(async () => {
      await client.indices.refresh({ index: '.kibana-pubsub-events' });
      const { count } = await client.count({ index: '.kibana-pubsub-events' });
      return count === 1;
    });
  });
});
