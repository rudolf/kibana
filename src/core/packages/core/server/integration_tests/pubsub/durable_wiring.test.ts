/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import {
  createTestServers,
  type TestElasticsearchUtils,
  type TestKibanaUtils,
} from '@kbn/core-test-helpers-kbn-server';

const STATE_INDEX = '.kibana-pubsub-state';

const nodeDocs = async (es: TestElasticsearchUtils): Promise<number> => {
  const client = es.es.getClient();
  await client.indices.refresh({ index: STATE_INDEX });
  const { count } = await client.count({ index: STATE_INDEX, query: { term: { type: 'node' } } });
  return count;
};

const waitFor = async (condition: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 60_000;
  while (!(await condition().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

describe('durable pubsub wiring in Kibana', () => {
  let es: TestElasticsearchUtils;
  let kibana: TestKibanaUtils | undefined;

  beforeAll(async () => {
    const { startES, startKibana } = createTestServers({
      adjustTimeout: (t: number) => jest.setTimeout(t),
      settings: { kbn: { pubsub: { durable: { enabled: true } } } },
    });
    es = await startES();
    kibana = await startKibana();
  });

  afterAll(async () => {
    await kibana?.root.shutdown();
    await es?.stop();
  });

  it('creates the indices and heartbeats on start, and leaves on shutdown', async () => {
    const client = es.es.getClient();
    await waitFor(async () => (await nodeDocs(es)) === 1);
    // Through the alias; the concrete index is created with it.
    const indices = await client.indices.get({ index: '.kibana-pubsub-events' });
    const [name] = Object.keys(indices);
    expect(name).toMatch(/^\.kibana-pubsub-events-[0-9a-f]{12}$/);
    const events = indices[name];
    expect(events.settings?.index?.number_of_shards).toBe('1');
    expect(Object.keys(events.aliases ?? {})).toEqual(['.kibana-pubsub-events']);

    await kibana?.root.shutdown();
    kibana = undefined;
    expect(await nodeDocs(es)).toBe(0);
  });
});
