/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, take, virtualClock } from '@kbn/core-base-server-internal';
import { backoffDelay, DEFAULT_TIMINGS } from './constants';
import type { StoredEvent } from './event_store';
import {
  initialKeyState,
  keyMachine,
  keyModel,
  type KeyControl,
  type KeyEvent,
  type KeyResult,
  type KeyState,
} from './key_machine';

const timings = DEFAULT_TIMINGS;
const config = { seed: 'me\np.c:orders', timings };
const delay1 = backoffDelay(config.seed, 1, timings.retryBase, timings.retryCap);

const events = (...seqNos: number[]): StoredEvent[] =>
  seqNos.map((seqNo) => ({
    seqNo,
    topic: 'orders',
    publisher: 'p',
    id: `e${seqNo}`,
    acceptedAt: 'at',
    serializedData: '{}',
  }));
const lost = { reason: 'retention', fromSeqNo: 3, toSeqNo: 9 } as const;
const settled = Promise.resolve();

const key = (control: KeyControl, overrides: Partial<KeyState> = {}): KeyState => ({
  ...initialKeyState(0),
  uuid: 'u1',
  position: 4,
  control,
  ...overrides,
});
const idle = key({ type: 'IDLE' });
const delivering = (since = 0, ...seqNos: number[]) =>
  key({ type: 'DELIVERING', events: events(...seqNos), scannedTo: 20, since });

const input = (value: Extract<KeyResult, { type: 'input' }>['input']): KeyResult => ({
  type: 'input',
  input: value,
});

describe('keyModel', () => {
  it.each<[string, KeyState, KeyResult, number, Partial<KeyState>, Partial<KeyEvent>?, number?]>([
    [
      'IDLE + page → DELIVERING from the validated position',
      idle,
      input({ type: 'page', uuid: 'u2', position: 6, events: events(7), scannedTo: 9 }),
      100,
      {
        uuid: 'u2',
        position: 6,
        control: { type: 'DELIVERING', events: events(7), scannedTo: 9, since: 100 },
      },
    ],
    [
      'IDLE + scanned → IDLE at the scanned position',
      idle,
      input({ type: 'scanned', uuid: 'u1', position: 12 }),
      0,
      { position: 12, control: { type: 'IDLE' } },
    ],
    [
      'IDLE + lost → HISTORY_LOST',
      idle,
      input({ type: 'lost', uuid: 'u1', position: 2, lost }),
      0,
      { position: 2, control: { type: 'HISTORY_LOST', lost } },
    ],
    [
      'IDLE + ahead → AHEAD since then',
      idle,
      input({ type: 'ahead', since: 50 }),
      50,
      { control: { type: 'AHEAD', since: 50 } },
    ],
    [
      'AHEAD + ahead → keeps the first since',
      key({ type: 'AHEAD', since: 10 }),
      input({ type: 'ahead', since: 50 }),
      50,
      { control: { type: 'AHEAD', since: 10 } },
    ],
    [
      'AHEAD + scanned → IDLE',
      key({ type: 'AHEAD', since: 10 }),
      input({ type: 'scanned', uuid: 'u1', position: 4 }),
      0,
      { control: { type: 'IDLE' } },
    ],
    [
      'IDLE + stop → STOPPED',
      idle,
      input({ type: 'stop', reason: 'gone' }),
      0,
      { control: { type: 'STOPPED', reason: 'gone' } },
      { type: 'stopped', reason: 'gone' },
    ],
    [
      'IDLE + release → forgets its in-memory position',
      idle,
      input({ type: 'release' }),
      0,
      { uuid: undefined, control: { type: 'IDLE' } },
    ],
    [
      'DELIVERING + delivered → next event, progress recorded',
      delivering(0, 5, 6),
      { type: 'delivered' },
      10,
      {
        position: 5,
        lastProgressAt: 10,
        control: { type: 'DELIVERING', events: events(6), scannedTo: 20, since: 0 },
      },
    ],
    [
      'DELIVERING + last delivered → IDLE at the scanned position, waking the cycle',
      delivering(0, 5),
      { type: 'delivered' },
      10,
      { position: 20, control: { type: 'IDLE' } },
      { type: 'changed', wake: true },
    ],
    [
      'DELIVERING past the drain budget → IDLE to commit and yield',
      delivering(0, 5, 6),
      { type: 'delivered' },
      timings.drainBudget + 1,
      { position: 5, control: { type: 'IDLE' } },
      { type: 'changed', wake: true },
    ],
    [
      'DELIVERING + failed → BACKOFF, retrying at the head',
      delivering(0, 5),
      { type: 'failed', what: 'handling event "e5"', error: 'boom' },
      10,
      { attempts: 1, position: 4, control: { type: 'BACKOFF' } },
      { type: 'failed', attempt: 1, delay: delay1, error: 'boom' },
      delay1,
    ],
    [
      'DELIVERING + timedOut → HUNG until it settles',
      delivering(0, 5),
      { type: 'timedOut', what: 'x', error: 'timed out', settled },
      10,
      { attempts: 1, control: { type: 'HUNG', since: 10, until: 10 + delay1, settled } },
    ],
    [
      'HUNG + settled → BACKOFF for the rest of the delay',
      key({ type: 'HUNG', since: 10, until: 10 + delay1, settled }, { attempts: 1 }),
      { type: 'settled' },
      15,
      { control: { type: 'BACKOFF' } },
      undefined,
      Math.max(0, delay1 - 5),
    ],
    [
      'BACKOFF + retry → IDLE, waking the cycle',
      key({ type: 'BACKOFF' }, { attempts: 2 }),
      { type: 'retry' },
      0,
      { attempts: 2, control: { type: 'IDLE' } },
      { type: 'changed', wake: true },
    ],
    [
      'HISTORY_LOST + recovered → IDLE at the fence',
      key({ type: 'HISTORY_LOST', lost }, { attempts: 1 }),
      { type: 'recovered', fence: 9 },
      0,
      { position: 9, attempts: 0, control: { type: 'IDLE' } },
    ],
    [
      'HISTORY_LOST + abandoned (no longer runs it) → IDLE',
      key({ type: 'HISTORY_LOST', lost }),
      { type: 'abandoned' },
      0,
      { control: { type: 'IDLE' } },
    ],
  ])('%s', (...row) => {
    const [, state, result, now, expected, event, wait = 0] = row;
    const step = keyModel(config, state, result, now);
    expect(step.state).toMatchObject(expected);
    if (event) expect(step.event).toMatchObject(event);
    expect(step.wait).toBe(wait);
  });
});

