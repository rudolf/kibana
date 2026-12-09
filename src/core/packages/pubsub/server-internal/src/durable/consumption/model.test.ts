/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { consumptionMachine, consumptionModel } from './model';
import type { ConsumptionActions } from './next';
import type {
  ConsumerRecord,
  ConsumptionOutcome,
  ConsumptionResult,
  ConsumptionState,
  CursorWrite,
  SearchItem,
  Work,
} from './state';
import { C, config, event, N, NONE, OWNED, reads, record, scanAt, timings } from './test_helpers';

const NOW = 100_000;
const consumersOf = (c: Partial<ConsumerRecord> = {}, n: Partial<ConsumerRecord> = {}) =>
  new Map([
    [C, record(c)],
    [N, record({ scan: scanAt(4), ...n })],
  ]);

const result = (outcome: ConsumptionOutcome, stopping = false): ConsumptionResult => ({
  ...outcome,
  stopping,
  sample: 0.5,
});

const readOf = (
  r?: ReturnType<typeof reads>,
  admitted = OWNED,
  settled = NONE
): ConsumptionOutcome => ({
  type: 'read',
  admitted,
  settled,
  at: NOW,
  reads: r,
});

const searchedOf = (items: readonly SearchItem[], retentionFence = -1): ConsumptionOutcome => ({
  type: 'searched',
  items,
  retentionFence,
});

