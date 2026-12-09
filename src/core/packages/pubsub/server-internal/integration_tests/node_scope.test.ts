/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { STATE_INDEX } from '../src/durable/constants';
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
  type NodeOptions,
  type TestEs,
  type TestNode,
} from './helpers';

/** Client calls that change Elasticsearch; publishing an event is `create`. */
const WRITES = ['index', 'update', 'bulk', 'delete', 'indices.create', 'indices.putAlias'];

describe('durable pubsub node scope', () => {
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
});
