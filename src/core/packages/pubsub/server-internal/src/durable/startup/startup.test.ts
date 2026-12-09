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
import { ensureStorage, readCheckpoint, type StorageOutcome } from '../indices';
import { ensureCursor } from '../state_store';
import { startupActions, type StartupDeps } from './actions';
import { startupMachine, startupModel } from './model';
import type { StartupActions } from './next';
import type { StartupOutcome, StartupResult, StartupState } from './state';

jest.mock('../indices', () => ({
  ...jest.requireActual('../indices'),
  ensureStorage: jest.fn(),
  readCheckpoint: jest.fn(),
}));
jest.mock('../state_store', () => ({ ensureCursor: jest.fn() }));

const MAX = 3;
const ensureState = (errorsCount = 0): StartupState => ({
  controlState: 'ENSURE_STORAGE',
  errors: errorsCount,
});
const cursorsState = (errorsCount = 0): StartupState => ({
  controlState: 'CREATE_CURSORS',
  indexUuid: 'u1',
  errors: errorsCount,
});
const start = { indexUuid: 'u1', checkpoint: 7 };
const active: StartupState = { controlState: 'ACTIVE', start };

const ok = (outcome: StartupOutcome, sample = 0.5): ActionResult<StartupResult> => ({
  ok: true,
  value: { outcome, sample },
  completedAt: 0,
});
const retryable = { type: 'retryable', error: '503' } as const;
const storageReady = { type: 'ready', indexUuid: 'u1' } as const;
const cursorsReady = { type: 'ready', start } as const;

