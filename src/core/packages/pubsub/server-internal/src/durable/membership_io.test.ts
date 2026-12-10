/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { membershipIO, type NodeDocVersion } from './membership_io';

const WALL = Date.parse('2026-01-01T00:00:00Z');

describe('membershipIO', () => {
  const view = (overrides: object = {}) => ({
    took: 1,
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0, skipped: 0 },
    hits: { total: { value: 0, relation: 'eq' as const }, hits: [] },
    ...overrides,
  });
  const setup = (response: object) => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.search.mockResolvedValue(response as never);
    client.index.mockResolvedValue({ _seq_no: 3, _primary_term: 1 } as never);
    const acks: Array<NodeDocVersion | undefined> = [];
    const io = membershipIO({
      client,
      kibanaUuid: 'me',
      kibanaVersion: '9.7.0',
      advertised: () => ['__cleanup', 'k'],
      wall: () => WALL,
      onAck: (version) => acks.push(version),
    });
    return { client, io, acks };
  };
  const keysSent = (client: ReturnType<typeof setup>['client']) =>
    (client.index.mock.calls[0][0] as { document: { keys: string[] } }).document.keys;

  it.each([
    ['timed out', view({ timed_out: true })],
    ['with a failed shard', view({ _shards: { total: 1, successful: 0, failed: 1, skipped: 0 } })],
    ['truncated', view({ hits: { total: { value: 1, relation: 'eq' }, hits: [] } })],
  ])('fails a view read %s', async (_, response) => {
    const { io } = setup(response);
    await expect(io.readView()).rejects.toThrow('incomplete membership view');
  });

  it('reads the view with the wall time it was read at', async () => {
    const { io } = setup(view());
    expect(await io.readView()).toEqual({ type: 'view_read', wall: WALL, docs: [] });
  });

  it('advertises nothing before a first view, its keys after; reports each acknowledged version', async () => {
    const { client, io, acks } = setup(view());
    expect(await io.heartbeat(false)).toEqual({ type: 'heartbeat_acked', advertised: false });
    expect(keysSent(client)).toEqual([]);
    client.index.mockClear();
    expect(await io.heartbeat(true)).toEqual({ type: 'heartbeat_acked', advertised: true });
    expect(keysSent(client)).toEqual(['__cleanup', 'k']);
    expect(acks).toEqual([
      { seqNo: 3, primaryTerm: 1 },
      { seqNo: 3, primaryTerm: 1 },
    ]);
  });

  it('aborts a view read with the machine, but never a heartbeat already sent', async () => {
    const { client, io, acks } = setup(view());
    const stop = new AbortController();
    await io.readView(stop.signal);
    expect(client.search.mock.calls[0][1]).toEqual({ signal: stop.signal });
    stop.abort();
    expect(await io.heartbeat(true)).toMatchObject({ type: 'heartbeat_acked' });
    expect(client.index.mock.calls[0]).toHaveLength(1);
    expect(acks).toEqual([{ seqNo: 3, primaryTerm: 1 }]);
  });

  it('fails a heartbeat without an ack', async () => {
    const { client, io, acks } = setup(view());
    client.index.mockRejectedValue(new Error('429'));
    await expect(io.heartbeat(true)).rejects.toThrow('429');
    expect(acks).toEqual([]);
  });
});
