/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { loopMachine, loopModel, type LoopActions } from './loop_machine';
import type { KeyRecord, LoopOutput, LoopResult, LoopState, Work } from './loop_model';
import {
  C,
  config,
  cursor,
  event,
  N,
  NONE,
  OWNED,
  reads,
  record,
  scanAt,
  timings,
} from './loop_test_helpers';

const NOW = 100_000;
const keysOf = (c: Partial<KeyRecord> = {}, n: Partial<KeyRecord> = {}) =>
  new Map([
    [C, record(c)],
    [N, record(n)],
  ]);
const base = { keys: keysOf(), errors: 0 };
const result = (output: LoopOutput, stopping = false): LoopResult => ({
  ...output,
  stopping,
  sample: 0.5,
});
const readOf = (r?: ReturnType<typeof reads>, owned = OWNED, settled = NONE): LoopOutput => ({
  type: 'read',
  owned,
  settled,
  at: NOW,
  reads: r,
});
const work: Work = {
  kind: 'events',
  id: C,
  uuid: 'u1',
  events: [event(5), event(7)],
  scannedTo: 10,
  attempt: 1,
};
const failure = { what: 'handling event "e5"', error: 'boom', timedOut: false };

const states: {
  [P in Exclude<LoopState['phase'], 'DONE'>]: Extract<LoopState, { phase: P }>;
} = {
  WAIT: { ...base, phase: 'WAIT', pause: 0, idle: 0 },
  READ: { ...base, phase: 'READ' },
  SEARCH: {
    ...base,
    phase: 'SEARCH',
    keys: keysOf({ scan: scanAt(4) }, { scan: scanAt(4) }),
    reads: reads(),
    groups: [
      {
        from: 4,
        keys: [
          { id: C, topic: 'orders' },
          { id: N, topic: 'orders' },
        ],
      },
    ],
    work: [],
  },
  DELIVER: {
    ...base,
    phase: 'DELIVER',
    keys: keysOf({ scan: scanAt(4), persisted: 4 }),
    work: [work],
    more: false,
  },
  COMMIT: {
    ...base,
    phase: 'COMMIT',
    keys: keysOf({ scan: scanAt(9), unsaved: true }),
    more: false,
    final: false,
  },
};

const step = (state: LoopState, output: LoopOutput, stopping = false) =>
  loopModel(config, state, result(output, stopping), NOW);

