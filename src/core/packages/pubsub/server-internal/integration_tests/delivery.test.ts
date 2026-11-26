/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { TestElasticsearchUtils } from '@kbn/core-test-helpers-kbn-server';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { PubSubEvent } from '@kbn/core-pubsub-server';
import {
  createNode,
  deleteIndices,
  idsOf,
  problems,
  publish,
  range,
  recordingSubscription,
  startEs,
  waitFor,
  type Delivery,
  type TestNode,
} from './helpers';

describe('durable pubsub delivery', () => {
  let es: TestElasticsearchUtils;
  let client: ElasticsearchClient;
  let nodes: TestNode[] = [];

  beforeAll(async () => {
    es = await startEs();
    client = es.es.getClient();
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

  const start = async (...created: TestNode[]) => {
    nodes.push(...created);
    for (const node of created) {
      expect(await node.runtime.start()).toBe(true);
    }
  };

  it('delivers every event once per consumer, in order, on one of two nodes', async () => {
    const log: Delivery[] = [];
    const subs = (node: string) => [
      recordingSubscription(node, 'test.a', log),
      recordingSubscription(node, 'test.b', log),
    ];
    const a = createNode({ name: 'a', client, subscriptions: subs('a') });
    const b = createNode({ name: 'b', client, subscriptions: subs('b') });
    await start(a, b);

    const ids = range(60);
    for (const id of ids) {
      await publish(id.endsWith('0') ? a : b, id);
    }

    await waitFor(() => idsOf(log, 'test.a').length >= 60 && idsOf(log, 'test.b').length >= 60);
    for (const consumer of ['test.a', 'test.b']) {
      expect([...new Set(idsOf(log, consumer))].sort()).toEqual(ids);
      for (const node of ['a', 'b']) {
        const seen = idsOf(log, consumer, node);
        expect(seen).toEqual([...seen].sort());
      }
    }
  });

  it('deduplicates publishes by (topic, publisher, id) and rejects conflicting data', async () => {
    const a = createNode({ name: 'a', client, subscriptions: [] });
    await start(a);
    const first = await publish(a, 'x', { v: 1, w: 2 });
    const again = await publish(a, 'x', { w: 2, v: 1 });
    expect(again).toEqual({ acceptedAt: first.acceptedAt, duplicate: true });
    await expect(publish(a, 'x', { v: 2 })).rejects.toThrow(/different data/);
  });

  it('stores and delivers a 256 KiB payload', async () => {
    const received: Array<PubSubEvent<unknown>> = [];
    const a = createNode({
      name: 'a',
      client,
      subscriptions: [
        {
          topic: 'orders',
          consumer: 'test.big',
          delivery: 'durable',
          handler: (event) => {
            received.push(event);
          },
        },
      ],
    });
    await start(a);
    const payload = { blob: 'x'.repeat(256 * 1024 - 20) };
    await publish(a, 'big', payload);
    await waitFor(() => received.length === 1);
    expect(received[0].data).toEqual(payload);
    expect(received[0].publisher).toBe('test');
  });

  it('broadcasts to every node with the subscription, including a UI-role node', async () => {
    const log: Delivery[] = [];
    const ui = createNode({
      name: 'ui',
      client,
      backgroundTasks: false,
      subscriptions: [recordingSubscription('ui', 'test.cache', log, { delivery: 'broadcast' })],
    });
    const bt = createNode({
      name: 'bt',
      client,
      subscriptions: [recordingSubscription('bt', 'test.cache', log, { delivery: 'broadcast' })],
    });
    await start(ui, bt);
    for (const id of range(5)) {
      await publish(bt, id);
    }
    await waitFor(() => log.length >= 10);
    expect(idsOf(log, 'test.cache', 'ui')).toEqual(range(5));
    expect(idsOf(log, 'test.cache', 'bt')).toEqual(range(5));
  });
});
