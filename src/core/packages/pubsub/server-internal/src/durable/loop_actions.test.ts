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
import { loopActions } from './loop_actions';
import { C, config, N, OWNED, record, scanAt } from './loop_test_helpers';
import { WakeSignal } from './wake_signal';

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
  client.mget.mockResolvedValue({
    docs: [found(4)],
  } as never);
  client.fleet.msearch.mockResolvedValue({
    responses: [{ timed_out: false, _shards: { failed: 0 }, hits: { hits: [] } }],
  } as never);
  client.get.mockResolvedValue({
    found: true,
    _source: { type: 'fence', seq_no: 2 },
  } as never);
  let now = 0;
  const actions = loopActions({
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
  const keys = new Map([
    [C, record({ scan: scanAt(9), dirty: 'handled' })],
    [N, record({ scan: scanAt(5) })],
  ]);
  return { client, actions, keys };
};

describe('loopActions.read', () => {
  it('samples the checkpoint first, then the events index UUID, then cursors (no fence read)', async () => {
    const { client, actions, keys } = setup();
    expect(await actions.read(keys)()).toMatchObject({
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

  it('reports lost storage instead of failing when the events index is gone', async () => {
    const { client, actions, keys } = setup();
    client.indices.getSettings.mockRejectedValue(responseError(404, 'index_not_found_exception'));
    expect(await actions.read(keys)()).toMatchObject({
      type: 'read',
      storageLost: 'index ".kibana_pubsub_events" is missing',
    });
    client.fleet.globalCheckpoints.mockRejectedValue(
      responseError(404, 'index_not_found_exception')
    );
    expect(await actions.read(keys)()).toMatchObject({
      type: 'read',
      storageLost: expect.any(String),
    });
  });

  it('reports lost storage when the events alias resolves to several indices', async () => {
    const { client, actions, keys } = setup();
    const entry = { settings: { 'index.uuid': 'u1', 'index.number_of_shards': '1' } };
    client.indices.getSettings.mockResolvedValue({ a: entry, b: entry } as never);
    expect(await actions.read(keys)()).toMatchObject({
      type: 'read',
      storageLost: '".kibana_pubsub_events" must resolve to exactly one index, not to a, b',
    });
  });

  it('reports lost storage when the state index is gone', async () => {
    const { client, actions, keys } = setup();
    const error = { type: 'index_not_found_exception', reason: 'no such index' };
    client.mget.mockResolvedValue({ docs: [{ error }, { error }, { error }] } as never);
    expect(await actions.read(keys)()).toMatchObject({
      type: 'read',
      storageLost: expect.stringMatching(/no such index/),
    });
  });

  it('fails, to be retried, when Elasticsearch is only unavailable', async () => {
    const { client, actions, keys } = setup();
    client.fleet.globalCheckpoints.mockRejectedValue(responseError(503, 'unavailable'));
    expect(await actions.read(keys)()).toMatchObject({ type: 'failed' });
  });
});

describe('loopActions.read, node scope', () => {
  it('reads cursors for cluster-scope keys only, without the fence', async () => {
    const { client, actions, keys } = setup();
    const result = await actions.read(keys)();
    expect(client.mget).toHaveBeenCalledWith({
      index: '.kibana_pubsub_state',
      ids: [`cursor:${C}`],
    });
    expect(result).toMatchObject({ reads: { cursors: new Map([[C, expect.anything()]]) } });
  });

  it('reads the checkpoint and events index UUID without calling mget when only node scope is readable', async () => {
    const { client, actions } = setup();
    const keys = new Map([[N, record({ scan: scanAt(5) })]]);
    expect(await actions.read(keys)()).toMatchObject({
      reads: { checkpoint: 10, indexUuid: 'u1', cursors: new Map() },
    });
    expect(client.mget).not.toHaveBeenCalled();
  });
});

describe('loopActions.search', () => {
  it('searches, then reads the events index UUID and the fence after the search', async () => {
    const { client, actions } = setup();
    const result = await actions.search({ checkpoint: 10, indexUuid: 'u1', cursors: new Map() }, [
      { from: 4, keys: [{ id: C, topic: 'orders' }] },
    ])();
    expect(result).toMatchObject({
      type: 'searched',
      indexUuidAfter: 'u1',
      retentionFence: 2,
    });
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
});

describe('loopActions.commit', () => {
  it('submits the due candidates and resolves with each write and the time it took', async () => {
    const { client, actions, keys } = setup();
    client.bulk.mockResolvedValue({
      items: [{ update: { status: 200, result: 'noop' } }],
    } as never);
    expect(await actions.commit(keys, false)()).toMatchObject({
      type: 'committed',
      writes: [{ id: C, position: 9, outcome: 'noop' }],
      duration: 700,
    });
    expect(client.bulk).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when nothing is due', async () => {
    const { client, actions } = setup();
    expect(await actions.commit(new Map([[N, record()]]), false)()).toMatchObject({ writes: [] });
    expect(client.bulk).not.toHaveBeenCalled();
  });
});
