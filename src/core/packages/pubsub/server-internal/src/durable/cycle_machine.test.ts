/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ActionResult } from '@kbn/core-base-server-internal';
import { DEFAULT_TIMINGS, PAGE_SIZE } from './constants';
import {
  cycleModel,
  duePositions,
  initialCycleState,
  validate,
  type CycleResult,
  type CycleState,
  type KeySnapshot,
  type Plan,
  type Reads,
} from './cycle_machine';
import type { StoredEvent } from './event_store';
import { initialKeyState, type KeyControl } from './key_machine';
import type { CursorDoc } from './state_store';

const timings = DEFAULT_TIMINGS;
const config = { seed: 'me', timings, startedAt: 0 };

const snap = (
  id: string,
  overrides: Partial<KeySnapshot['state']> = {},
  extra: Partial<Omit<KeySnapshot, 'state'>> = {}
): KeySnapshot => ({
  id,
  topic: id.split(':')[1] ?? 't',
  commitAfterDrain: true,
  runnable: true,
  ready: true,
  state: { ...initialKeyState(0), ...overrides },
  ...extra,
});
const cursor = (seqNo: number, uuid = 'u1'): CursorDoc => ({
  type: 'cursor',
  index_uuid: uuid,
  seq_no: seqNo,
});
const reads = (cursors: Record<string, CursorDoc>, checkpoint = 10, fence = -1): Reads => ({
  checkpoint,
  uuid: 'u1',
  cursors: new Map(Object.entries(cursors)),
  fence,
});
const ok = (value: CycleResult, completedAt = 0): ActionResult<CycleResult> => ({
  ok: true,
  value,
  completedAt,
});
const events = (topic: string, ...seqNos: number[]): StoredEvent[] =>
  seqNos.map((seqNo) => ({
    seqNo,
    topic,
    publisher: 'p',
    id: `e${seqNo}`,
    acceptedAt: 'at',
    serializedData: '{}',
  }));

describe('validate', () => {
  const ahead = (since: number): KeyControl => ({ type: 'AHEAD', since });
  it.each<[string, KeySnapshot, CursorDoc | undefined, Reads, number, unknown]>([
    [
      'missing cursor → stop',
      snap('c:t'),
      undefined,
      reads({}),
      0,
      { type: 'input', input: { type: 'stop', reason: expect.stringMatching(/missing/) } },
    ],
    [
      'cursor of another log → stop',
      snap('c:t'),
      cursor(3, 'old'),
      reads({}),
      0,
      { type: 'input', input: { type: 'stop', reason: expect.stringMatching(/events index old/) } },
    ],
    [
      'behind the fence → lost from the position to the fence',
      snap('c:t'),
      cursor(3),
      reads({}, 10, 6),
      0,
      {
        type: 'input',
        input: {
          type: 'lost',
          uuid: 'u1',
          position: 3,
          lost: { reason: 'retention', fromSeqNo: 4, toSeqNo: 6 },
        },
      },
    ],
    [
      'an in-memory scan of the same log counts',
      snap('c:t', { uuid: 'u1', position: 8 }),
      cursor(3),
      reads({}, 10, 6),
      0,
      { type: 'read', position: 8 },
    ],
    [
      'an in-memory position above the checkpoint does not count',
      snap('c:t', { uuid: 'u1', position: 12 }),
      cursor(3),
      reads({}),
      0,
      { type: 'read', position: 3 },
    ],
    [
      'an in-memory position of another log does not count',
      snap('c:t', { uuid: 'u0', position: 8 }),
      cursor(3),
      reads({}),
      0,
      { type: 'read', position: 3 },
    ],
    [
      'above the checkpoint → ahead, since now',
      snap('c:t'),
      cursor(15),
      reads({}),
      100,
      { type: 'input', input: { type: 'ahead', since: 100 } },
    ],
    [
      'still ahead within the failover grace → ahead since the first time',
      snap('c:t', { control: ahead(100) }),
      cursor(15),
      reads({}),
      100 + timings.failoverGrace - 1,
      { type: 'input', input: { type: 'ahead', since: 100 } },
    ],
    [
      'ahead past the failover grace → stop',
      snap('c:t', { control: ahead(100) }),
      cursor(15),
      reads({}),
      100 + timings.failoverGrace,
      {
        type: 'input',
        input: { type: 'stop', reason: expect.stringMatching(/above the events checkpoint/) },
      },
    ],
  ])('%s', (_, key, doc, r, now, expected) => {
    expect(validate(key, doc, r, now, timings)).toEqual(expected);
  });
});