describe('keyMachine', () => {
  it('stops acting once STOPPED', () => {
    const machine = keyMachine(
      { receive: jest.fn(), deliver: jest.fn(), recover: jest.fn() },
      config,
      key({ type: 'STOPPED', reason: 'x' })
    );
    expect(machine.next(machine.initialState)).toBeNull();
  });

  it('retries the head with the attempt number until it succeeds, on virtual time', async () => {
    const clock = virtualClock();
    const attempts: number[] = [];
    const machine = keyMachine(
      {
        // The cycle hands the page again after each backoff.
        receive: async () => ({
          type: 'page',
          uuid: 'u1',
          position: 4,
          events: events(5),
          scannedTo: 5,
        }),
        deliver: (_event, attempt) => async () => {
          attempts.push(attempt);
          return attempt < 3 ? { type: 'failed', what: 'x', error: 'boom' } : { type: 'delivered' };
        },
        recover: jest.fn(),
      },
      config,
      initialKeyState(0)
    );
    const steps = await take(run(machine, clock), 9);
    expect(attempts).toEqual([1, 2, 3]);
    expect(steps.map(({ state }) => state.control.type)).toEqual([
      'IDLE',
      'DELIVERING',
      'BACKOFF',
      'IDLE',
      'DELIVERING',
      'BACKOFF',
      'IDLE',
      'DELIVERING',
      'IDLE',
    ]);
    const delay2 = backoffDelay(config.seed, 2, timings.retryBase, timings.retryCap);
    expect(clock.now()).toBe(delay1 + delay2);
    expect(steps[8].state).toMatchObject({ position: 5, attempts: 0 });
  });
});
