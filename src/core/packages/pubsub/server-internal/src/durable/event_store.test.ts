/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { dataHash, eventDocId, storeEvent } from './event_store';

const conflict = { meta: { statusCode: 409 } };
const input = {
  topic: 'orders',
  publisher: 'test',
  id: 'x',
  serializedData: '{"b":1,"a":[1,{"d":2,"c":3}]}',
  acceptedAt: '2026-01-01T00:00:00.000Z',
};

describe('event store', () => {
  it('pins the doc id wire format and hashes data independently of key order', () => {
    expect(eventDocId('orders', 'test', 'x')).toBe(
      '22eb553a04b77a2132e67dcd0c5d12c9f1a13ff295830a6fb507b8062be1e9cd'
    );
    expect(dataHash('{"a":[1,{"c":3,"d":2}],"b":1}')).toBe(dataHash(input.serializedData));
    expect(dataHash('{"a":[{"c":3,"d":2},1],"b":1}')).not.toBe(dataHash(input.serializedData));
  });

  it('creates the event document', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    await expect(storeEvent(client, input)).resolves.toEqual({
      acceptedAt: input.acceptedAt,
      duplicate: false,
    });
    expect(client.create).toHaveBeenCalledWith({
      index: '.kibana_pubsub_events',
      id: eventDocId('orders', 'test', 'x'),
      document: expect.objectContaining({ event_id: 'x', data_json: input.serializedData }),
      require_alias: true,
    });
  });

  it('resolves a duplicate with the original acceptedAt and rejects different data', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.create.mockRejectedValue(conflict);
    client.get.mockResolvedValueOnce({
      found: true,
      _source: { accepted_at: 'original', data_hash: dataHash(input.serializedData) },
    } as never);
    await expect(storeEvent(client, input)).resolves.toEqual({
      acceptedAt: 'original',
      duplicate: true,
    });

    client.get.mockResolvedValueOnce({
      found: true,
      _source: { accepted_at: 'original', data_hash: 'other' },
    } as never);
    await expect(storeEvent(client, input)).rejects.toThrow(/different data/);
  });

  it('retries the create once if cleanup deleted the conflicting document', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.create.mockRejectedValueOnce(conflict).mockResolvedValueOnce({} as never);
    client.get.mockResolvedValueOnce({ found: false } as never);
    await expect(storeEvent(client, input)).resolves.toEqual({
      acceptedAt: input.acceptedAt,
      duplicate: false,
    });
    expect(client.create).toHaveBeenCalledTimes(2);
  });

  it('rejects on other errors', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.create.mockRejectedValue({ meta: { statusCode: 503 } });
    await expect(storeEvent(client, input)).rejects.toEqual({ meta: { statusCode: 503 } });
  });
});
