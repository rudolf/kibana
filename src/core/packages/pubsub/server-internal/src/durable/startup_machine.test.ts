/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, virtualClock } from '@kbn/core-base-server-internal';
import { startupMachine, startupModel, type StartupState } from './startup_machine';

const config = { seed: 'node-1', maxAttempts: 3 };
const ok = (value?: string) => ({ ok: true as const, value });
const fail = (message: string) => ({ ok: false as const, error: new Error(message) });

describe('startupModel', () => {
  it.each<[string, StartupState, ReturnType<typeof ok> | ReturnType<typeof fail>, StartupState]>([
    [
      'storage ensured',
      { control: 'ENSURE_STORAGE', attempts: 0 },
      ok('u1'),
      { control: 'CREATE_CURSORS', attempts: 0, uuid: 'u1' },
    ],
    [
      'cursors created',
      { control: 'CREATE_CURSORS', attempts: 1, uuid: 'u1' },
      ok(),
      { control: 'TOUCH_CURSORS', attempts: 1, uuid: 'u1' },
    ],
    [
      'cursors touched',
      { control: 'TOUCH_CURSORS', attempts: 0, uuid: 'u1' },
      ok(),
      { control: 'ACTIVE', uuid: 'u1' },
    ],
    [
      'a step fails',
      { control: 'CREATE_CURSORS', attempts: 0, uuid: 'u1' },
      fail('x'),
      { control: 'CREATE_CURSORS', attempts: 1, uuid: 'u1' },
    ],
    [
      'the last attempt fails',
      { control: 'ENSURE_STORAGE', attempts: 2 },
      fail('partial'),
      { control: 'DISABLED', reason: 'partial' },
    ],
  ])('%s', (_, state, result, expected) => {
    expect(startupModel(config, state, result).state).toEqual(expected);
  });

  it('retries the failing step after a jittered backoff between 1s and 3s for the first attempt', () => {
    const step = startupModel(config, { control: 'ENSURE_STORAGE', attempts: 0 }, fail('busy'));
    expect(step.event).toEqual({ type: 'retrying', error: 'busy', delay: step.wait });
    expect(step.wait).toBeGreaterThanOrEqual(1_000);
    expect(step.wait).toBeLessThan(3_000);
  });
});

describe('startupMachine', () => {
  it('resumes at the failing step and ends ACTIVE, on virtual time', async () => {
    const clock = virtualClock();
    let failures = 1;
    const calls: string[] = [];
    const machine = startupMachine(
      {
        ensureStorage: async () => {
          calls.push('ensure');
          return 'u1';
        },
        createCursors: (uuid) => async () => {
          calls.push(`create ${uuid}`);
          if (failures-- > 0) throw new Error('busy');
        },
        touchCursors: async () => {
          calls.push('touch');
        },
      },
      config
    );
    const states: string[] = [];
    for await (const { state } of run(machine, clock)) states.push(state.control);
    expect(calls).toEqual(['ensure', 'create u1', 'create u1', 'touch']);
    expect(states).toEqual([
      'ENSURE_STORAGE',
      'CREATE_CURSORS',
      'CREATE_CURSORS',
      'TOUCH_CURSORS',
      'ACTIVE',
    ]);
    expect(clock.now()).toBeGreaterThanOrEqual(1_000);
  });

  it('ends DISABLED after the attempts run out', async () => {
    const machine = startupMachine(
      {
        ensureStorage: async () => {
          throw new Error('Pubsub storage is incomplete');
        },
        createCursors: () => async () => {},
        touchCursors: async () => {},
      },
      config
    );
    const steps = [];
    for await (const step of run(machine, virtualClock())) steps.push(step);
    expect(steps[steps.length - 1].state).toEqual({
      control: 'DISABLED',
      reason: 'Pubsub storage is incomplete',
    });
    expect(steps.filter(({ event }) => event.type === 'retrying')).toHaveLength(2);
  });
});
