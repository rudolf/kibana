/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { loopMachine, loopModel, type LoopActions } from './loop_machine';
import type {
  CursorWrite,
  KeyRecord,
  LoopOutput,
  LoopResult,
  LoopState,
  Outcome,
  Work,
} from './loop_model';
import { planCommit } from './loop_rules';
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
    // The node-scope key has no cursor: it starts at a position in memory.
    [N, record({ scan: scanAt(4), ...n })],
  ]);
const base = { keys: keysOf(), errors: 0 };
const result = (output: LoopOutput, stopping = false): LoopResult => ({
  ...output,
  stopping,
  sample: 0.5,
});
const readOf = (r?: ReturnType<typeof reads>, admitted = OWNED, settled = NONE): LoopOutput => ({
  type: 'read',
  admitted,
  settled,
  at: NOW,
  reads: r,
});
const searchedOf = (
  items: Extract<LoopOutput, { type: 'searched' }>['items'],
  generationAfter: string | undefined = 'u1',
  retentionFence = -1
): LoopOutput => ({ type: 'searched', items, generationAfter, retentionFence });
const committedOf = (...writes: CursorWrite[]): LoopOutput => ({
  type: 'committed',
  writes,
  duration: 5,
});
const updated = (id: string, position: number): CursorWrite => ({
  id,
  position,
  outcome: 'updated',
});
const work: Work = {
  kind: 'events',
  id: C,
  generation: 'u1',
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
    keys: keysOf({ scan: scanAt(4), knownSavedPosition: 4 }),
    work: [work],
    more: false,
  },
  COMMIT: {
    ...base,
    phase: 'COMMIT',
    keys: keysOf({ scan: scanAt(9), dirty: 'handled' }),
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
      readOf(reads({ retentionFence: 6 }), NONE),
      false,
      {
        phase: 'DELIVER',
        work: [
          {
            kind: 'lost',
            id: N,
            generation: 'u1',
            lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
          },
        ],
      },
    ],
    ['READ, stopping', states.READ, readOf(reads()), true, { phase: 'COMMIT', final: true }],
    [
      'SEARCH + pages',
      states.SEARCH,
      searchedOf([{ ok: true, events: [event(5)] }]),
      false,
      { phase: 'DELIVER', more: false },
    ],
    [
      'SEARCH + empty page',
      states.SEARCH,
      searchedOf([{ ok: true, events: [] }]),
      false,
      { phase: 'COMMIT', more: false },
    ],
    [
      'SEARCH + failed sub-search',
      states.SEARCH,
      searchedOf([{ ok: false, error: 'x' }]),
      false,
      { phase: 'COMMIT', failure: 'event search failed: x' },
    ],
    ['SEARCH, stopping', states.SEARCH, searchedOf([]), true, { phase: 'COMMIT', final: true }],
    [
      'DELIVER + all handled',
      states.DELIVER,
      {
        type: 'delivered',
        outcomes: [{ type: 'handled', id: C, position: 10, drained: true }],
        duration: 5,
      },
      false,
      { phase: 'COMMIT', more: false, final: false },
    ],
    [
      'DELIVER + cut short',
      states.DELIVER,
      {
        type: 'delivered',
        outcomes: [{ type: 'handled', id: C, position: 5, drained: false }],
        duration: 5,
      },
      false,
      { phase: 'COMMIT', more: true },
    ],
    [
      'DELIVER, stopping: outcomes still count',
      states.DELIVER,
      {
        type: 'delivered',
        outcomes: [{ type: 'handled', id: C, position: 5, drained: false }],
        duration: 5,
      },
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'COMMIT + committed',
      states.COMMIT,
      committedOf(updated(C, 9)),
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
      committedOf(),
      false,
      { phase: 'WAIT', idle: 0 },
    ],
    [
      'COMMIT (failed cycle) + committed',
      { ...states.COMMIT, failure: 'x', errors: 2 },
      committedOf(),
      false,
      { phase: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
    ],
    [
      'COMMIT + committed, stopping',
      states.COMMIT,
      committedOf(),
      true,
      { phase: 'COMMIT', final: true },
    ],
    [
      'final COMMIT + committed',
      { ...states.COMMIT, final: true },
      committedOf(),
      false,
      { phase: 'DONE' },
    ],
    [
      'COMMIT + a failed write: the cycle failed, back off',
      { ...states.COMMIT, errors: 2 },
      committedOf({ id: C, position: 9, outcome: 'failed', error: '429' }),
      false,
      { phase: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
    ],
    [
      'READ + the reported loss just found: DELIVER, then COMMIT at once',
      states.READ,
      readOf(reads({ retentionFence: 6, checkpoint: 6 })),
      false,
      { phase: 'DELIVER', more: false },
    ],
    [
      'DELIVER + loss reported: COMMIT, and read again at once',
      states.DELIVER,
      {
        type: 'delivered',
        outcomes: [{ type: 'reportedLost', id: C, recoveryTarget: 8 }],
        duration: 5,
      },
      false,
      { phase: 'COMMIT', more: true },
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
    [states.SEARCH, committedOf()],
    [states.DELIVER, { type: 'woken' }],
    [states.COMMIT, { type: 'delivered', outcomes: [], duration: 0 }],
  ])('rejects a result the phase cannot produce (%#)', (state, output) => {
    expect(() => step(state, output)).toThrow(/unexpected/);
  });
});

