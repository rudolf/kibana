/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { loggerMock } from '@kbn/logging-mocks';
import { runCleanup } from './cleanup';
import type { Clock } from './constants';

const NOW = Date.parse('2026-01-10T00:00:00Z');
const DAY = 24 * 3600_000;
const clock: Clock = { monotonic: () => 0, wall: () => NOW, random: () => 0 };

const setup = (acceptedAt: string[], uuids = ['u1', 'u1']) => {
  const client = elasticsearchClientMock.createElasticsearchClient();
  uuids.forEach((uuid) =>
    client.indices.getSettings.mockResolvedValueOnce({
      '.kibana-pubsub-events': {
        settings: { 'index.uuid': uuid, 'index.number_of_shards': '1' },
      },
    } as never)
  );
  client.fleet.globalCheckpoints.mockResolvedValue({
    global_checkpoints: [acceptedAt.length - 1],
    timed_out: false,
  });
  client.fleet.search.mockResolvedValue({
    timed_out: false,
    _shards: { failed: 0 },
    hits: {
      hits: acceptedAt.map((at, i) => ({
        _id: `id${i}`,
        _seq_no: i,
        _primary_term: 1,
        _source: { accepted_at: at },
      })),
    },
  } as never);
  client.bulk.mockResolvedValue({ items: [] } as never);
  return client;
};

const run = (client: ReturnType<typeof setup>) =>
  runCleanup({ client, logger: loggerMock.create(), clock, retention: 7 * DAY, budget: 1_000 });

const iso = (ms: number) => new Date(ms).toISOString();

describe('runCleanup', () => {
  it('raises the fence over the expired prefix before deleting exactly those versions', async () => {
    const old = iso(NOW - 8 * DAY);
    const client = setup([old, old, iso(NOW), old, iso(NOW + 30 * DAY)]);
    await expect(run(client)).resolves.toBe(2);

    expect(client.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'fence:u1',
        script: expect.objectContaining({ params: { seq_no: 1 } }),
      })
    );
    expect(client.update.mock.invocationCallOrder[0]).toBeLessThan(
      client.bulk.mock.invocationCallOrder[0]
    );
    expect(client.bulk).toHaveBeenCalledWith({
      operations: [0, 1].map((i) => ({
        delete: {
          _index: '.kibana-pubsub-events',
          _id: `id${i}`,
          if_seq_no: i,
          if_primary_term: 1,
        },
      })),
    });
  });

  it('treats a future-dated head as now, so it is not deleted', async () => {
    const client = setup([iso(NOW + 30 * DAY), iso(NOW - 8 * DAY)]);
    await expect(run(client)).resolves.toBe(0);
    expect(client.update).not.toHaveBeenCalled();
    expect(client.bulk).not.toHaveBeenCalled();
  });

  it('does not delete when the log was replaced after the fence was written', async () => {
    const client = setup([iso(NOW - 8 * DAY)], ['u1', 'u2']);
    await expect(run(client)).resolves.toBe(0);
    expect(client.update).toHaveBeenCalled();
    expect(client.bulk).not.toHaveBeenCalled();
  });
});
