/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, take, virtualClock, type ActionResult } from '@kbn/core-base-server-internal';
import { DEFAULT_TIMINGS } from './constants';
import { periodicMachine, pollMachine, pollModel, type PollState } from './periodic_machines';
import { Mailbox } from './mailbox';
import { Slots } from './slots';
import { WakeSignal } from './wake_signal';

describe('periodicMachine', () => {
  it('first acts one interval after start, then every interval', async () => {
    const clock = virtualClock();
    const times: number[] = [];
    const machine = periodicMachine(async () => {
      times.push(clock.now());
      return times.length;
    }, 100);
    const steps = await take(run(machine, clock), 4);
    expect(times).toEqual([100, 200]);
    expect(steps.map(({ event }) => event.type)).toEqual(['initial', 'started', 'ran', 'ran']);
  });
});

describe('pollModel', () => {
  const ok = (value: number): ActionResult<number> => ({ ok: true, value, completedAt: 0 });
  const failed: ActionResult<number> = { ok: false, error: new Error('503'), completedAt: 0 };
  it.each<[string, PollState, ActionResult<number>, PollState, string, boolean | undefined]>([
    ['first read', { errors: 0 }, ok(4), { known: 4, errors: 0 }, 'polled', true],
    [
      'checkpoint advanced',
      { known: 4, errors: 0 },
      ok(6),
      { known: 6, errors: 0 },
      'polled',
      true,
    ],
    [
      'long-poll timed out unchanged',
      { known: 6, errors: 0 },
      ok(6),
      { known: 6, errors: 0 },
      'polled',
      false,
    ],
    [
      'failure keeps the checkpoint',
      { known: 6, errors: 1 },
      failed,
      { known: 6, errors: 2 },
      'failed',
      undefined,
    ],
  ])('%s', (_, state, result, expected, type, advanced) => {
    const step = pollModel('me', DEFAULT_TIMINGS, state, result);
    expect(step.state).toEqual(expected);
    expect(step.event).toMatchObject({ type, ...(advanced === undefined ? {} : { advanced }) });
    expect(step.wait).toBe(result.ok ? 0 : step.wait);
    if (!result.ok) expect(step.wait).toBeLessThan(DEFAULT_TIMINGS.backpressureBase * 2);
  });

  it('polls from the last checkpoint it saw', async () => {
    const seen: Array<number | undefined> = [];
    const machine = pollMachine(
      (known) => async () => {
        seen.push(known);
        return (known ?? 0) + 1;
      },
      'me',
      DEFAULT_TIMINGS
    );
    await take(run(machine, virtualClock()), 4);
    expect(seen).toEqual([undefined, 1, 2]);
  });
});

describe('signals', () => {
  it('latches a wake-up', async () => {
    const wake = new WakeSignal();
    wake.wake();
    await expect(wake.wait(1_000_000)).resolves.toBe(true);
    await expect(wake.wait(1)).resolves.toBe(false);
  });

  it('keeps a mailbox full until the receiver settles', async () => {
    const mailbox = new Mailbox<number>();
    mailbox.send(1);
    expect(mailbox.full).toBe(true);
    await expect(mailbox.receive()).resolves.toBe(1);
    expect(mailbox.full).toBe(true);
    mailbox.settle();
    expect(mailbox.full).toBe(false);
  });

  it('grants slots in FIFO order; release is idempotent', async () => {
    const slots = new Slots(1);
    const release = await slots.acquire();
    const order: number[] = [];
    const second = slots.acquire().then((r) => (order.push(2), r));
    const third = slots.acquire().then((r) => (order.push(3), r));
    release();
    release();
    (await second)();
    (await third)();
    expect(order).toEqual([2, 3]);
  });
});
