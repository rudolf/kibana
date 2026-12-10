/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { errors } from '@elastic/elasticsearch';
import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { WakeSignal } from '../wake_signal';
import { consumptionIO, withFacts } from './io';
import { C, config, N, OWNED, record, scanAt } from './test_helpers';

const responseError = (statusCode: number, type: string) =>
  new errors.ResponseError(
    elasticsearchClientMock.createApiResponse({ statusCode, body: { error: { type } } })
  );

const setup = () => {
  const client = elasticsearchClientMock.createElasticsearchClient();
  client.fleet.globalCheckpoints.mockResolvedValue({ global_checkpoints: [10], timed_out: false });
  client.indices.getSettings.mockResolvedValue({
    '.kibana_pubsub_events_001': {
      settings: { 'index.uuid': 'u1', 'index.number_of_shards': '1' },
    },
  } as never);
  const found = (seqNo: number) => ({
    found: true,
    _source: { type: 'cursor', index_uuid: 'u1', seq_no: seqNo },
  });
  client.mget.mockResolvedValue({ docs: [found(4)] } as never);
  client.fleet.msearch.mockResolvedValue({
    responses: [{ timed_out: false, _shards: { failed: 0 }, hits: { hits: [] } }],
  } as never);
  client.get.mockResolvedValue({
    found: true,
    _source: { type: 'fence', seq_no: 2 },
  } as never);
  let now = 0;
  const io = consumptionIO({
    client,
    config,
    wake: new WakeSignal(),
    sleep: async () => {},
    stop: new AbortController().signal,
    now: () => (now += 700),
    random: () => 0.5,
    admitted: () => OWNED,
    settled: () => new Set(),
    deliver: async () => ({ outcomes: [], duration: 0 }),
  });
  const consumers = new Map([
    [C, record({ scan: scanAt(9), dirty: 'handled' })],
    [N, record({ scan: scanAt(5) })],
  ]);
  return { client, io, consumers };
};

