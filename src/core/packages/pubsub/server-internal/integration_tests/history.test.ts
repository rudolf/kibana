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
import { runCleanup } from '../src/durable/cleanup';
import {
  durableKey,
  EVENTS_CONCRETE_INDEX,
  EVENTS_INDEX,
  STATE_CONCRETE_INDEX,
  STATE_INDEX,
  systemClock,
} from '../src/durable/constants';
import { readEventsIndex } from '../src/durable/indices';
import { cursorId, fenceId } from '../src/durable/state_store';
import {
  createNode,
  concreteIndices,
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
  type TestEs,
  type NodeOptions,
  type TestNode,
} from './helpers';

const DAY = 24 * 3600_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

describe('durable pubsub history loss', () => {
  let es: TestEs;
  let client: ElasticsearchClient;
  let nodes: TestNode[] = [];

  beforeAll(async () => {
    es = await startEs();
    client = es.client;
  });

  afterAll(async () => {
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

  const remainingIds = async (): Promise<string[]> => {
    await client.indices.refresh({ index: EVENTS_INDEX });
    const response = await client.search<{ event_id: string }>({
      index: EVENTS_INDEX,
      size: 100,
      sort: [{ _seq_no: { order: 'asc' } }],
    });
    return response.hits.hits.map((hit) => hit._source?.event_id ?? '');
  };

  const fenceOf = async (): Promise<number> => {
    const { uuid } = await readEventsIndex(client);
    const doc = await client.get<{ seq_no: number }>(
      { index: STATE_INDEX, id: fenceId(uuid) },
      { ignore: [404] }
    );
    return doc._source?.seq_no ?? -1;
  };

  it('deletes only the expired seq_no prefix, so a skewed publisher clock delays deletion', async () => {
    const cleaner = await node({ name: 'c', subscriptions: [] });
    await publish(cleaner, 'old1', {}, { acceptedAt: daysAgo(10) });
    await publish(cleaner, 'young', {}, { acceptedAt: daysAgo(0) });
    await publish(cleaner, 'old2', {}, { acceptedAt: daysAgo(10) }); // slow publisher clock
    await publish(cleaner, 'future', {}, { acceptedAt: daysAgo(-30) }); // fast publisher clock
    await waitFor(async () => (await fenceOf()) >= 0);
    await sleep(1_500);
    expect(await remainingIds()).toEqual(['young', 'old2', 'future']);
    expect(await fenceOf()).toBe(0);
  });

  it('consumer already behind: fences, deletes, detects loss after the search, calls onHistoryLost, then continues from the fence', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const sub = (name: string) => recordingSubscription(name, 'test.c', log, { lost });
    const first = await node({ name: 'a', subscriptions: [sub('a')] });
    await first.runtime.stop(); // cursor exists at -1; nobody consumes now

    const cleaner = await node({ name: 'c', subscriptions: [] });
    for (const id of range(10, 'old')) {
      await publish(cleaner, id, {}, { acceptedAt: daysAgo(10) });
    }
    for (const id of range(3, 'new')) await publish(cleaner, id);
    await waitFor(async () => (await remainingIds()).length === 3);
    expect(await fenceOf()).toBe(9);

    const reader = await node({ name: 'a2', subscriptions: [sub('a2')] });
    await waitFor(() => idsOf(log, 'test.c').length >= 3);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 9 }]);
    expect(idsOf(log, 'test.c')).toEqual(range(3, 'new'));
    // Fence was read after the search, not in READ.
    expect(reader.calls.get('fleet.msearch')).toBeGreaterThanOrEqual(2);
    expect(reader.calls.get('get')).toBeGreaterThanOrEqual(2);
  });

  it('cleanup deletes during the search: fence read after the search reports history loss, nothing skipped', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    // Create storage and the cluster-scope cursor at -1, then stop so nothing consumes yet.
    const init = await node({
      name: 'init',
      subscriptions: [recordingSubscription('init', 'test.c', log, { lost })],
    });
    await init.runtime.stop();

    // Publish 5 expired events and 3 fresh events; cleanup has not run yet (fence is -1).
    const pub = await node({ name: 'pub', backgroundTasks: false, subscriptions: [] });
    for (const id of range(5, 'old')) {
      await publish(pub, id, {}, { acceptedAt: daysAgo(10) });
    }
    for (const id of range(3, 'new')) await publish(pub, id);
    await client.indices.refresh({ index: EVENTS_INDEX });
    expect(await fenceOf()).toBe(-1);

    // Intercept the reader's first `fleet.msearch` so cleanup fences and deletes the 5 expired
    // events right during the search (after READ already completed with no fence read).
    let cleanedDuringSearch = false;
    const fleet = new Proxy(client.fleet, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop);
        if (prop === 'msearch' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            if (!cleanedDuringSearch) {
              cleanedDuringSearch = true;
              const res = await runCleanup({
                client,
                logger: loggerMock.create(),
                clock: systemClock,
                retention: 7 * DAY,
                budget: 10_000,
              });
              expect(res).toEqual({ deleted: 5, stopped: 'done' });
              await client.indices.refresh({ index: EVENTS_INDEX });
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });
    const intercepted = new Proxy(client, {
      get(target, prop) {
        return prop === 'fleet' ? fleet : Reflect.get(target, prop);
      },
    });

    const reader = createNode({
      name: 'reader',
      client: intercepted,
      subscriptions: [recordingSubscription('reader', 'test.c', log, { lost })],
      // Disable background cleanup on the reader so only our mid-search cleanup runs.
      tuning: { cleanupInterval: 600_000 },
    });
    nodes.push(reader);
    expect(await reader.runtime.start()).toBe(true);

    await waitFor(() => idsOf(log, 'test.c').length >= 3);
    expect(cleanedDuringSearch).toBe(true);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 4 }]);
    expect(idsOf(log, 'test.c')).toEqual(range(3, 'new'));
  });

  const stoppedConsumer = async (corrupt: (id: string) => Promise<unknown>) => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const a = await node({
      name: 'a',
      subscriptions: [recordingSubscription('a', 'test.c', log, { lost })],
    });
    await publish(a, 'e0');
    await waitFor(() => idsOf(log, 'test.c').length >= 1);
    await corrupt(cursorId(durableKey('test.c', TOPIC)));
    await waitFor(() =>
      a.logger.error.mock.calls.some(([message]) => String(message).includes('stopped'))
    );
    await publish(a, 'e1');
    await sleep(2_000);
    expect(idsOf(log, 'test.c')).toEqual(['e0']);
    expect(lost).toEqual([]);
    a.logger.error.mockClear(); // expected
    return a;
  };

  it('stops a consumer whose position belongs to another events index', async () => {
    await stoppedConsumer((id) =>
      client.update({
        index: STATE_INDEX,
        id,
        doc: { index_uuid: 'other' },
        refresh: true,
        retry_on_conflict: 3,
      })
    );
  });

  it('stops a consumer whose position stays above the checkpoint (no rewind)', async () => {
    await stoppedConsumer((id) =>
      client.update({
        index: STATE_INDEX,
        id,
        doc: { seq_no: 50 },
        refresh: true,
        retry_on_conflict: 3,
      })
    );
    const doc = await client.get<{ seq_no: number }>({
      index: STATE_INDEX,
      id: cursorId(durableKey('test.c', TOPIC)),
    });
    expect(doc._source?.seq_no).toBe(50);
  });

  it('stops a consumer whose position is missing', async () => {
    await stoppedConsumer((id) => client.delete({ index: STATE_INDEX, id, refresh: true }));
  });

  it('lets nodes that start together create the storage once, on first use', async () => {
    const log: Delivery[] = [];
    const started = ['a', 'b', 'c', 'd'].map((name) =>
      createNode({ name, client, subscriptions: [recordingSubscription(name, 'test.c', log)] })
    );
    nodes.push(...started);
    expect(await Promise.all(started.map((n) => n.runtime.start()))).toEqual(
      started.map(() => true)
    );
    // Each node waited for the indices to be readable: none failed on them and had to retry.
    expect(started.flatMap(problems)).toEqual([]);
    // The racing creators converged on the fixed concrete system indices behind their aliases.
    for (const [alias, concrete] of [
      [EVENTS_INDEX, EVENTS_CONCRETE_INDEX],
      [STATE_INDEX, STATE_CONCRETE_INDEX],
    ]) {
      const indices = await client.indices.get({ index: `${alias}_*`, expand_wildcards: 'all' });
      expect(Object.keys(indices)).toEqual([concrete]);
      expect(indices[concrete].aliases).toEqual({ [alias]: { is_hidden: true } });
    }
    await publish(started[0], 'e0');
    await waitFor(() => idsOf(log, 'test.c').includes('e0'));
  });

  it.each([
    ['events', EVENTS_INDEX],
    ['state', STATE_INDEX],
  ])(
    'disables durable on a node that finds only part of the storage (%s index lost)',
    async (_, alias) => {
      await node({ name: 'first', subscriptions: [] });
      await client.indices.delete({ index: await concreteIndices(client, alias) });
      const second = createNode({ name: 'second', client, subscriptions: [] });
      nodes.push(second);
      expect(await second.runtime.start()).toBe(false);
      expect(second.logger.error).toHaveBeenCalledWith(
        expect.stringMatching(/storage is incomplete.*disabled on this node/)
      );
      second.logger.error.mockClear();
      // Nothing is auto-created by the running node's writes (publish, heartbeat): it stays lost.
      await publish(nodes[0], 'x').catch(() => undefined);
      await sleep(2_000);
      expect(await client.indices.exists({ index: alias })).toBe(false);
      nodes[0].logger.warn.mockClear();
      nodes[0].logger.error.mockClear();
    }
  );
});
