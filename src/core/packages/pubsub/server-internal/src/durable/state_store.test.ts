/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { advanceCursors, ensureCursor } from './state_store';

describe('ensureCursor', () => {
  it('creates a cursor if absent and leaves an existing one untouched', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    await ensureCursor(client, { key: 'p.c:orders', uuid: 'u1', seqNo: 7 });
    expect(client.update).toHaveBeenCalledWith({
      index: '.kibana_pubsub_state',
      id: 'cursor:p.c:orders',
      require_alias: true,
      retry_on_conflict: 3,
      doc: {},
      upsert: { type: 'cursor', index_uuid: 'u1', seq_no: 7 },
    });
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
