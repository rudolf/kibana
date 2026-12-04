/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { errors } from '@elastic/elasticsearch';
import { run, virtualClock, type ActionResult } from '@kbn/core-base-server-internal';
import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { ensureStorage, readCheckpoint, type StorageOutcome } from './indices';
import {
  startupAction,
  startupMachine,
  startupModel,
  type StartupDeps,
  type StartupResult,
  type StartupState,
} from './startup';
import { ensureCursor } from './state_store';

jest.mock('./indices', () => ({
  ...jest.requireActual('./indices'),
  ensureStorage: jest.fn(),
  readCheckpoint: jest.fn(),
}));
jest.mock('./state_store', () => ({ ensureCursor: jest.fn() }));

const MAX = 3;
const starting = (failures = 0): StartupState => ({ type: 'STARTING', failures });
const ok = (outcome: StartupResult['outcome'], sample = 0.5): ActionResult<StartupResult> => ({
  ok: true,
  value: { outcome, sample },
  completedAt: 0,
});
const retryable = { type: 'retryable', error: '503' } as const;

describe('startupModel', () => {
  it.each<[string, StartupState, ActionResult<StartupResult>, Partial<StartupState>, number]>([
    ['ready → ACTIVE', starting(), ok({ type: 'ready' }), { type: 'ACTIVE' }, 0],
    ['ready after failures → ACTIVE', starting(2), ok({ type: 'ready' }), { type: 'ACTIVE' }, 0],
    [
      'incomplete storage → DISABLED at once',
      starting(),
      ok({ type: 'storage_incomplete', events: 'missing', state: 'alias' }),
      { type: 'DISABLED' },
      0,
    ],
    [
      'an events alias that is not one log → DISABLED at once',
      starting(),
      ok({ type: 'storage_invalid', reason: 'must resolve to exactly one index' }),
      { type: 'DISABLED', reason: expect.stringContaining('must resolve to exactly one index') },
      0,
    ],
    [
      'wrong shard count → DISABLED at once',
      starting(),
      ok({ type: 'wrong_shard_count', shards: 2 }),
      { type: 'DISABLED', reason: expect.stringContaining('has 2 shards') },
      0,
    ],
    [
      'a transient failure → STARTING again after 1s plus full jitter over 2s',
      starting(),
      ok(retryable, 0.5),
      starting(1),
      1_000 + 1_000,
    ],
    [
      'a second transient failure → the jitter window doubles',
      starting(1),
      ok(retryable, 0.5),
      starting(2),
      1_000 + 2_000,
    ],
    [
      'the last transient failure → DISABLED',
      starting(MAX - 1),
      ok(retryable),
      { type: 'DISABLED', reason: '503 (after 3 attempts)' },
      0,
    ],
    [
      'an unexpected error → DISABLED at once, not retried',
      starting(),
      { ok: false, error: new Error('mapper_parsing_exception'), completedAt: 0 },
      { type: 'DISABLED', reason: 'mapper_parsing_exception' },
      0,
    ],
  ])('%s', (_, state, result, expected, wait) => {
    const step = startupModel(MAX, state, result);
    expect(step.state).toMatchObject(expected);
    expect(step.wait).toBe(wait);
  });

  it('names what an operator must do about incomplete storage', () => {
    const outcome = { type: 'storage_incomplete', events: 'alias', state: 'invalid' } as const;
    expect(startupModel(MAX, starting(), ok(outcome)).event).toEqual({
      type: 'disabled',
      reason:
        'Pubsub storage is incomplete (events: alias, state: invalid). Restore both ' +
        '".kibana-pubsub-events" and ".kibana-pubsub-state" or delete both; ' +
        'durable pub/sub is disabled on this node.',
    });
  });

  it('rejects a result once startup has ended', () => {
    expect(() => startupModel(MAX, { type: 'ACTIVE' }, ok({ type: 'ready' }))).toThrow(
      'unexpected startup result in ACTIVE'
    );
  });
});

describe('startupMachine', () => {
  const states = async (outcomes: Array<StartupResult['outcome']>) => {
    const clock = virtualClock();
    const action = jest.fn(async () => ({ outcome: outcomes.shift() ?? retryable, sample: 0 }));
    const seen: StartupState[] = [];
    for await (const { state } of run(startupMachine(action, MAX), clock)) seen.push(state);
    return { seen, attempts: action.mock.calls.length, elapsed: clock.now() };
  };

  it('retries transient failures and ends ACTIVE, acting no further', async () => {
    expect(await states([retryable, retryable, { type: 'ready' }])).toEqual({
      seen: [starting(), starting(1), starting(2), { type: 'ACTIVE' }],
      attempts: 3,
      elapsed: 2_000,
    });
  });

  it('is bounded: DISABLED after the attempts while Elasticsearch keeps failing', async () => {
    const { seen, attempts } = await states([]);
    expect(attempts).toBe(MAX);
    expect(seen[seen.length - 1]).toMatchObject({ type: 'DISABLED' });
  });

  it('does not retry incomplete storage', async () => {
    const lost = { type: 'storage_incomplete', events: 'missing', state: 'alias' } as const;
    expect((await states([lost])).attempts).toBe(1);
  });
});

describe('startupAction', () => {
  const deps = (): StartupDeps => ({
    client: elasticsearchClientMock.createElasticsearchClient(),
    serverless: false,
    clusterKeys: ['p.c:orders'],
    nodeKeys: ['p.n:orders:me'],
    node: 'me',
    wall: () => 0,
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

  it('ensures the storage, then every cursor at the checkpoint; node-scope ones are touched', async () => {
    expect(await startupAction(deps())()).toEqual({ outcome: { type: 'ready' }, sample: 0.25 });
    expect(ensureStorage).toHaveBeenCalledWith(expect.objectContaining({ grace: 5_000 }));
    expect(jest.mocked(ensureCursor).mock.calls.map(([, position]) => position)).toEqual([
      { key: 'p.c:orders', uuid: 'u1', seqNo: 7 },
      {
        key: 'p.n:orders:me',
        node: 'me',
        uuid: 'u1',
        seqNo: 7,
        touchedAt: '1970-01-01T00:00:00.000Z',
      },
    ]);
  });

  it.each<StorageOutcome>([
    { type: 'storage_incomplete', events: 'missing', state: 'alias' },
    { type: 'storage_invalid', reason: 'two indices' },
    { type: 'wrong_shard_count', shards: 3 },
    { type: 'retryable', error: '503' },
  ])('reports $type from the storage without writing cursors', async (outcome) => {
    storage(outcome);
    expect((await startupAction(deps())()).outcome).toEqual(outcome);
    expect(ensureCursor).not.toHaveBeenCalled();
  });

  it('reports a transient cursor failure as retryable and rejects on any other', async () => {
    const responseError = (statusCode: number) =>
      new errors.ResponseError(elasticsearchClientMock.createApiResponse({ statusCode, body: {} }));
    jest.mocked(ensureCursor).mockRejectedValueOnce(responseError(429));
    expect((await startupAction(deps())()).outcome).toMatchObject({ type: 'retryable' });
    jest.mocked(ensureCursor).mockRejectedValueOnce(responseError(400));
    await expect(startupAction(deps())()).rejects.toThrow();
  });
});
