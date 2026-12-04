/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { advanceCursors, ensureCursor, touchCursors } from './state_store';

describe('ensureCursor', () => {
  it('creates a cluster-scope cursor if absent and leaves an existing one untouched', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    await ensureCursor(client, { key: 'p.c:orders', uuid: 'u1', seqNo: 7 });
    expect(client.update).toHaveBeenCalledWith({
      index: '.kibana-pubsub-state',
      id: 'cursor:p.c:orders',
      require_alias: true,
      retry_on_conflict: 3,
      doc: {},
      upsert: { type: 'cursor', index_uuid: 'u1', seq_no: 7 },
    });
  });

  it('creates or touches a node-scope cursor in one write', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    const touchedAt = '2026-01-01T00:00:00.000Z';
    await ensureCursor(client, {
      key: 'p.n:orders:me',
      node: 'me',
      uuid: 'u1',
      seqNo: 7,
      touchedAt,
    });
    expect(client.update).toHaveBeenCalledTimes(1);
    expect(client.update).toHaveBeenCalledWith(
      expect.objectContaining({
        doc: { touched_at: touchedAt },
        upsert: { type: 'cursor', node: 'me', index_uuid: 'u1', seq_no: 7, touched_at: touchedAt },
      })
    );
  });
});

describe('advanceCursors', () => {
  it('resolves with what each write did: a bulk is not one write', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.bulk.mockResolvedValue({
      items: [
        { update: { status: 200, result: 'updated' } },
        { update: { status: 200, result: 'noop' } },
        { update: { status: 429, error: { type: 'rejected', reason: 'too many requests' } } },
      ],
    } as never);
    const position = (key: string) => ({ key, uuid: 'u1', seqNo: 7 });
    expect(await advanceCursors(client, ['a', 'b', 'c', 'd'].map(position))).toEqual([
      { outcome: 'updated' },
      { outcome: 'noop' },
      { outcome: 'failed', error: 'too many requests' },
      { outcome: 'failed', error: 'missing response' },
    ]);
    expect(await advanceCursors(client, [])).toEqual([]);
    expect(client.bulk).toHaveBeenCalledTimes(1);
  });
});

describe('touchCursors', () => {
  const keys = ['p.n:orders:me', 'p.m:orders:me'];

  it('touches every cursor in one request', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.bulk.mockResolvedValue({ items: [{ update: {} }, { update: {} }] } as never);
    await touchCursors(client, keys, 'now');
    expect(client.bulk).toHaveBeenCalledTimes(1);
    await touchCursors(client, [], 'now');
    expect(client.bulk).toHaveBeenCalledTimes(1);
  });

  it('rejects naming the cursors it could not touch', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    const error = { type: 'document_missing_exception', reason: 'document missing' };
    client.bulk.mockResolvedValue({
      items: [{ update: {} }, { update: { status: 404, error } }],
    } as never);
    await expect(touchCursors(client, keys, 'now')).rejects.toThrow(
      'could not touch "p.m:orders:me" (document missing)'
    );
  });
});
