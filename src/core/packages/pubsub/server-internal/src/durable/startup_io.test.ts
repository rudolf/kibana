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
import { ensureStorage, readCheckpoint, type StorageOutcome } from './indices';
import type { EnsureStorageOutcome } from './startup';
import { startupIO, type StartupDeps } from './startup_io';
import { ensureCursor } from './state_store';

jest.mock('./indices', () => ({
  ...jest.requireActual('./indices'),
  ensureStorage: jest.fn(),
  readCheckpoint: jest.fn(),
}));
jest.mock('./state_store', () => ({ ensureCursor: jest.fn() }));

/** An outcome before the action adds its sample. */
type Bare<T> = T extends unknown ? Omit<T, 'sample'> : never;
const start = { indexUuid: 'u1', checkpoint: 7 };
const storageReady = { type: 'storage_ready', indexUuid: 'u1' } as const;
const cursorsReady = { type: 'cursors_ready', start } as const;

describe('startupIO', () => {
  const deps = (): StartupDeps => ({
    client: elasticsearchClientMock.createElasticsearchClient(),
    serverless: false,
    clusterKeys: ['p.c:orders'],
    random: () => 0.25,
    sleep: async () => {},
    storageGrace: 5_000,
  });
  const storage = (outcome: StorageOutcome) =>
    jest.mocked(ensureStorage).mockReset().mockResolvedValue(outcome);

  beforeEach(() => {
    storage({ type: 'ready', uuid: 'u1' });
    jest.mocked(readCheckpoint).mockReset().mockResolvedValue(7);
    jest.mocked(ensureCursor).mockReset().mockResolvedValue();
  });

  it('ensureStorage checks storage and reports indexUuid', async () => {
    const io = startupIO(deps());
    expect(await io.ensureStorage()).toEqual({ ...storageReady, sample: 0.25 });
    expect(ensureStorage).toHaveBeenCalledWith(expect.objectContaining({ grace: 5_000 }));
  });

  it('createCursors reads the checkpoint and ensures each cluster-scope cursor', async () => {
    const io = startupIO(deps());
    expect(await io.createCursors('u1')).toEqual({ ...cursorsReady, sample: 0.25 });
    expect(jest.mocked(ensureCursor).mock.calls.map(([, position]) => position)).toEqual([
      { key: 'p.c:orders', uuid: 'u1', seqNo: 7 },
    ]);
  });

  it('writes no cursor when clusterKeys is empty', async () => {
    const io = startupIO({ ...deps(), clusterKeys: [] });
    expect(await io.createCursors('u1')).toMatchObject(cursorsReady);
    expect(ensureCursor).not.toHaveBeenCalled();
  });

  it.each<[StorageOutcome, Bare<EnsureStorageOutcome>]>([
    [
      { type: 'unusable', reason: 'two indices' },
      { type: 'storage_unusable', reason: 'two indices' },
    ],
    [
      { type: 'retryable', error: '503' },
      { type: 'retryable', error: '503' },
    ],
  ])('reports storage outcome %j without touching cursors', async (outcome, expected) => {
    storage(outcome);
    const io = startupIO(deps());
    expect(await io.ensureStorage()).toEqual({ ...expected, sample: 0.25 });
    expect(ensureCursor).not.toHaveBeenCalled();
  });

  it('reports retryable on a transient cursor failure and throws anything else', async () => {
    const transient = new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({ statusCode: 503 })
    );
    jest.mocked(ensureCursor).mockRejectedValueOnce(transient);
    const io = startupIO(deps());
    expect(await io.createCursors('u1')).toMatchObject({ type: 'retryable' });

    const fatal = new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({
        statusCode: 400,
        body: { error: { type: 'mapper_parsing_exception' } },
      })
    );
    jest.mocked(ensureCursor).mockRejectedValueOnce(fatal);
    await expect(io.createCursors('u1')).rejects.toThrow();
  });
});
