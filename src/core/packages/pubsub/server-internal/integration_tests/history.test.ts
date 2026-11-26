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
import { createEventsIndex, readLogInfo } from '../src/durable/indices';
import { cursorId, fenceId } from '../src/durable/state_store';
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
    const info = await readLogInfo(client);
    const doc = await client.get<{ seq_no: number }>(
      { index: STATE_INDEX, id: fenceId(info?.uuid ?? '') },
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

  it('fences, deletes, calls onHistoryLost, then continues from the fence', async () => {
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

    await node({ name: 'a2', subscriptions: [sub('a2')] });
    await waitFor(() => idsOf(log, 'test.c').length >= 3);
    expect(lost).toEqual([{ reason: 'retention', fromSeqNo: 0, toSeqNo: 9 }]);
    expect(idsOf(log, 'test.c')).toEqual(range(3, 'new'));
  });

  it('detects an events index replaced while running and continues on the new log', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const a = await node({
      name: 'a',
      subscriptions: [recordingSubscription('a', 'test.c', log, { lost })],
    });
    for (const id of range(3)) await publish(a, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 3);

    await client.indices.delete({ index: EVENTS_INDEX });
    await createEventsIndex(client, false);
    for (const id of range(2, 'n')) await publish(a, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 5);
    expect(lost).toEqual([{ reason: 'log_replaced', fromSeqNo: 2 }]);
    expect(idsOf(log, 'test.c')).toEqual([...range(3), ...range(2, 'n')]);
  });

  it('reports a lost state index as state_lost and restarts at the newest event', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const a = await node({
      name: 'a',
      subscriptions: [recordingSubscription('a', 'test.c', log, { lost })],
    });
    for (const id of range(2)) await publish(a, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 2);

    await client.indices.delete({ index: STATE_INDEX });
    await waitFor(() => lost.length > 0);
    expect(lost).toEqual([{ reason: 'state_lost' }]);
    for (const id of range(2, 'n')) await publish(a, id);
    await waitFor(() => idsOf(log, 'test.c').length >= 4);
    expect(idsOf(log, 'test.c')).toEqual([...range(2), ...range(2, 'n')]);
  });

  it('rewinds a cursor that stays above the checkpoint (simulated checkpoint regression)', async () => {
    const log: Delivery[] = [];
    const lost: PubSubHistoryLost[] = [];
    const a = await node({
      name: 'a',
      subscriptions: [recordingSubscription('a', 'test.c', log, { lost })],
    });
    await publish(a, 'e0');
    await waitFor(() => idsOf(log, 'test.c').length >= 1);
    // Simulates ES losing acknowledged writes: the stored position is ahead of the log.
    await client.update({
      index: STATE_INDEX,
      id: cursorId(durableKey('test.c', TOPIC)),
      doc: { seq_no: 50 },
      refresh: true,
    });
    await waitFor(() => lost.length > 0, { timeout: 15_000 });
    expect(lost).toEqual([{ reason: 'checkpoint_regression', fromSeqNo: 1, toSeqNo: 50 }]);
    await publish(a, 'e1');
    await waitFor(() => idsOf(log, 'test.c').includes('e1'));
  });
});