describe('duePositions', () => {
  const ledger = new Map([['k', { persisted: 3, persistedAt: 100 }]]);
  it.each<[string, KeySnapshot, number, boolean, number]>([
    ['nothing new', snap('k', { uuid: 'u1', position: 3 }), 1_000_000, false, 0],
    [
      'a key this node no longer runs',
      snap('k', { uuid: 'u1', position: 9, lastProgressAt: 200 }, { runnable: false }),
      1_000_000,
      true,
      0,
    ],
    [
      'cluster scope right after delivery',
      snap('k', { uuid: 'u1', position: 9, lastProgressAt: 200 }),
      201,
      false,
      1,
    ],
    [
      'a scan only, before the lazy interval',
      snap('k', { uuid: 'u1', position: 9, lastProgressAt: 0 }),
      101,
      false,
      0,
    ],
    [
      'a scan only, after the lazy interval',
      snap('k', { uuid: 'u1', position: 9, lastProgressAt: 0 }),
      100 + timings.lazyPersistInterval,
      false,
      1,
    ],
    [
      'node scope after delivery waits for the lazy interval',
      snap(
        'k',
        { uuid: 'u1', position: 9, lastProgressAt: 200 },
        { commitAfterDrain: false, node: 'me' }
      ),
      201,
      false,
      0,
    ],
    [
      'anything runnable on shutdown',
      snap('k', { uuid: 'u1', position: 9 }, { commitAfterDrain: false }),
      101,
      true,
      1,
    ],
  ])('%s', (_, key, now, force, count) => {
    expect(duePositions([key], ledger, now, config, force)).toHaveLength(count);
  });
});