describe('startupModel', () => {
  describe('in ENSURE_STORAGE', () => {
    it.each<
      [string, StartupState, ActionResult<StartupResult>, Partial<StartupState>, string, number]
    >([
      [
        'ready → CREATE_CURSORS carrying indexUuid',
        ensureState(),
        ok(storageReady),
        cursorsState(0),
        'storageReady',
        0,
      ],
      [
        'ready after transient failures → CREATE_CURSORS (errors reset)',
        ensureState(2),
        ok(storageReady),
        cursorsState(0),
        'storageReady',
        0,
      ],
      [
        'unusable → DISABLED at once',
        ensureState(),
        ok({ type: 'unusable', reason: 'has 2 shards' }),
        { controlState: 'DISABLED', reason: 'has 2 shards' },
        'disabled',
        0,
      ],
      [
        'first retryable → ENSURE_STORAGE after 1s + jitter(2s)',
        ensureState(),
        ok(retryable, 0.5),
        ensureState(1),
        'retrying',
        1_000 + 1_000,
      ],
      [
        'second retryable → jitter window doubles',
        ensureState(1),
        ok(retryable, 0.5),
        ensureState(2),
        'retrying',
        1_000 + 2_000,
      ],
      [
        'last retryable → DISABLED',
        ensureState(MAX - 1),
        ok(retryable),
        { controlState: 'DISABLED', reason: '503 (after 3 attempts)' },
        'disabled',
        0,
      ],
      [
        'rejected action → DISABLED at once',
        ensureState(),
        { ok: false, error: new Error('mapper_parsing_exception'), completedAt: 0 },
        { controlState: 'DISABLED', reason: 'mapper_parsing_exception' },
        'disabled',
        0,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = startupModel(MAX, state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.type).toBe(expectedEvent);
      expect(step.wait).toBe(wait);
    });
  });

  describe('in CREATE_CURSORS', () => {
    it.each<
      [string, StartupState, ActionResult<StartupResult>, Partial<StartupState>, string, number]
    >([
      ['ready → ACTIVE with StartPosition', cursorsState(), ok(cursorsReady), active, 'active', 0],
      [
        'unusable → DISABLED at once',
        cursorsState(),
        ok({ type: 'unusable', reason: 'index gone' }),
        { controlState: 'DISABLED', reason: 'index gone' },
        'disabled',
        0,
      ],
      [
        'retryable → CREATE_CURSORS with backoff',
        cursorsState(),
        ok(retryable, 0.5),
        cursorsState(1),
        'retrying',
        1_000 + 1_000,
      ],
      [
        'last retryable → DISABLED',
        cursorsState(MAX - 1),
        ok(retryable),
        { controlState: 'DISABLED', reason: '503 (after 3 attempts)' },
        'disabled',
        0,
      ],
      [
        'rejected action → DISABLED at once',
        cursorsState(),
        { ok: false, error: new Error('security_exception'), completedAt: 0 },
        { controlState: 'DISABLED', reason: 'security_exception' },
        'disabled',
        0,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = startupModel(MAX, state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.type).toBe(expectedEvent);
      expect(step.wait).toBe(wait);
    });
  });

  it('rejects results in terminal control states', () => {
    expect(() => startupModel(MAX, active, ok(cursorsReady))).toThrow(
      'unexpected startup result in ACTIVE'
    );
    expect(() =>
      startupModel(MAX, { controlState: 'DISABLED', reason: 'x' }, ok(storageReady))
    ).toThrow('unexpected startup result in DISABLED');
  });
});

describe('startupMachine', () => {
  const drive = async (
    storageOutcomes: StartupOutcome[],
    cursorOutcomes: StartupOutcome[] = [cursorsReady]
  ) => {
    const clock = virtualClock();
    const ensureStorageFn = jest.fn(async () => ({
      outcome: storageOutcomes.shift() ?? retryable,
      sample: 0,
    }));
    const createCursorsFn = jest.fn(async () => ({
      outcome: cursorOutcomes.shift() ?? retryable,
      sample: 0,
    }));
    const actions: StartupActions = {
      ensureStorage: () => ensureStorageFn,
      createCursors: () => createCursorsFn,
    };
    const seen: StartupState[] = [];
    for await (const { state } of run(startupMachine(actions, MAX), clock)) {
      seen.push(state);
    }
    return {
      seen,
      storageAttempts: ensureStorageFn.mock.calls.length,
      cursorAttempts: createCursorsFn.mock.calls.length,
      elapsed: clock.now(),
    };
  };

  it('retries transient failures, creates cursors, and ends ACTIVE', async () => {
    expect(await drive([retryable, retryable, storageReady], [cursorsReady])).toEqual({
      seen: [ensureState(0), ensureState(1), ensureState(2), cursorsState(0), active],
      storageAttempts: 3,
      cursorAttempts: 1,
      elapsed: 2_000,
    });
  });

  it('is bounded: DISABLED after maxAttempts while Elasticsearch keeps failing', async () => {
    const { seen, storageAttempts, cursorAttempts } = await drive([]);
    expect(storageAttempts).toBe(MAX);
    expect(cursorAttempts).toBe(0);
    expect(seen[seen.length - 1]).toMatchObject({ controlState: 'DISABLED' });
  });

  it('does not retry unusable storage', async () => {
    const lost = { type: 'unusable', reason: 'incomplete' } as const;
    const { storageAttempts, cursorAttempts, seen } = await drive([lost]);
    expect(storageAttempts).toBe(1);
    expect(cursorAttempts).toBe(0);
    expect(seen[seen.length - 1]).toEqual({ controlState: 'DISABLED', reason: 'incomplete' });
  });
});

describe('startupActions', () => {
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
    const actions = startupActions(deps());
    expect(await actions.ensureStorage()()).toEqual({ outcome: storageReady, sample: 0.25 });
    expect(ensureStorage).toHaveBeenCalledWith(expect.objectContaining({ grace: 5_000 }));
  });

  it('createCursors reads the checkpoint and ensures each cluster-scope cursor', async () => {
    const actions = startupActions(deps());
    expect(await actions.createCursors('u1')()).toEqual({ outcome: cursorsReady, sample: 0.25 });
    expect(jest.mocked(ensureCursor).mock.calls.map(([, position]) => position)).toEqual([
      { key: 'p.c:orders', uuid: 'u1', seqNo: 7 },
    ]);
  });

  it('writes no cursor when clusterKeys is empty', async () => {
    const actions = startupActions({ ...deps(), clusterKeys: [] });
    expect(await actions.createCursors('u1')()).toMatchObject({ outcome: cursorsReady });
    expect(ensureCursor).not.toHaveBeenCalled();
  });

  it.each<StorageOutcome>([
    { type: 'unusable', reason: 'two indices' },
    { type: 'retryable', error: '503' },
  ])('propagates storage outcome %j without touching cursors', async (outcome) => {
    storage(outcome);
    const actions = startupActions(deps());
    expect(await actions.ensureStorage()()).toEqual({ outcome, sample: 0.25 });
    expect(ensureCursor).not.toHaveBeenCalled();
  });

  it('reports retryable on transient cursor failure and rethrows non-retryable errors', async () => {
    const transient = new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({ statusCode: 503 })
    );
    jest.mocked(ensureCursor).mockRejectedValueOnce(transient);
    const actions = startupActions(deps());
    expect(await actions.createCursors('u1')()).toMatchObject({
      outcome: { type: 'retryable' },
    });

    const fatal = new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({
        statusCode: 400,
        body: { error: { type: 'mapper_parsing_exception' } },
      })
    );
    jest.mocked(ensureCursor).mockRejectedValueOnce(fatal);
    await expect(actions.createCursors('u1')()).rejects.toThrow();
  });
});
