/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ConsumptionIO, ConsumptionOutcome, ConsumptionResult } from './io';
import { assertInvariants } from './invariants';
import { consumptionMachine } from './machine';
import { planCommit } from './consumer';
import type {
  ConsumerRecord,
  ConsumptionConfig,
  ConsumptionState,
  CursorWrite,
  NonTerminalState,
  StateName,
  StepOf,
  Work,
} from './state';
import { STEPS, SUCCESSORS } from './successors';
import { C, config, event, N, NONE, OWNED, reads, record, scanAt, timings } from './test_helpers';

const NOW = 100_000;
const consumersOf = (c: Partial<ConsumerRecord> = {}, n: Partial<ConsumerRecord> = {}) =>
  new Map([
    [C, record(c)],
    [N, record({ scan: scanAt(4), ...n })],
  ]);

const result = (
  outcome: ConsumptionOutcome | { type: 'retryable'; error: string },
  stopping = false
) => ({ ...outcome, stopping, sample: 0.5 } as ConsumptionResult);

const retryable = (error: string) => ({ type: 'retryable', error } as const);

const readOf = (r?: ReturnType<typeof reads>, admitted = OWNED, settled = NONE) =>
  ({ type: 'read', admitted, settled, at: NOW, reads: r } as const);

const searchedOf = (
  items: ReadonlyArray<
    { ok: true; events: ReturnType<typeof event>[] } | { ok: false; error: string }
  >,
  retentionFence = -1
) => ({ type: 'searched', items, retentionFence } as const);

const committedOf = (...writes: CursorWrite[]) =>
  ({ type: 'committed', writes, duration: 5 } as const);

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
};

/** In `state`, the action returned `outcome`: the transition, checked against the invariant. */
const step = (
  state: NonTerminalState,
  outcome: ConsumptionOutcome | { type: 'retryable'; error: string },
  stopping = false,
  stepConfig: ConsumptionConfig = config
) => {
  const stepOf = STEPS[state.controlState] as unknown as (
    state: NonTerminalState,
    io: ConsumptionIO,
    config: ConsumptionConfig
  ) => StepOf<StateName, ConsumptionOutcome>;
  const next = stepOf(state, {} as ConsumptionIO, stepConfig).transition(
    result(outcome, stopping),
    NOW
  );
  assertInvariants(stepConfig, next.state, state);
  return next;
};

/** Runs `step` from a state that must not be terminal. */
const then = (
  state: ConsumptionState,
  outcome: ConsumptionOutcome | { type: 'retryable'; error: string },
  stopping = false
) => {
  if (state.controlState === 'DONE') throw new Error('DONE has no step');
  return step(state, outcome, stopping);
};

describe('SUCCESSORS', () => {
  it('is the consumption graph', () => {
    expect(SUCCESSORS).toMatchInlineSnapshot(`
      Object {
        "COMMIT": Array [
          "WAIT",
          "FINAL_COMMIT",
        ],
        "DELIVER": Array [
          "COMMIT",
          "FINAL_COMMIT",
        ],
        "DONE": Array [],
        "FINAL_COMMIT": Array [
          "DONE",
        ],
        "READ": Array [
          "SEARCH",
          "COMMIT",
          "FINAL_COMMIT",
        ],
        "SEARCH": Array [
          "DELIVER",
          "COMMIT",
          "FINAL_COMMIT",
        ],
        "WAIT": Array [
          "READ",
          "COMMIT",
          "FINAL_COMMIT",
        ],
      }
    `);
  });
});