describe('cycleModel', () => {
  const read = (
    snapshot: KeySnapshot[],
    r?: Reads,
    persisted: Array<{ id: string; seqNo: number }> = []
  ) =>
    cycleModel(config, initialCycleState, ok({ type: 'read', snapshot, persisted, reads: r }, 5));

  it('WAIT + woken → READ', () => {
    expect(
      cycleModel(config, { ...initialCycleState, control: 'WAIT' }, ok({ type: 'woken' })).state
        .control
    ).toBe('READ');
  });

  it('READ with nothing to read → DISPATCH, releasing keys this node no longer runs', () => {
    const step = read(
      [snap('gone', { uuid: 'u1' }, { runnable: false }), snap('busy', {}, { ready: false })],
      undefined,
      [{ id: 'x', seqNo: 7 }]
    );
    const { plan, ledger } = step.state as CycleState & { plan: Plan };
    expect(step.state.control).toBe('DISPATCH');
    expect([...plan.inputs]).toEqual([['gone', { type: 'release' }]]);
    expect(ledger.get('x')).toEqual({ persisted: 7, persistedAt: 5 });
  });

  it('READ → SEARCH with one sub-search per start position, across topics', () => {
    const step = read(
      [
        snap('a:t1'),
        snap('b:t2'),
        snap('c:t1'),
        snap('d:t1', { uuid: 'u1', position: 10 }),
        snap('e:t1'),
      ],
      reads({ 'a:t1': cursor(3), 'b:t2': cursor(3), 'c:t1': cursor(5), 'd:t1': cursor(10) })
    );
    const { plan } = step.state as CycleState & { plan: Plan };
    expect(step.state.control).toBe('SEARCH');
    expect(plan.groups).toEqual([
      {
        from: 3,
        keys: [
          { id: 'a:t1', topic: 't1', position: 3 },
          { id: 'b:t2', topic: 't2', position: 3 },
        ],
      },
      { from: 5, keys: [{ id: 'c:t1', topic: 't1', position: 5 }] },
    ]);
    // d is caught up and unchanged: no input. e has no cursor: stopped.
    expect([...plan.inputs.keys()]).toEqual(['e:t1']);
    expect(step.state.ledger.get('a:t1')?.persisted).toBe(3);
  });

  const searching = (groups: Plan['groups']): CycleState => ({
    ...initialCycleState,
    control: 'SEARCH',
    plan: { uuid: 'u1', checkpoint: 10, inputs: new Map(), groups, again: false },
  });
  const group = {
    from: 3,
    keys: [
      { id: 'a:t1', topic: 't1', position: 3 },
      { id: 'b:t2', topic: 't2', position: 3 },
    ],
  };

  it('SEARCH → DISPATCH: own events become a page, others scan to the checkpoint', () => {
    const step = cycleModel(
      config,
      searching([group]),
      ok({
        type: 'searched',
        items: [{ ok: true, events: events('t1', 4, 6) }],
        afterUuid: 'u1',
        fence: -1,
      })
    );
    const { plan } = step.state as CycleState & { plan: Plan };
    expect(plan.inputs.get('a:t1')).toEqual({
      type: 'page',
      uuid: 'u1',
      position: 3,
      events: events('t1', 4, 6),
      scannedTo: 10,
    });
    expect(plan.inputs.get('b:t2')).toEqual({ type: 'scanned', uuid: 'u1', position: 10 });
    expect(plan.again).toBe(false);
  });

  it('a full page scans only to its last event and asks for another cycle', () => {
    const full = events('t1', ...Array.from({ length: PAGE_SIZE }, (_, i) => i + 4));
    const step = cycleModel(
      config,
      searching([group]),
      ok({ type: 'searched', items: [{ ok: true, events: full }], afterUuid: 'u1', fence: -1 })
    );
    const { plan } = step.state as CycleState & { plan: Plan };
    expect(plan.again).toBe(true);
    expect(plan.inputs.get('b:t2')).toEqual({
      type: 'scanned',
      uuid: 'u1',
      position: PAGE_SIZE + 3,
    });
  });

  it.each<[string, Extract<CycleResult, { type: 'searched' }>, boolean, string | undefined]>([
    [
      'the fence passed the start',
      { type: 'searched', items: [{ ok: true, events: [] }], afterUuid: 'u1', fence: 5 },
      true,
      undefined,
    ],
    [
      'the log changed',
      { type: 'searched', items: [{ ok: true, events: [] }], afterUuid: 'u2', fence: -1 },
      true,
      undefined,
    ],
    [
      'the sub-search failed',
      {
        type: 'searched',
        items: [{ ok: false, error: 'shard failure' }],
        afterUuid: 'u1',
        fence: -1,
      },
      false,
      'event search failed: shard failure',
    ],
  ])('discards the page when %s', (_, result, again, failure) => {
    const { plan } = cycleModel(config, searching([group]), ok(result)).state as CycleState & {
      plan: Plan;
    };
    expect(plan.inputs.size).toBe(0);
    expect(plan.again).toBe(again);
    expect(plan.failure).toBe(failure);
  });

  it('DISPATCH → WAIT for the minimum interval, or backs off after a failure', () => {
    const plan: Plan = { uuid: 'u1', checkpoint: 1, inputs: new Map(), groups: [], again: false };
    const fine = cycleModel(
      config,
      { ...initialCycleState, control: 'DISPATCH', plan },
      ok({ type: 'dispatched' })
    );
    expect(fine).toMatchObject({
      state: { control: 'WAIT', errors: 0 },
      wait: timings.minCycleInterval,
    });
    const failed = cycleModel(
      config,
      { ...initialCycleState, control: 'DISPATCH', plan: { ...plan, failure: 'x' } },
      ok({ type: 'dispatched' })
    );
    expect(failed.state).toMatchObject({ control: 'WAIT', errors: 1 });
    expect(failed.event.failure).toEqual({ error: 'x', delay: failed.wait });
    expect(failed.wait).toBeLessThan(timings.backpressureBase);
  });

  it('an ES error backs off from any step', () => {
    const step = cycleModel(
      config,
      { ...initialCycleState, errors: 2 },
      { ok: false, error: new Error('429'), completedAt: 0 }
    );
    expect(step.state).toMatchObject({ control: 'WAIT', errors: 3 });
    expect(step.event.failure?.error).toBe('429');
  });

  it('warns about a stuck key once per warning interval', () => {
    const stuck = snap('k', { attempts: 2, lastProgressAt: 0 }, { ready: false });
    const now = timings.noProgressWarning + 1;
    const first = cycleModel(
      config,
      initialCycleState,
      ok({ type: 'read', snapshot: [stuck], persisted: [] }, now)
    );
    expect(first.event.stuck).toEqual(['k']);
    const second = cycleModel(
      config,
      first.state,
      ok({ type: 'read', snapshot: [stuck], persisted: [] }, now + 1)
    );
    expect(second.event.stuck).toEqual([]);
  });
});