describe('loopModel: (state, result) → next', () => {
  it.each<[string, LoopState, LoopOutput, boolean, Partial<LoopState>]>([
    ['WAIT + woken', states.WAIT, { type: 'woken' }, false, { phase: 'READ' }],
    [
      'WAIT + woken, stopping',
      states.WAIT,
      { type: 'woken' },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'READ + nothing readable',
      states.READ,
      readOf(),
      false,
      { phase: 'COMMIT', more: false, final: false },
    ],
    [
      'READ + behind the checkpoint',
      states.READ,
      readOf(reads()),
      false,
      {
        phase: 'SEARCH',
        groups: [
          {
            from: 4,
            keys: [
              { id: C, topic: 'orders' },
              { id: N, topic: 'orders' },
            ],
          },
        ],
      },
    ],
    [
      'READ + at the checkpoint',
      states.READ,
      readOf(reads({ checkpoint: 4 })),
      false,
      { phase: 'COMMIT' },
    ],
    [
      'READ + fence passed',
      states.READ,
      readOf(reads({ fence: 6 }), NONE),
      false,
      {
        phase: 'DELIVER',
        work: [
          {
            kind: 'lost',
            id: N,
            uuid: 'u1',
            lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
          },
        ],
      },
    ],
    ['READ, stopping', states.READ, readOf(reads()), true, { phase: 'COMMIT', final: true }],
    [
      'SEARCH + pages',
      states.SEARCH,
      { type: 'searched', items: [{ ok: true, events: [event(5)] }], afterUuid: 'u1', fence: -1 },
      false,
      { phase: 'DELIVER', more: false },
    ],
    [
      'SEARCH + empty page',
      states.SEARCH,
      { type: 'searched', items: [{ ok: true, events: [] }], afterUuid: 'u1', fence: -1 },
      false,
      { phase: 'COMMIT', more: false },
    ],
    [
      'SEARCH + failed sub-search',
      states.SEARCH,
      { type: 'searched', items: [{ ok: false, error: 'x' }], afterUuid: 'u1', fence: -1 },
      false,
      { phase: 'COMMIT', failure: 'event search failed: x' },
    ],
    [
      'SEARCH, stopping',
      states.SEARCH,
      { type: 'searched', items: [], afterUuid: 'u1', fence: -1 },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'DELIVER + all handled',
      states.DELIVER,
      { type: 'delivered', outcomes: [{ id: C, delivered: 7, completed: true }], duration: 5 },
      false,
      { phase: 'COMMIT', more: false, final: false },
    ],
    [
      'DELIVER + cut short',
      states.DELIVER,
      { type: 'delivered', outcomes: [{ id: C, delivered: 5 }], duration: 5 },
      false,
      { phase: 'COMMIT', more: true },
    ],
    [
      'DELIVER, stopping: outcomes still count',
      states.DELIVER,
      { type: 'delivered', outcomes: [{ id: C, delivered: 5 }], duration: 5 },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'COMMIT + committed',
      states.COMMIT,
      { type: 'committed', stored: [{ id: C, seqNo: 9 }], owned: OWNED },
      false,
      {
        phase: 'WAIT',
        pause: timings.minCycleInterval,
        idle: timings.heartbeatInterval - timings.minCycleInterval,
      },
    ],
    [
      'COMMIT (more) + committed',
      { ...states.COMMIT, more: true },
      { type: 'committed', stored: [], owned: OWNED },
      false,
      { phase: 'WAIT', idle: 0 },
    ],
    [
      'COMMIT (failed cycle) + committed',
      { ...states.COMMIT, failure: 'x', errors: 2 },
      { type: 'committed', stored: [], owned: OWNED },
      false,
      { phase: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
    ],
    [
      'COMMIT + committed, stopping',
      states.COMMIT,
      { type: 'committed', stored: [], owned: OWNED },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'final COMMIT + committed',
      { ...states.COMMIT, final: true },
      { type: 'committed', stored: [], owned: OWNED },
      false,
      { phase: 'DONE' },
    ],
    [
      'WAIT + failed',
      states.WAIT,
      { type: 'failed', error: 'x' },
      false,
      { phase: 'COMMIT', failure: 'x', final: false },
    ],
    [
      'READ + failed',
      states.READ,
      { type: 'failed', error: 'x' },
      false,
      { phase: 'COMMIT', failure: 'x' },
    ],
    [
      'READ + failed, stopping',
      states.READ,
      { type: 'failed', error: 'x' },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'DELIVER + failed',
      states.DELIVER,
      { type: 'failed', error: 'x' },
      false,
      { phase: 'COMMIT', failure: 'x' },
    ],
    [
      'COMMIT + failed',
      states.COMMIT,
      { type: 'failed', error: 'x' },
      false,
      { phase: 'WAIT', errors: 1, pause: 500 },
    ],
    [
      'final COMMIT + failed',
      { ...states.COMMIT, final: true },
      { type: 'failed', error: 'x' },
      false,
      { phase: 'DONE' },
    ],
  ])('%s', (_, state, output, stopping, expected) => {
    expect(step(state, output, stopping).state).toMatchObject(expected);
  });

  it.each<[LoopState, LoopOutput]>([
    [states.WAIT, readOf()],
    [states.READ, { type: 'woken' }],
    [states.SEARCH, { type: 'committed', stored: [], owned: OWNED }],
    [states.DELIVER, { type: 'woken' }],
    [states.COMMIT, { type: 'delivered', outcomes: [], duration: 0 }],
  ])('rejects a result the phase cannot produce (%#)', (state, output) => {
    expect(() => step(state, output)).toThrow(/unexpected/);
  });
});

describe('loopModel: per-key effects', () => {
  const keyAfter = (state: LoopState, output: LoopOutput, id = C) =>
    step(state, output).state.keys.get(id);

  it('READ drops the advance of a key no longer owned, even in backoff', () => {
    const keys = keysOf({
      scan: scanAt(9),
      unsaved: true,
      status: { type: 'BACKOFF', until: NOW + 1 },
    });
    expect(keyAfter({ ...states.READ, keys }, readOf(undefined, NONE))).toMatchObject({
      scan: undefined,
      unsaved: false,
    });
  });

  it('READ clears AHEAD once the cursor is at or below the checkpoint, before any search', () => {
    const keys = keysOf({ status: { type: 'AHEAD', since: 0 } });
    expect(keyAfter({ ...states.READ, keys }, readOf(reads()))?.status).toEqual({ type: 'READY' });
  });

  it('READ settles a HUNG key and validates it once its backoff expired', () => {
    const keys = keysOf({ status: { type: 'HUNG', since: 0, until: NOW } });
    const next = step({ ...states.READ, keys }, readOf(reads(), OWNED, new Set([C])));
    expect(next.state.keys.get(C)?.status).toEqual({ type: 'READY' });
  });

  it('READ stops a key whose cursor is missing and reports it', () => {
    const next = step(states.READ, readOf(reads({ cursors: new Map([[N, cursor(4)]]) })));
    expect(next.state.keys.get(C)?.status).toMatchObject({ type: 'STOPPED' });
    expect(next.event.stopped).toEqual([{ id: C, reason: expect.stringMatching(/missing/) }]);
  });

  it('READ records the stored cursor as persisted', () => {
    expect(
      keyAfter(
        states.READ,
        readOf(
          reads({
            cursors: new Map([
              [C, cursor(6)],
              [N, cursor(4)],
            ]),
          })
        )
      )
    ).toMatchObject({ persisted: 6, scan: scanAt(6) });
  });

  it('SEARCH moves keys with nothing in their page to the page end', () => {
    const output: LoopOutput = {
      type: 'searched',
      items: [{ ok: true, events: [event(5, 'other')] }],
      afterUuid: 'u1',
      fence: -1,
    };
    expect(keyAfter(states.SEARCH, output)?.scan).toEqual(scanAt(10));
  });

  it('DELIVER folds a failure into BACKOFF and reports it, keeping the handled prefix', () => {
    const next = step(states.DELIVER, {
      type: 'delivered',
      outcomes: [{ id: C, delivered: 5, failure }],
      duration: 5,
    });
    expect(next.state.keys.get(C)).toMatchObject({
      scan: scanAt(5),
      unsaved: true,
      attempts: 1,
      status: { type: 'BACKOFF' },
    });
    expect(next.event.failed).toEqual([{ id: C, ...failure, attempt: 1, delay: 2_500 }]);
  });

  it('DELIVER reports its duration and slowest key', () => {
    const next = step(states.DELIVER, {
      type: 'delivered',
      outcomes: [],
      duration: 2_500,
      slowest: C,
    });
    expect(next.event.delivered).toEqual({ duration: 2_500, slowest: C });
  });

  it('COMMIT records stored positions and drops advances of keys not owned', () => {
    const state: LoopState = {
      ...states.COMMIT,
      keys: keysOf({ scan: scanAt(9), unsaved: true }, { scan: scanAt(7) }),
    };
    const next = step(state, {
      type: 'committed',
      stored: [{ id: N, seqNo: 7 }],
      owned: NONE,
    }).state;
    expect(next.keys.get(N)).toMatchObject({ persisted: 7, persistedAt: NOW, unsaved: false });
    expect(next.keys.get(C)).toMatchObject({ scan: undefined, unsaved: false });
  });

  it('COMMIT idles only until the earliest key backoff', () => {
    const keys = keysOf({ status: { type: 'BACKOFF', until: NOW + 3_000 } });
    const next = step({ ...states.COMMIT, keys }, { type: 'committed', stored: [], owned: OWNED });
    expect(next.state).toMatchObject({ phase: 'WAIT', idle: 3_000 - timings.minCycleInterval });
  });

  it('warns about a key failing without progress, then again only after another interval', () => {
    const keys = keysOf({ attempts: 2, lastProgressAt: 0 });
    const later = timings.noProgressWarning + 1;
    const first = loopModel(config, { ...states.READ, keys }, result(readOf()), later);
    expect(first.event.stuck).toEqual([C]);
    const again = loopModel(
      config,
      { ...states.READ, keys: first.state.keys },
      result(readOf()),
      later + 1
    );
    expect(again.event.stuck).toEqual([]);
  });
});

describe('loopMachine', () => {
  const noop = async () => result({ type: 'woken' });
  const actions: LoopActions = {
    wait: () => noop,
    read: () => noop,
    search: () => noop,
    deliver: () => noop,
    commit: () => noop,
  };
  const machine = loopMachine(actions, config, keysOf());

  it('starts with READ and ends after DONE', () => {
    expect(machine.initialState.phase).toBe('READ');
    expect(machine.next({ ...base, phase: 'DONE' })).toBeNull();
  });

  it('turns a throwing model into a reported failure and a long wait, not a silent end', () => {
    const next = machine.model(states.READ, {
      ok: true,
      value: result({ type: 'woken' }),
      completedAt: NOW,
    });
    expect(next.state).toMatchObject({
      phase: 'WAIT',
      errors: 1,
      pause: timings.backpressureCap,
      idle: 0,
    });
    expect(next.event.failure?.error).toMatch(/model failed: unexpected woken result in READ/);
  });

  it('treats a rejected action as a failed result', () => {
    const next = machine.model(states.READ, {
      ok: false,
      error: new Error('bug'),
      completedAt: NOW,
    });
    expect(next.state).toMatchObject({ phase: 'COMMIT', failure: 'bug' });
  });
});