const committedOf = (...writes: CursorWrite[]): ConsumptionOutcome => ({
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
  indexUuid: 'u1',
  events: [event(5), event(7)],
  scannedTo: 10,
  attempt: 1,
};

const failure = { what: 'handling event "e5"', error: 'boom', timedOut: false };

const states = {
  WAIT: { controlState: 'WAIT', consumers: consumersOf(), errors: 0, pause: 0, idle: 0 } as const,
  READ: { controlState: 'READ', consumers: consumersOf(), errors: 0 } as const,
  SEARCH: {
    controlState: 'SEARCH',
    consumers: consumersOf({ scan: scanAt(4) }, { scan: scanAt(4) }),
    errors: 0,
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
  } as const,
  DELIVER: {
    controlState: 'DELIVER',
    consumers: consumersOf({ scan: scanAt(4), knownSavedPosition: 4 }),
    errors: 0,
    work: [work],
    more: false,
  } as const,
  COMMIT: {
    controlState: 'COMMIT',
    consumers: consumersOf({ scan: scanAt(9), dirty: 'handled' }),
    errors: 0,
    more: false,
  } as const,
  FINAL_COMMIT: {
    controlState: 'FINAL_COMMIT',
    consumers: consumersOf({ scan: scanAt(9), dirty: 'handled' }),
  } as const,
  DONE: {
    controlState: 'DONE',
    consumers: consumersOf(),
  } as const,
};

const step = (state: ConsumptionState, outcome: ConsumptionOutcome, stopping = false) =>
  consumptionModel(config, state, result(outcome, stopping), NOW);

describe('consumptionModel', () => {
  describe('in WAIT', () => {
    it.each<[string, ConsumptionOutcome, boolean, Partial<ConsumptionState>, unknown[]]>([
      ['woken → READ', { type: 'woken' }, false, { controlState: 'READ' }, []],
      [
        'woken while stopping → FINAL_COMMIT',
        { type: 'woken' },
        true,
        { controlState: 'FINAL_COMMIT' },
        [],
      ],
      [
        'retryable → WAIT with backoff',
        { type: 'retryable', error: '503' },
        false,
        { controlState: 'WAIT', errors: 1, pause: 500, idle: 0 },
        [{ type: 'cycleFailed', error: '503', delay: 500 }],
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        { type: 'retryable', error: '503' },
        true,
        { controlState: 'FINAL_COMMIT' },
        [],
      ],
    ])('%s', (_, outcome, stopping, expectedState, expectedEvents) => {
      const next = step(states.WAIT, outcome, stopping);
      expect(next.state).toMatchObject(expectedState);
      expect(next.event).toEqual(expectedEvents);
    });
  });

  describe('in READ', () => {
    it.each<[string, ConsumptionOutcome, boolean, Partial<ConsumptionState>]>([
      ['nothing readable → COMMIT', readOf(), false, { controlState: 'COMMIT', more: false }],
      [
        'behind checkpoint → SEARCH grouped by start',
        readOf(reads()),
        false,
        {
          controlState: 'SEARCH',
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
        'at checkpoint → COMMIT',
        readOf(reads({ checkpoint: 4 })),
        false,
        { controlState: 'COMMIT' },
      ],
      ['stopping → FINAL_COMMIT', readOf(reads()), true, { controlState: 'FINAL_COMMIT' }],
      [
        'retryable → WAIT with backoff',
        { type: 'retryable', error: '503' },
        false,
        { controlState: 'WAIT', errors: 1, pause: 500, idle: 0 },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        { type: 'retryable', error: '503' },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, outcome, stopping, expectedState) => {
      expect(step(states.READ, outcome, stopping).state).toMatchObject(expectedState);
    });

    it('storage_lost → stops every consumer and goes to COMMIT (not retried)', () => {
      const consumers = consumersOf(
        { scan: scanAt(9), dirty: 'handled' },
        { status: { type: 'BACKOFF', until: NOW + 9 } }
      );
      const next = step(
        { ...states.READ, consumers },
        { type: 'storage_lost', reason: 'index ".kibana_pubsub_events" is missing' }
      );
      expect(next.state.controlState).toBe('COMMIT');
      for (const id of [C, N]) {
        expect(next.state.consumers.get(id)).toMatchObject({
          status: { type: 'STOPPED' },
          scan: undefined,
        });
      }
      expect(next.event).toHaveLength(2);
      expect(step(next.state, committedOf()).state).toMatchObject({
        controlState: 'WAIT',
        errors: 0,
      });
    });
  });

  describe('in SEARCH', () => {
    it.each<[string, ConsumptionOutcome, boolean, Partial<ConsumptionState>]>([
      [
        'pages with events → DELIVER',
        searchedOf([{ ok: true, events: [event(5)] }]),
        false,
        { controlState: 'DELIVER', more: false },
      ],
      [
        'fence passed start → DELIVER history loss',
        searchedOf([{ ok: true, events: [event(7)] }], 6),
        false,
        {
          controlState: 'DELIVER',
          more: false,
          work: [
            {
              kind: 'lost',
              id: C,
              indexUuid: 'u1',
              lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
            },
            {
              kind: 'lost',
              id: N,
              indexUuid: 'u1',
              lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
            },
          ],
        },
      ],
      [
        'empty page → COMMIT',
        searchedOf([{ ok: true, events: [] }]),
        false,
        { controlState: 'COMMIT', more: false },
      ],
      [
        'index_replaced → READ at once',
        { type: 'index_replaced' },
        false,
        { controlState: 'READ' },
      ],
      [
        'failed sub-search → WAIT with backoff',
        searchedOf([{ ok: false, error: 'shard failure' }]),
        false,
        { controlState: 'WAIT', errors: 1, pause: 500 },
      ],
      [
        'retryable → WAIT with backoff',
        { type: 'retryable', error: '503' },
        false,
        { controlState: 'WAIT', errors: 1, pause: 500 },
      ],
      ['stopping → FINAL_COMMIT', searchedOf([]), true, { controlState: 'FINAL_COMMIT' }],
    ])('%s', (_, outcome, stopping, expectedState) => {
      expect(step(states.SEARCH, outcome, stopping).state).toMatchObject(expectedState);
    });

    it('advances scan for consumers whose topic had no events on the page', () => {
      const next = step(states.SEARCH, searchedOf([{ ok: true, events: [event(5, 'other')] }]));
      expect(next.state.controlState).toBe('COMMIT');
      expect(next.state.consumers.get(C)?.scan).toEqual(scanAt(10));
    });
  });

  describe('in DELIVER', () => {
    it.each<[string, ConsumptionOutcome, boolean, Partial<ConsumptionState>]>([
      [
        'all handled → COMMIT (more: false)',
        {
          type: 'delivered',
          outcomes: [{ type: 'handled', id: C, position: 10, drained: true }],
          duration: 5,
        },
        false,
        { controlState: 'COMMIT', more: false },
      ],
      [
        'cut short → COMMIT (more: true)',
        {
          type: 'delivered',
          outcomes: [{ type: 'handled', id: C, position: 5, drained: false }],
          duration: 5,
        },
        false,
        { controlState: 'COMMIT', more: true },
      ],
      [
        'loss reported → COMMIT (more: true)',
        {
          type: 'delivered',
          outcomes: [{ type: 'reportedLost', id: C, recoveryTarget: 8 }],
          duration: 5,
        },
        false,
        { controlState: 'COMMIT', more: true },
      ],
      [
        'stopping → folds outcomes first, then FINAL_COMMIT',
        {
          type: 'delivered',
          outcomes: [{ type: 'handled', id: C, position: 5, drained: false }],
          duration: 5,
        },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
      [
        'retryable → WAIT with backoff',
        { type: 'retryable', error: 'boom' },
        false,
        { controlState: 'WAIT', errors: 1, pause: 500 },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        { type: 'retryable', error: 'boom' },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, outcome, stopping, expectedState) => {
      const next = step(states.DELIVER, outcome, stopping);
      expect(next.state).toMatchObject(expectedState);
      if (stopping && outcome.type === 'delivered') {
        expect(next.state.consumers.get(C)).toMatchObject({ scan: scanAt(5), dirty: 'handled' });
      }
    });

    it('emits consumerFailed and delivered duration/slowest events', () => {
      const next = step(states.DELIVER, {
        type: 'delivered',
        outcomes: [{ type: 'handled', id: C, position: 5, drained: false, failure }],
        duration: 2_500,
        slowest: C,
      });
      expect(next.event).toEqual([
        { type: 'consumerFailed', failure: { id: C, ...failure, attempt: 1, delay: 2_500 } },
        { type: 'delivered', duration: 2_500, slowest: C },
      ]);
    });
  });

  describe('in COMMIT', () => {
    it.each<[string, ConsumptionState, ConsumptionOutcome, boolean, Partial<ConsumptionState>]>([
      [
        'committed → WAIT (minCycleInterval + idle)',
        states.COMMIT,
        committedOf(updated(C, 9)),
        false,
        {
          controlState: 'WAIT',
          errors: 0,
          pause: timings.minCycleInterval,
          idle: timings.heartbeatInterval - timings.minCycleInterval,
        },
      ],
      [
        'committed with more=true → WAIT (idle: 0)',
        { ...states.COMMIT, more: true },
        committedOf(),
        false,
        { controlState: 'WAIT', idle: 0 },
      ],
      [
        'committed while stopping → FINAL_COMMIT',
        states.COMMIT,
        committedOf(),
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
      [
        'failed write → WAIT with backoff',
        { ...states.COMMIT, errors: 2 },
        committedOf({ id: C, position: 9, outcome: 'failed', error: '429' }),
        false,
        { controlState: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
      ],
      [
        'retryable → WAIT with backoff',
        states.COMMIT,
        { type: 'retryable', error: '503' },
        false,
        { controlState: 'WAIT', errors: 1, pause: 500, idle: 0 },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        states.COMMIT,
        { type: 'retryable', error: '503' },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, state, outcome, stopping, expectedState) => {
      expect(step(state, outcome, stopping).state).toMatchObject(expectedState);
    });

    it('idles only until the earliest consumer backoff expires', () => {
      const consumers = consumersOf({ status: { type: 'BACKOFF', until: NOW + 3_000 } });
      const next = step({ ...states.COMMIT, consumers }, committedOf());
      expect(next.state).toMatchObject({
        controlState: 'WAIT',
        idle: 3_000 - timings.minCycleInterval,
      });
    });
  });

  describe('in FINAL_COMMIT', () => {
    const candidate = { id: C, indexUuid: 'u1', position: 9 };

    it.each<[string, ConsumptionOutcome, unknown[]]>([
      [
        'all committed → DONE with no unsaved',
        committedOf(updated(C, 9)),
        [{ type: 'committed', duration: 5 }],
      ],
      [
        'failed write → DONE reporting unsavedAtShutdown',
        committedOf({ id: C, position: 9, outcome: 'failed', error: '429' }),
        [
          { type: 'committed', duration: 5 },
          { type: 'unsavedAtShutdown', candidate },
        ],
      ],
      [
        'retryable error → DONE reporting cycleFailed and unsavedAtShutdown',
        { type: 'retryable', error: 'timeout' },
        [
          { type: 'cycleFailed', error: 'timeout', delay: 0 },
          { type: 'unsavedAtShutdown', candidate },
        ],
      ],
    ])('%s', (_, outcome, expectedEvents) => {
      const next = step(states.FINAL_COMMIT, outcome);
      expect(next.state.controlState).toBe('DONE');
      expect(next.event).toEqual(expectedEvents);
    });
  });

  describe('in DONE', () => {
    it('stays DONE with no events', () => {
      const next = step(states.DONE, { type: 'woken' });
      expect(next.state).toEqual(states.DONE);
      expect(next.event).toEqual([]);
    });
  });

  it.each<[ConsumptionState, ConsumptionOutcome]>([
    [states.WAIT, readOf()],
    [states.READ, { type: 'woken' }],
    [states.SEARCH, committedOf()],
    [states.DELIVER, { type: 'woken' }],
    [states.COMMIT, { type: 'delivered', outcomes: [], duration: 0 }],
    [states.FINAL_COMMIT, { type: 'woken' }],
  ])('rejects a result the controlState cannot produce (%#)', (state, outcome) => {
    expect(() => step(state, outcome)).toThrow(/unexpected/);
  });
});

describe('consumptionMachine', () => {
  const noop = async () => result({ type: 'woken' });
  const actions: ConsumptionActions = {
    wait: () => noop,
    read: () => noop,
    search: () => noop,
    deliver: () => noop,
    commit: () => noop,
  };
  const machine = consumptionMachine(actions, config, consumersOf());

  it('starts in READ and returns null from next in DONE', () => {
    expect(machine.initialState.controlState).toBe('READ');
    expect(machine.next(states.DONE)).toBeNull();
  });

  it('turns a throwing model into a reported cycleFailed and a capped wait, not a silent end', () => {
    const next = machine.model(states.READ, {
      ok: true,
      value: result({ type: 'woken' }),
      completedAt: NOW,
    });
    expect(next.state).toMatchObject({
      controlState: 'WAIT',
      errors: 1,
      pause: timings.backpressureCap,
      idle: 0,
    });
    expect(next.event).toEqual([
      {
        type: 'cycleFailed',
        error: expect.stringMatching(/model failed: unexpected woken result in READ/),
        delay: timings.backpressureCap,
      },
    ]);
  });

  it('treats a rejected action as retryable', () => {
    const next = machine.model(states.READ, {
      ok: false,
      error: new Error('bug'),
      completedAt: NOW,
    });
    expect(next.state).toMatchObject({ controlState: 'WAIT', errors: 1, pause: 500 });
    expect(next.event).toEqual([{ type: 'cycleFailed', error: 'bug', delay: 500 }]);
  });
});
