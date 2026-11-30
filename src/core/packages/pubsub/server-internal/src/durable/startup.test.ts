/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { ensureIndices, readCheckpoint } from './indices';
import { startup, type StartupDeps } from './startup';
import { createCursor, touchCursors } from './state_store';

jest.mock('./indices', () => ({ ensureIndices: jest.fn(), readCheckpoint: jest.fn() }));
jest.mock('./state_store', () => ({ createCursor: jest.fn(), touchCursors: jest.fn() }));

const deps = (overrides: Partial<StartupDeps> = {}): StartupDeps => ({
  client: elasticsearchClientMock.createElasticsearchClient(),
  serverless: false,
  clusterKeys: ['p.c:orders'],
  nodeKeys: ['p.n:orders:me'],
  node: 'me',
  wall: () => 0,
  random: () => 0.5,
  sleep: async () => {},
  signal: new AbortController().signal,
  attempts: 3,
  ...overrides,
});

describe('startup', () => {
  beforeEach(() => {
    jest.mocked(ensureIndices).mockReset().mockResolvedValue({ uuid: 'u1', shards: 1 });
    jest.mocked(readCheckpoint).mockReset().mockResolvedValue(7);
    jest.mocked(createCursor).mockReset().mockResolvedValue(true);
    jest.mocked(touchCursors).mockReset().mockResolvedValue();
  });

  it('creates cursors at the checkpoint, touches node-scope ones, and is ACTIVE', async () => {
    expect(await startup(deps())).toEqual({ type: 'ACTIVE' });
    expect(jest.mocked(createCursor).mock.calls.map(([, position]) => position)).toEqual([
      { key: 'p.c:orders', uuid: 'u1', seqNo: 7 },
      {
        key: 'p.n:orders:me',
        node: 'me',
        uuid: 'u1',
        seqNo: 7,
        touchedAt: '1970-01-01T00:00:00.000Z',
      },
    ]);
    expect(touchCursors).toHaveBeenCalledWith(
      expect.anything(),
      ['p.n:orders:me'],
      '1970-01-01T00:00:00.000Z'
    );
  });

  it('retries a failed attempt from the start', async () => {
    jest.mocked(readCheckpoint).mockRejectedValueOnce(new Error('503'));
    const sleep = jest.fn(async () => {});
    expect(await startup(deps({ sleep }))).toEqual({ type: 'ACTIVE' });
    expect(ensureIndices).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000 + 1_000, expect.anything());
  });

  it('is DISABLED with the last error after the attempts, or at once when stopping', async () => {
    jest.mocked(ensureIndices).mockRejectedValue(new Error('storage is incomplete'));
    expect(await startup(deps())).toEqual({ type: 'DISABLED', reason: 'storage is incomplete' });
    expect(ensureIndices).toHaveBeenCalledTimes(3);
    const stopped = new AbortController();
    stopped.abort();
    expect(await startup(deps({ signal: stopped.signal }))).toMatchObject({ type: 'DISABLED' });
    expect(ensureIndices).toHaveBeenCalledTimes(4);
  });
});
