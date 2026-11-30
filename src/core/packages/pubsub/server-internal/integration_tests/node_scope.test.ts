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
import { durableKey, STATE_INDEX, systemClock } from '../src/durable/constants';
import { rendezvousScore } from '../src/durable/membership';
import { cursorId } from '../src/durable/state_store';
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

  it('collects the cursors of a node that left, and keeps those of a live node', async () => {
    const log: Delivery[] = [];
    const sub = (label: string) => [recordingSubscription(label, 'test.n', log, { scope: 'node' })];
    const gone = await node({ name: 'gone', subscriptions: sub('gone'), backgroundTasks: false });
    await node({ name: 'live', subscriptions: sub('live'), backgroundTasks: false });
    expect(await cursor(nodeCursor('test.n', 'gone'))).toBeDefined();
    await gone.runtime.stop(); // deletes node:gone

    await node({ name: 'cleaner', subscriptions: [] });
    await waitFor(async () => (await cursor(nodeCursor('test.n', 'gone'))) === undefined);
    expect(await cursor(nodeCursor('test.n', 'live'))).toBeDefined();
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
    // Cleanup deletes every event (fence passes the stuck cursor) and runs cursor GC repeatedly.
    await sleep(4_000);
    expect(await cursor(nodeCursor('test.n', 'ui'))).toBeDefined();
    failing = false;
    await waitFor(() => lost.length > 0);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 4 }]);
    await publish(cleaner, 'fresh');
    await waitFor(() => idsOf(log, 'test.n', 'ui').includes('fresh'));
  });

  it.each(['node doc read', 'conditional delete'] as const)(
    'keeps the cursor of a node restarting in place while GC runs (restart before the %s)',
    async (gate) => {
      const log: Delivery[] = [];
      const lost: PubSubHistoryLost[] = [];
      const sub = (label: string) => [
        recordingSubscription(label, 'test.n', log, { scope: 'node', lost }),
      ];
      const publisher = await node({ name: 'p', subscriptions: [], backgroundTasks: false });
      const first = await node({ name: 'n1', subscriptions: sub('n1'), backgroundTasks: false });
      await first.runtime.stop();
      await publish(publisher, 'missed');

      // A cleaner that has read the cursor; the node restarts before its next step.
      let restarted: Promise<TestNode> | undefined;
      const restart = () =>
        (restarted ??= node({
          name: 'n1-again',
          kibanaUuid: 'n1',
          subscriptions: sub('n1-again'),
          backgroundTasks: false,
        }));
      const gated = new Proxy(client, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop);
          const name = gate === 'node doc read' ? 'mget' : 'bulk';
          if (prop === name && typeof value === 'function') {
            return async (...args: unknown[]) => {
              await restart();
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return value;
        },
      });
      await client.indices.refresh({ index: STATE_INDEX }); // the GC search is not realtime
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
    }
  );

  it('does not let a node that lost a key persist a stale advance over a rewind', async () => {
    const log: Delivery[] = [];
    const key = durableKey('test.c', TOPIC);
    // `winner` outranks `loser` for the key, so `loser` owns it only until `winner` joins.
    const [winner, loser] = ['w1', 'w2', 'w3', 'w4'].sort((x, y) =>
      rendezvousScore(key, y).localeCompare(rendezvousScore(key, x))
    );
    const timings = { lazyPersistInterval: 600_000 };
    const sub = (label: string) => [recordingSubscription(label, 'test.c', log)];
    const old = await node({ name: loser, subscriptions: sub(loser), timings });
    await sleep(2_000);
    // Events on another topic: the owner's in-memory position for the key advances, unpersisted.
    for (const id of range(5)) await publish(old, id, {}, { topic: 'other' });
    await sleep(2_000);
    await node({ name: winner, subscriptions: sub(winner), timings });
    await sleep(5_000); // the old owner sees the new one and loses the key

    // Simulates the new owner's checkpoint-regression rewind of the stored position.
    await client.update({
      index: STATE_INDEX,
      id: cursorId(key),
      doc: { seq_no: -1 },
      refresh: true,
    });
    await old.runtime.stop(); // shutdown persists only keys the node still runs
    expect((await cursor(cursorId(key)))?.seq_no).toBe(-1);
  });

  it('withdraws cluster-scope keys when hung node-scope handlers hold every slot', async () => {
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
    await sleep(4_000);
    await publish(nodes[0], 'e0');
    await waitFor(() => idsOf(log, 'test.c', other).includes('e0'), { timeout: 20_000 });
    expect(idsOf(log, 'test.c', owner)).toEqual([]);
  });
});