describe('consumptionIO.read', () => {
  it('samples the checkpoint first, then the events index UUID, then cursors (no fence read)', async () => {
    const { client, io, consumers } = setup();
    expect(await io.read(consumers)).toMatchObject({
      type: 'read',
      admitted: OWNED,
      reads: { checkpoint: 10, indexUuid: 'u1' },
    });
    const order = [client.fleet.globalCheckpoints, client.indices.getSettings, client.mget].map(
      (call) => call.mock.invocationCallOrder[0]
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(client.get).not.toHaveBeenCalled();
  });

  it('reports storage_lost, not retryable, when the events index is gone', async () => {
    const { client, io, consumers } = setup();
    client.indices.getSettings.mockRejectedValue(responseError(404, 'index_not_found_exception'));
    expect(await io.read(consumers)).toMatchObject({
      type: 'storage_lost',
      reason: 'index ".kibana_pubsub_events" is missing',
    });
    client.fleet.globalCheckpoints.mockRejectedValue(
      responseError(404, 'index_not_found_exception')
    );
    expect(await io.read(consumers)).toMatchObject({
      type: 'storage_lost',
      reason: expect.any(String),
    });
  });

  it('reports storage_lost when the events alias resolves to several indices', async () => {
    const { client, io, consumers } = setup();
    const entry = { settings: { 'index.uuid': 'u1', 'index.number_of_shards': '1' } };
    client.indices.getSettings.mockResolvedValue({ a: entry, b: entry } as never);
    expect(await io.read(consumers)).toMatchObject({
      type: 'storage_lost',
      reason: '".kibana_pubsub_events" must resolve to exactly one index, not to a, b',
    });
  });

  it('reports storage_lost when the state index is gone', async () => {
    const { client, io, consumers } = setup();
    const error = { type: 'index_not_found_exception', reason: 'no such index' };
    client.mget.mockResolvedValue({ docs: [{ error }, { error }, { error }] } as never);
    expect(await io.read(consumers)).toMatchObject({
      type: 'storage_lost',
      reason: expect.stringMatching(/no such index/),
    });
  });

  it('reports retryable when Elasticsearch is unavailable', async () => {
    const { client, io, consumers } = setup();
    client.fleet.globalCheckpoints.mockRejectedValue(responseError(503, 'unavailable'));
    expect(await io.read(consumers)).toMatchObject({ type: 'retryable' });
  });

  it('reads cursors for cluster-scope keys only, and skips mget when only node scope is readable', async () => {
    const { client, io, consumers } = setup();
    const result = await io.read(consumers);
    expect(client.mget).toHaveBeenCalledWith({
      index: '.kibana_pubsub_state',
      ids: [`cursor:${C}`],
    });
    expect(result).toMatchObject({ reads: { cursors: new Map([[C, expect.anything()]]) } });

    client.mget.mockClear();
    const nodeOnly = new Map([[N, record({ scan: scanAt(5) })]]);
    expect(await io.read(nodeOnly)).toMatchObject({
      reads: { checkpoint: 10, indexUuid: 'u1', cursors: new Map() },
    });
    expect(client.mget).not.toHaveBeenCalled();
  });
});

describe('consumptionIO.search', () => {
  const sampleReads = { checkpoint: 10, indexUuid: 'u1', cursors: new Map() };
  const groups = [{ from: 4, keys: [{ id: C, topic: 'orders' }] }];

  it('searches, then reads the events index UUID and the fence after the search', async () => {
    const { client, io } = setup();
    const result = await io.search(sampleReads, groups);
    expect(result).toMatchObject({ type: 'searched', retentionFence: 2 });
    expect(client.get).toHaveBeenCalledWith(
      { index: '.kibana_pubsub_state', id: 'fence:u1' },
      { ignore: [404] }
    );
    expect(client.indices.getSettings.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.fleet.msearch.mock.invocationCallOrder[0]
    );
    expect(client.get.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.fleet.msearch.mock.invocationCallOrder[0]
    );
  });

  it('reports index_replaced when the events index UUID changed or disappeared after the search', async () => {
    const { client, io } = setup();
    client.indices.getSettings.mockResolvedValue({
      '.kibana_pubsub_events_001': {
        settings: { 'index.uuid': 'u2', 'index.number_of_shards': '1' },
      },
    } as never);
    expect(await io.search(sampleReads, groups)).toMatchObject({ type: 'index_replaced' });

    client.indices.getSettings.mockRejectedValue(responseError(404, 'index_not_found_exception'));
    expect(await io.search(sampleReads, groups)).toMatchObject({ type: 'index_replaced' });
  });

  it('reports retryable when msearch fails', async () => {
    const { client, io } = setup();
    client.fleet.msearch.mockRejectedValue(responseError(503, 'unavailable'));
    expect(await io.search(sampleReads, groups)).toMatchObject({ type: 'retryable' });
  });
});

describe('consumptionIO.commit', () => {
  it('submits due candidates and resolves with each write and duration', async () => {
    const { client, io, consumers } = setup();
    client.bulk.mockResolvedValue({
      items: [{ update: { status: 200, result: 'noop' } }],
    } as never);
    expect(await io.commit(consumers, false)).toMatchObject({
      type: 'committed',
      writes: [{ id: C, position: 9, outcome: 'noop' }],
      duration: 700,
    });
    expect(client.bulk).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when nothing is due', async () => {
    const { client, io } = setup();
    expect(await io.commit(new Map([[N, record()]]), false)).toMatchObject({
      type: 'committed',
      writes: [],
    });
    expect(client.bulk).not.toHaveBeenCalled();
  });

  it('reports retryable when bulk fails', async () => {
    const { client, io, consumers } = setup();
    client.bulk.mockRejectedValue(responseError(503, 'unavailable'));
    expect(await io.commit(consumers, false)).toMatchObject({ type: 'retryable' });
  });
});

describe('withFacts', () => {
  it('turns any thrown error into retryable, and adds the facts sampled after the action', async () => {
    const stop = new AbortController();
    const guard = withFacts(stop.signal, () => 0.25);
    expect(await guard(async () => ({ type: 'woken' } as const))).toEqual({
      type: 'woken',
      stopping: false,
      sample: 0.25,
    });
    stop.abort();
    expect(
      await guard(async () => {
        throw new Error('boom');
      })
    ).toEqual({ type: 'retryable', error: 'boom', stopping: true, sample: 0.25 });
  });
});