describe('loopModel: per-key effects', () => {
  const keyAfter = (state: LoopState, output: LoopOutput, id = C) =>
    step(state, output).state.keys.get(id);

  it('READ keeps what a key no longer admitted has earned, for COMMIT to store', () => {
    const keys = keysOf({
      scan: scanAt(9),
      dirty: 'handled',
      admittedAtRead: true,
      status: { type: 'BACKOFF', until: NOW + 1 },
    });
    expect(keyAfter({ ...states.READ, keys }, readOf(undefined, NONE))).toMatchObject({
      scan: scanAt(9),
      dirty: 'handled',
      admittedAtRead: false,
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

  it('READ stops a key whose cursor is missing, reports it, and drops its scan for good', () => {
    const keys = keysOf({ scan: scanAt(9), dirty: 'handled' });
    const state = { ...states.READ, keys };
    const next = step(state, readOf(reads({ cursors: new Map() })));
    expect(next.state.keys.get(C)).toMatchObject({
      status: { type: 'STOPPED' },
      scan: undefined,
      dirty: undefined,
    });
    expect(next.event.stopped).toEqual([{ id: C, reason: expect.stringMatching(/missing/) }]);
    // Nothing of a stopped key is written, not even at shutdown.
    const final = step({ ...states.COMMIT, keys: next.state.keys, final: true }, committedOf());
    expect(final.event.unsaved).toEqual([]);
  });

  it('READ stops every key when the storage is gone, instead of retrying', () => {
    const keys = keysOf(
      { scan: scanAt(9), dirty: 'handled' },
      { status: { type: 'BACKOFF', until: NOW + 9 } }
    );
    const output: LoopOutput = {
      type: 'read',
      admitted: OWNED,
      settled: NONE,
      at: NOW,
      storageLost: 'index ".kibana-pubsub-events" is missing',
    };
    const next = step({ ...states.READ, keys }, output);
    expect(next.state.phase).toBe('COMMIT');
    for (const id of [C, N]) {
      expect(next.state.keys.get(id)).toMatchObject({
        status: { type: 'STOPPED' },
        scan: undefined,
      });
    }
    expect(next.event.stopped).toHaveLength(2);
    expect(step(next.state as LoopState, committedOf()).state).toMatchObject({
      phase: 'WAIT',
      errors: 0,
    });
  });

  it('READ signals a replay when the saved position passed the scan of a key it kept', () => {
    const kept = keysOf({ scan: scanAt(4), admittedAtRead: true });
    const cursors = new Map([
      [C, cursor(6)],
      [N, cursor(4)],
    ]);
    expect(step({ ...states.READ, keys: kept }, readOf(reads({ cursors }))).event.replays).toEqual([
      { id: C, signal: 'ahead', position: 6 },
    ]);
    // Not for a key it was not admitted for at its last READ: someone else ran it meanwhile.
    const regained = keysOf({ scan: scanAt(4), admittedAtRead: false });
    expect(
      step({ ...states.READ, keys: regained }, readOf(reads({ cursors }))).event.replays
    ).toEqual([]);
  });

  it.each<[string, Partial<KeyRecord>, Partial<ReturnType<typeof reads>>, object]>([
    [
      'reads on from its scan position',
      { scan: scanAt(7) },
      {},
      { status: { type: 'READY' }, scan: scanAt(7) },
    ],
    [
      'stops when the log was replaced',
      { scan: scanAt(7, 'u0') },
      {},
      { status: { type: 'STOPPED' }, scan: undefined },
    ],
    [
      'waits when its position is above the checkpoint',
      { scan: scanAt(7) },
      { checkpoint: 5 },
      { status: { type: 'AHEAD', since: NOW }, scan: scanAt(7) },
    ],
  ])('READ validates a node-scope key against its own position: %s', (_, n, r, expected) => {
    const next = step({ ...states.READ, keys: keysOf({}, n) }, readOf(reads(r), NONE));
    expect(next.state.keys.get(N)).toMatchObject(expected);
    // Nothing about a node-scope key is a saved position.
    expect(next.state.keys.get(N)?.knownSavedPosition).toBe(-1);
  });

  it('a node-scope key that reported a loss continues after the fence and has nothing to commit', () => {
    const lost: Work = {
      kind: 'lost',
      id: N,
      generation: 'u1',
      lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
    };
    const delivering: LoopState = { ...states.DELIVER, work: [lost] };
    const outcomes: Outcome[] = [{ type: 'reportedLost', id: N, recoveryTarget: 6 }];
    const next = step(delivering, { type: 'delivered', outcomes, duration: 1 });
    expect(next.state).toMatchObject({ phase: 'COMMIT', more: true });
    expect(next.state.keys.get(N)?.scan).toEqual(scanAt(6));
    expect(planCommit(next.state.keys, config, NOW, true)).toEqual([]);
  });

  it('READ records the saved position it read', () => {
    expect(
      keyAfter(
        states.READ,
        readOf(
          reads({
            cursors: new Map([[C, cursor(6)]]),
          })
        )
      )
    ).toMatchObject({ knownSavedPosition: 6, scan: scanAt(6) });
  });

  it('SEARCH moves keys with nothing in their page to the page end', () => {
    const output = searchedOf([{ ok: true, events: [event(5, 'other')] }]);
    expect(keyAfter(states.SEARCH, output)?.scan).toEqual(scanAt(10));
  });

  it('DELIVER folds a failure into BACKOFF and reports it, keeping the handled prefix', () => {
    const next = step(states.DELIVER, {
      type: 'delivered',
      outcomes: [{ type: 'handled', id: C, position: 5, drained: false, failure }],
      duration: 5,
    });
    expect(next.state.keys.get(C)).toMatchObject({
      scan: scanAt(5),
      dirty: 'handled',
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

  it('COMMIT folds each acknowledged write; a failed one keeps its candidate', () => {
    const state: LoopState = {
      ...states.COMMIT,
      keys: keysOf({ scan: scanAt(9), dirty: 'handled' }, { scan: scanAt(7) }),
    };
    const next = step(
      state,
      committedOf(updated(N, 7), { id: C, position: 9, outcome: 'failed', error: '429' })
    );
    expect(next.state.keys.get(N)).toMatchObject({ knownSavedPosition: 7, knownSavedAt: NOW });
    expect(next.state.keys.get(C)).toMatchObject({ scan: scanAt(9), dirty: 'handled' });
    expect(next.event.failure?.error).toMatch(/could not store the position of "p.c:orders": 429/);
    expect(next.event.committed).toEqual({ duration: 5 });
  });

  it.each<[KeyRecord['dirty'], boolean]>([
    ['handled', true],
    ['reportedLost', true],
    // A position that was only scanned may have been stored by any node.
    [undefined, false],
  ])(
    'COMMIT signals a replay when a cluster-scope write of a %s position changed nothing: %s',
    (dirty, signalled) => {
      const state: LoopState = {
        ...states.COMMIT,
        keys: keysOf({ scan: scanAt(9), dirty }, { scan: scanAt(7), dirty }),
      };
      const next = step(
        state,
        committedOf(
          { id: C, position: 9, outcome: 'noop' },
          { id: N, position: 7, outcome: 'noop' }
        )
      );
      expect(next.event.replays).toEqual(signalled ? [{ id: C, signal: 'noop', position: 9 }] : []);
      expect(next.state.keys.get(C)).toMatchObject({ knownSavedPosition: 9, dirty: undefined });
    }
  );

  it('the final COMMIT reports what it could not save, then ends', () => {
    const final: LoopState = { ...states.COMMIT, final: true };
    const failedWrite = step(
      final,
      committedOf({ id: C, position: 9, outcome: 'failed', error: '429' })
    );
    const candidate = { id: C, generation: 'u1', position: 9 };
    expect(failedWrite).toMatchObject({
      state: { phase: 'DONE' },
      event: { unsaved: [candidate] },
    });
    const failedAction = step(final, { type: 'failed', error: 'timeout' });
    expect(failedAction).toMatchObject({
      state: { phase: 'DONE' },
      event: { unsaved: [candidate] },
    });
    expect(step(final, committedOf(updated(C, 9))).event.unsaved).toEqual([]);
  });

  it('COMMIT idles only until the earliest key backoff', () => {
    const keys = keysOf({ status: { type: 'BACKOFF', until: NOW + 3_000 } });
    const next = step({ ...states.COMMIT, keys }, committedOf());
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