describe('consumption steps', () => {
  describe('in WAIT', () => {
    it.each<
      [
        string,
        ConsumptionOutcome | ReturnType<typeof retryable>,
        boolean,
        Partial<ConsumptionState>
      ]
    >([
      ['woken → READ', { type: 'woken' }, false, { controlState: 'READ' }],
      [
        'woken while stopping → FINAL_COMMIT',
        { type: 'woken' },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
      [
        'retryable → COMMIT, failed',
        retryable('503'),
        false,
        { controlState: 'COMMIT', more: false, failure: '503' },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        retryable('503'),
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, outcome, stopping, expected) => {
      const next = step(states.WAIT, outcome, stopping);
      expect(next.state).toMatchObject(expected);
      expect(next.event).toEqual([]);
    });
  });

  describe('in READ', () => {
    it.each<
      [
        string,
        ConsumptionOutcome | ReturnType<typeof retryable>,
        boolean,
        Partial<ConsumptionState>
      ]
    >([
      ['nothing readable → COMMIT', readOf(), false, { controlState: 'COMMIT', more: false }],
      [
        'behind the checkpoint → SEARCH, grouped by start',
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
        'at the checkpoint → COMMIT',
        readOf(reads({ checkpoint: 4 })),
        false,
        { controlState: 'COMMIT' },
      ],
      ['stopping → FINAL_COMMIT', readOf(reads()), true, { controlState: 'FINAL_COMMIT' }],
      [
        'retryable → COMMIT, failed',
        retryable('503'),
        false,
        { controlState: 'COMMIT', more: false, failure: '503' },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        retryable('503'),
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, outcome, stopping, expected) => {
      expect(step(states.READ, outcome, stopping).state).toMatchObject(expected);
    });

    it('storage_lost → stops every consumer and goes to COMMIT (not retried)', () => {
      const consumers = consumersOf(
        { scan: scanAt(9), dirty: 'handled' },
        { status: { type: 'BACKOFF', until: NOW + 9 }, attempts: 1 }
      );
      const next = step(
        { ...states.READ, consumers },
        {
          type: 'storage_lost',
          admitted: OWNED,
          settled: NONE,
          at: NOW,
          reason: 'index ".kibana_pubsub_events" is missing',
        }
      );
      expect(next.state.controlState).toBe('COMMIT');
      for (const id of [C, N]) {
        expect(next.state.consumers.get(id)).toMatchObject({
          status: { type: 'STOPPED' },
          scan: undefined,
        });
      }
      expect(next.event).toHaveLength(2);
      expect(then(next.state, committedOf()).state).toMatchObject({
        controlState: 'WAIT',
        errors: 0,
      });
    });

    it('a failed READ still commits what is due, then backs off', () => {
      // C handled 9, but its write failed in the last cycle: it is still dirty.
      const consumers = consumersOf({ scan: scanAt(9), knownSavedPosition: 4, dirty: 'handled' });
      const next = step({ ...states.READ, consumers }, retryable('503'));
      expect(next.state).toMatchObject({ controlState: 'COMMIT', failure: '503' });
      expect(planCommit(next.state.consumers, config, NOW, false)).toEqual([
        { id: C, indexUuid: 'u1', position: 9 },
      ]);
      const waited = then(next.state, committedOf(updated(C, 9)));
      expect(waited.state).toMatchObject({ controlState: 'WAIT', errors: 1, pause: 500, idle: 0 });
      expect(waited.state.consumers.get(C)).toMatchObject({
        knownSavedPosition: 9,
        dirty: undefined,
      });
      expect(waited.event).toEqual([
        { type: 'committed', duration: 5 },
        { type: 'cycleFailed', error: '503', delay: 500 },
      ]);
    });
  });

  describe('in SEARCH', () => {
    it.each<
      [
        string,
        ConsumptionOutcome | ReturnType<typeof retryable>,
        boolean,
        Partial<ConsumptionState>
      ]
    >([
      [
        'pages with events → DELIVER',
        searchedOf([{ ok: true, events: [event(5)] }]),
        false,
        { controlState: 'DELIVER', more: false, failure: undefined },
      ],
      [
        'fence passed the start → DELIVER the history loss',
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
        'failed sub-search → COMMIT, failed',
        searchedOf([{ ok: false, error: 'shard failure' }]),
        false,
        { controlState: 'COMMIT', failure: 'event search failed: shard failure' },
      ],
      [
        'retryable → COMMIT, failed',
        retryable('503'),
        false,
        { controlState: 'COMMIT', more: false, failure: '503' },
      ],
      ['stopping → FINAL_COMMIT', searchedOf([]), true, { controlState: 'FINAL_COMMIT' }],
    ])('%s', (_, outcome, stopping, expected) => {
      expect(step(states.SEARCH, outcome, stopping).state).toMatchObject(expected);
    });

    it('moves the scan of a consumer whose topic had no events on the page', () => {
      const next = step(states.SEARCH, searchedOf([{ ok: true, events: [event(5, 'other')] }]));
      expect(next.state.controlState).toBe('COMMIT');
      expect(next.state.consumers.get(C)?.scan).toEqual(scanAt(10));
    });

    it('index_replaced → COMMIT, and WAIT the minimum pause before the next READ', () => {
      const next = step(states.SEARCH, { type: 'index_replaced' });
      expect(next.state).toMatchObject({ controlState: 'COMMIT', more: true });
      expect(next.state).not.toHaveProperty('failure');
      expect(then(next.state, committedOf()).state).toMatchObject({
        controlState: 'WAIT',
        errors: 0,
        pause: timings.minCycleInterval,
        idle: 0,
      });
    });

    it('a failed sub-search fails the cycle after the work the others found: DELIVER, COMMIT, back off', () => {
      const search = {
        ...states.SEARCH,
        consumers: consumersOf({ scan: scanAt(4) }, { scan: scanAt(6) }),
        groups: [
          { from: 4, keys: [{ id: C, topic: 'orders' }] },
          { from: 6, keys: [{ id: N, topic: 'orders' }] },
        ],
      };
      const delivering = step(
        search,
        searchedOf([
          { ok: true, events: [event(5)] },
          { ok: false, error: 'shard failure' },
        ])
      );
      expect(delivering.state).toMatchObject({
        controlState: 'DELIVER',
        failure: 'event search failed: shard failure',
      });
      const committing = then(delivering.state, {
        type: 'delivered',
        outcomes: [{ type: 'handled', id: C, position: 10, drained: true }],
        duration: 5,
      });
      expect(committing.state).toMatchObject({
        controlState: 'COMMIT',
        failure: 'event search failed: shard failure',
      });
      const waiting = then(committing.state, committedOf(updated(C, 10)));
      expect(waiting.state).toMatchObject({ controlState: 'WAIT', errors: 1, pause: 500, idle: 0 });
      expect(waiting.event).toContainEqual({
        type: 'cycleFailed',
        error: 'event search failed: shard failure',
        delay: 500,
      });
    });
  });

  describe('in DELIVER', () => {
    it.each<
      [
        string,
        ConsumptionOutcome | ReturnType<typeof retryable>,
        boolean,
        Partial<ConsumptionState>
      ]
    >([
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
        'stopping → folds the outcomes, then FINAL_COMMIT',
        {
          type: 'delivered',
          outcomes: [{ type: 'handled', id: C, position: 5, drained: false }],
          duration: 5,
        },
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
      [
        'retryable → COMMIT, failed',
        retryable('boom'),
        false,
        { controlState: 'COMMIT', more: false, failure: 'boom' },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        retryable('boom'),
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, outcome, stopping, expected) => {
      const next = step(states.DELIVER, outcome, stopping);
      expect(next.state).toMatchObject(expected);
      if (stopping && outcome.type === 'delivered') {
        expect(next.state.consumers.get(C)).toMatchObject({ scan: scanAt(5), dirty: 'handled' });
      }
    });

    it('a failed DELIVER still commits what is due, then backs off', () => {
      const consumers = consumersOf({ scan: scanAt(4), knownSavedPosition: 2, knownSavedAt: 0 });
      const next = step({ ...states.DELIVER, consumers }, retryable('boom'));
      // The scanned advance is lazily due: COMMIT stores it before the backoff.
      expect(planCommit(next.state.consumers, config, NOW, false)).toEqual([
        { id: C, indexUuid: 'u1', position: 4 },
      ]);
      expect(then(next.state, committedOf(updated(C, 4))).state).toMatchObject({
        controlState: 'WAIT',
        errors: 1,
        pause: 500,
      });
    });

    it('emits consumerFailed and the delivered duration and slowest consumer', () => {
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
    it.each<
      [
        string,
        ConsumptionState & { controlState: 'COMMIT' },
        ConsumptionOutcome | ReturnType<typeof retryable>,
        boolean,
        Partial<ConsumptionState>
      ]
    >([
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
        'committed with more → WAIT (idle: 0)',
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
        'committed after a failed cycle → WAIT with backoff',
        { ...states.COMMIT, errors: 2, failure: 'x' },
        committedOf(updated(C, 9)),
        false,
        { controlState: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
      ],
      [
        'a failed write → WAIT with backoff',
        { ...states.COMMIT, errors: 2 },
        committedOf({ id: C, position: 9, outcome: 'failed', error: '429' }),
        false,
        { controlState: 'WAIT', errors: 3, pause: 2_000, idle: 0 },
      ],
      [
        'retryable → WAIT with backoff',
        states.COMMIT,
        retryable('503'),
        false,
        { controlState: 'WAIT', errors: 1, pause: 500, idle: 0 },
      ],
      [
        'retryable while stopping → FINAL_COMMIT',
        states.COMMIT,
        retryable('503'),
        true,
        { controlState: 'FINAL_COMMIT' },
      ],
    ])('%s', (_, state, outcome, stopping, expected) => {
      expect(step(state, outcome, stopping).state).toMatchObject(expected);
    });

    it('idles only until the earliest consumer backoff expires', () => {
      const consumers = consumersOf({
        status: { type: 'BACKOFF', until: NOW + 3_000 },
        attempts: 1,
      });
      const next = step({ ...states.COMMIT, consumers }, committedOf());
      expect(next.state).toMatchObject({
        controlState: 'WAIT',
        idle: 3_000 - timings.minCycleInterval,
      });
    });
  });

  describe('in FINAL_COMMIT', () => {
    const candidate = { id: C, indexUuid: 'u1', position: 9 };

    it.each<[string, ConsumptionOutcome | ReturnType<typeof retryable>, unknown[]]>([
      [
        'all committed → DONE, nothing unsaved',
        committedOf(updated(C, 9)),
        [{ type: 'committed', duration: 5 }],
      ],
      [
        'a failed write → DONE, reporting it unsaved',
        committedOf({ id: C, position: 9, outcome: 'failed', error: '429' }),
        [
          { type: 'committed', duration: 5 },
          { type: 'unsavedAtShutdown', candidate },
        ],
      ],
      [
        'retryable → DONE, reporting the failure and what is unsaved',
        retryable('timeout'),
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
});

describe('consumptionMachine', () => {
  const io = {} as ConsumptionIO;
  const machine = consumptionMachine(io, config, consumersOf());

  it('starts in READ and has no action in DONE', () => {
    expect(machine.initialState.controlState).toBe('READ');
    expect(machine.next({ controlState: 'DONE', consumers: consumersOf() })).toBeNull();
  });

  it.each<[string, Parameters<typeof machine.model>[1]]>([
    ['a throwing transition', { ok: true, value: result({ type: 'woken' }), completedAt: NOW }],
    ['a rejected action', { ok: false, error: new Error('bug'), completedAt: NOW }],
  ])('reports %s and waits the backpressure cap, not a silent end', (_, actionResult) => {
    const next = machine.model(states.READ, actionResult);
    expect(next.state).toMatchObject({
      controlState: 'WAIT',
      errors: 1,
      pause: timings.backpressureCap,
      idle: 0,
    });
    expect(next.event).toEqual([
      {
        type: 'cycleFailed',
        error: expect.stringMatching(/^pubsub consumption step failed: /),
        delay: timings.backpressureCap,
      },
    ]);
  });
});
