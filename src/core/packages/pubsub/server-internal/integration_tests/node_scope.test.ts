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
import { durableKey, EVENTS_INDEX, STATE_INDEX } from '../src/durable/constants';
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
/** Client calls that change Elasticsearch; publishing an event is `create`. */
const WRITES = ['index', 'update', 'bulk', 'delete', 'indices.create', 'indices.putAlias'];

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

  it('starts at the checkpoint when its node starts: nothing published while it was down, also after a restart in place', async () => {
    const log: Delivery[] = [];
    const sub = (label: string) => [recordingSubscription(label, 'test.n', log, { scope: 'node' })];
    const publisher = await node({ name: 'p', subscriptions: [], backgroundTasks: false });
    for (const id of range(2, 'early')) await publish(publisher, id);
    const first = await node({ name: 'n1', subscriptions: sub('n1'), backgroundTasks: false });
    for (const id of range(3)) await publish(publisher, id);
    await waitFor(() => idsOf(log, 'test.n', 'n1').length >= 3);
    // Nothing from before it started.
    expect(idsOf(log, 'test.n', 'n1')).toEqual(range(3));
    await first.runtime.stop();

    for (const id of range(3, 'missed')) await publish(publisher, id);
    await node({ name: 'n1-again', kibanaUuid: 'n1', subscriptions: sub('n1-again') });
    await node({ name: 'n2', subscriptions: sub('n2') });
    await publish(publisher, 'after');
    await waitFor(() => idsOf(log, 'test.n', 'n2').includes('after'));
    await waitFor(() => idsOf(log, 'test.n', 'n1-again').includes('after'));
    // The same `kibana.uuid` is a new start like any other: no catch-up.
    expect(idsOf(log, 'test.n', 'n1-again')).toEqual(['after']);
    expect(idsOf(log, 'test.n', 'n2')).toEqual(['after']);
  });

  it('writes nothing but the events it publishes on a UI node with only node-scope subscriptions', async () => {
    const log: Delivery[] = [];
    // A background-tasks node started first, so the storage exists.
    const bt = await node({ name: 'bt', subscriptions: [] });
    const ui = await node({
      name: 'ui',
      backgroundTasks: false,
      subscriptions: [
        recordingSubscription('ui', 'test.n', log, {
          scope: 'node',
          before: (event, { attempt }) => {
            if (event.id === 'e0001' && attempt === 1) throw new Error('once');
          },
        }),
      ],
    });
    for (const id of range(3)) await publish(bt, id);
    await publish(ui, 'mine');
    await waitFor(() => idsOf(log, 'test.n', 'ui').includes('mine'));
    // In order, the failed head retried in memory.
    expect(idsOf(log, 'test.n', 'ui')).toEqual([...range(3), 'mine']);
    await ui.runtime.stop();

    // Startup, consumption, the retry and shutdown wrote nothing; only the publish did.
    const written = WRITES.filter((api) => ui.calls.has(api));
    expect(written).toEqual([]);
    expect(ui.calls.get('create')).toBe(1);
    // No position of the node-scope consumer is stored anywhere.
    await client.indices.refresh({ index: STATE_INDEX });
    const { hits } = await client.search({
      index: STATE_INDEX,
      query: { term: { type: 'cursor' } },
    });
    expect(hits.hits).toEqual([]);
    ui.logger.warn.mockClear(); // the expected retry
  });

  it('a running UI node stuck past retention gets onHistoryLost and continues after the fence', async () => {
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
    // Cleanup deletes every event once the cleaner has joined: the fence passes the position
    // the UI node holds in memory.
    await waitFor(async () => {
      await client.indices.refresh({ index: EVENTS_INDEX });
      return (await client.count({ index: EVENTS_INDEX })).count === 0;
    });
    failing = false;
    await waitFor(() => lost.length > 0);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 4 }]);
    await publish(cleaner, 'fresh');
    await waitFor(() => idsOf(log, 'test.n', 'ui').includes('fresh'));
    // It continued after the fence: none of the lost events was handled.
    expect(idsOf(log, 'test.n', 'ui')).toEqual(['fresh']);
  });

  it('lets a node that lost a key store the position it reached, never lowering a saved one', async () => {
    const log: Delivery[] = [];
    const key = durableKey('test.c', TOPIC);
    // `winner` outranks `loser` for the key, so `loser` owns it only until `winner` joins.
    const [winner, loser] = ['w1', 'w2', 'w3', 'w4'].sort((x, y) =>
      rendezvousScore(key, y).localeCompare(rendezvousScore(key, x))
    );
    const tuning = { lazyPersistInterval: 600_000 };
    const sub = (label: string) => [recordingSubscription(label, 'test.c', log)];
    const saved = async () => (await cursor(cursorId(key)))?.seq_no;
    const old = await node({ name: loser, subscriptions: sub(loser), tuning });
    await converge();
    // Events on another topic: the owner's scan position for the key advances, unsaved.
    for (const id of range(5)) await publish(old, id, {}, { topic: 'other' });
    await sleep(2_000);
    expect(await saved()).toBe(-1);
    const next = await node({ name: winner, subscriptions: sub(winner), tuning });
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
