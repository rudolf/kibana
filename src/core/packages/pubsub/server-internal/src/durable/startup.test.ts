/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, virtualClock, type ActionResult } from '@kbn/core-base-server-internal';
import { assertStartupInvariants } from './invariants_test_helpers';
import {
  startupMachine,
  startupStep,
  SUCCESSORS,
  type CreateCursorsOutcome,
  type EnsureStorageOutcome,
  type StartupIO,
  type StartupState,
} from './startup';

const MAX = 3;
const ensureState = (errorsCount = 0) =>
  ({ controlState: 'ENSURE_STORAGE', errors: errorsCount } as const);
const cursorsState = (errorsCount = 0) =>
  ({ controlState: 'CREATE_CURSORS', indexUuid: 'u1', errors: errorsCount } as const);
const start = { indexUuid: 'u1', checkpoint: 7 };
const active: StartupState = { controlState: 'ACTIVE', start };

type Outcome = EnsureStorageOutcome | CreateCursorsOutcome;
/** An outcome before the action adds its sample. */
type Bare<T> = T extends unknown ? Omit<T, 'sample'> : never;
const ok = (outcome: Bare<Outcome>, sample = 0.5): ActionResult<Outcome> => ({
  ok: true,
  value: { ...outcome, sample } as Outcome,
  completedAt: 0,
});
const rejected = (message: string): ActionResult<Outcome> => ({
  ok: false,
  error: new Error(message),
  completedAt: 0,
});
const retryable = { type: 'retryable', error: '503' } as const;
const storageReady = { type: 'storage_ready', indexUuid: 'u1' } as const;
const cursorsReady = { type: 'cursors_ready', start } as const;

/** In `state`, the action resulted in `result`: the transition, checked against the invariant. */
const transition = (
  state: ReturnType<typeof ensureState> | ReturnType<typeof cursorsState>,
  result: ActionResult<Outcome>
) => {
  const step = startupStep(state, {} as StartupIO, MAX).transition(result);
  assertStartupInvariants(step.state, MAX, state);
  return step;
};

describe('SUCCESSORS', () => {
  it('is the startup graph', () => {
    expect(SUCCESSORS).toMatchInlineSnapshot(`
      Object {
        "ACTIVE": Array [],
        "CREATE_CURSORS": Array [
          "CREATE_CURSORS",
          "ACTIVE",
          "DISABLED",
        ],
        "DISABLED": Array [],
        "ENSURE_STORAGE": Array [
          "ENSURE_STORAGE",
          "CREATE_CURSORS",
          "DISABLED",
        ],
      }
    `);
  });
});

describe('startup steps', () => {
  describe('in ENSURE_STORAGE', () => {
    it.each<
      [
        string,
        ReturnType<typeof ensureState>,
        ActionResult<Outcome>,
        Partial<StartupState>,
        string,
        number
      ]
    >([
      [
        'storage_ready → CREATE_CURSORS carrying indexUuid',
        ensureState(),
        ok(storageReady),
        cursorsState(0),
        'storageReady',
        0,
      ],
      [
        'storage_ready after transient failures → CREATE_CURSORS, keeping the attempts',
        ensureState(2),
        ok(storageReady),
        cursorsState(2),
        'storageReady',
        0,
      ],
      [
        'storage_unusable → DISABLED at once',
        ensureState(),
        ok({ type: 'storage_unusable', reason: 'has 2 shards' }),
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
        rejected('mapper_parsing_exception'),
        { controlState: 'DISABLED', reason: 'mapper_parsing_exception' },
        'disabled',
        0,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = transition(state, result);
      expect(step.state).toEqual(expectedState);
      expect(step.event.map(({ type }) => type)).toEqual([expectedEvent]);
      expect(step.wait).toBe(wait);
    });
  });

  describe('in CREATE_CURSORS', () => {
    it.each<
      [
        string,
        ReturnType<typeof cursorsState>,
        ActionResult<Outcome>,
        Partial<StartupState>,
        string,
        number
      ]
    >([
      [
        'cursors_ready → ACTIVE with StartPosition',
        cursorsState(),
        ok(cursorsReady),
        active,
        'active',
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
        rejected('security_exception'),
        { controlState: 'DISABLED', reason: 'security_exception' },
        'disabled',
        0,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = transition(state, result);
      expect(step.state).toEqual(expectedState);
      expect(step.event.map(({ type }) => type)).toEqual([expectedEvent]);
      expect(step.wait).toBe(wait);
    });
  });
});

describe('startupMachine', () => {
  const drive = async (
    storageOutcomes: Array<Bare<EnsureStorageOutcome>>,
    cursorOutcomes: Array<Bare<CreateCursorsOutcome>> = [cursorsReady]
  ) => {
    const clock = virtualClock();
    const ensureStorageFn = jest.fn(
      async () => ({ ...(storageOutcomes.shift() ?? retryable), sample: 0 } as EnsureStorageOutcome)
    );
    const createCursorsFn = jest.fn(
      async () => ({ ...(cursorOutcomes.shift() ?? retryable), sample: 0 } as CreateCursorsOutcome)
    );
    const io: StartupIO = { ensureStorage: ensureStorageFn, createCursors: createCursorsFn };
    const seen: StartupState[] = [];
    for await (const { state } of run(startupMachine(io, MAX), clock)) {
      assertStartupInvariants(state, MAX, seen[seen.length - 1]);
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
      seen: [ensureState(0), ensureState(1), ensureState(2), cursorsState(2), active],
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

  it('has one budget for the whole startup: failures before CREATE_CURSORS count there too', async () => {
    const { seen, storageAttempts, cursorAttempts } = await drive([retryable, storageReady], []);
    expect(storageAttempts).toBe(2);
    expect(cursorAttempts).toBe(MAX - 1);
    expect(seen[seen.length - 1]).toEqual({
      controlState: 'DISABLED',
      reason: `503 (after ${MAX} attempts)`,
    });
  });

  it('does not retry unusable storage', async () => {
    const lost = { type: 'storage_unusable', reason: 'incomplete' } as const;
    const { storageAttempts, cursorAttempts, seen } = await drive([lost]);
    expect(storageAttempts).toBe(1);
    expect(cursorAttempts).toBe(0);
    expect(seen[seen.length - 1]).toEqual({ controlState: 'DISABLED', reason: 'incomplete' });
  });

  it('has no action once ACTIVE or DISABLED, and rejects a result there', () => {
    const machine = startupMachine({} as StartupIO, MAX);
    expect(machine.next(active)).toBeNull();
    expect(() => machine.model(active, ok(cursorsReady))).toThrow(
      'unexpected startup result in ACTIVE'
    );
  });
});
