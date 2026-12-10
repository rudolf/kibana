/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { PAGE_SIZE } from '../constants';
import {
  afterCommit,
  afterDeliver,
  afterRead,
  afterSearch,
  planCommit,
  readableIds,
  STATUS_SUCCESSORS,
  type ReadInput,
  type SearchInput,
} from './consumer';
import type { ConsumerInfo, ConsumerRecord, CursorWrite, Outcome } from './state';
import { idleFor } from './steps/commit';
import { unfinished } from './steps/deliver';
import { groupByStart } from './steps/read';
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
} from './test_helpers';

const cluster: ConsumerInfo = { id: C, topic: 'orders', cluster: true };
const node: ConsumerInfo = { id: N, topic: 'orders', cluster: false };
const NOW = 100_000;
const failure = { what: 'handling event "e5"', error: 'boom', timedOut: false };
const timeoutFailure = { what: 'handling event "e5"', error: 'timed out', timedOut: true };

const readInput = (overrides: Partial<ReadInput> = {}): ReadInput => ({
  admitted: true,
  settled: false,
  at: NOW,
  now: NOW,
  reads: reads(),
  ...overrides,
});

const searchInput = (overrides: Partial<SearchInput> = {}): SearchInput => ({
  indexUuid: 'u1',
  checkpoint: 10,
  from: 4,
  page: [event(5), event(7)],
  fence: -1,
  ...overrides,
});

describe('STATUS_SUCCESSORS', () => {
  it('is the consumer status graph', () => {
    expect(STATUS_SUCCESSORS).toMatchInlineSnapshot(`
      Object {
        "AHEAD": Array [
          "AHEAD",
          "READY",
          "STOPPED",
        ],
        "BACKOFF": Array [
          "BACKOFF",
          "READY",
          "AHEAD",
          "STOPPED",
        ],
        "HUNG": Array [
          "HUNG",
          "BACKOFF",
          "STOPPED",
        ],
        "READY": Array [
          "READY",
          "AHEAD",
          "BACKOFF",
          "HUNG",
          "STOPPED",
        ],
        "STOPPED": Array [
          "STOPPED",
        ],
      }
    `);
  });
});

/**
 * Every row of the per-consumer lifecycle table (sam_restructure_plan.md §2.4).
 */
describe("one consumer's lifecycle", () => {
  describe('after READ', () => {
    const AHEAD_SINCE = 1_000;

    it.each<
      [
        string,
        ConsumerInfo,
        ConsumerRecord,
        ReadInput,
        Partial<ConsumerRecord>,
        { behind?: number; events?: unknown[] }
      ]
    >([
      [
        'storage lost → STOPPED (drops scan and dirty)',
        cluster,
        record({
          scan: scanAt(9),
          dirty: 'handled',
          status: { type: 'BACKOFF', until: NOW + 1 },
          attempts: 1,
        }),
        readInput({ reads: undefined, storageLost: 'gone' }),
        { status: { type: 'STOPPED', reason: 'gone' }, scan: undefined, dirty: undefined },
        { behind: undefined, events: [{ type: 'consumerStopped', id: C, reason: 'gone' }] },
      ],
      [
        'storage lost when STOPPED already → unchanged, no event',
        cluster,
        record({ status: { type: 'STOPPED', reason: 'earlier' } }),
        readInput({ reads: undefined, storageLost: 'gone' }),
        { status: { type: 'STOPPED', reason: 'earlier' } },
        { behind: undefined, events: [] },
      ],
      [
        'missing cursor → STOPPED (drops scan and dirty)',
        cluster,
        record({ scan: scanAt(9), dirty: 'handled' }),
        readInput({ reads: reads({ cursors: new Map() }) }),
        {
          status: { type: 'STOPPED', reason: expect.stringMatching(/missing/) },
          scan: undefined,
          dirty: undefined,
        },
        {
          behind: undefined,
          events: [{ type: 'consumerStopped', id: C, reason: expect.stringMatching(/missing/) }],
        },
      ],
      [
        'cursor of another events index → STOPPED',
        cluster,
        record(),
        readInput({ reads: reads({ cursors: new Map([[C, cursor(4, 'old')]]) }) }),
        { status: { type: 'STOPPED', reason: expect.stringMatching(/old/) }, scan: undefined },
        {
          behind: undefined,
          events: [{ type: 'consumerStopped', id: C, reason: expect.stringMatching(/old/) }],
        },
      ],
      [
        'saved > checkpoint → AHEAD(now)',
        cluster,
        record(),
        readInput({ reads: reads({ cursors: new Map([[C, cursor(12)]]) }), now: 500 }),
        { status: { type: 'AHEAD', since: 500 } },
        { behind: undefined, events: [] },
      ],
      [
        'AHEAD within failoverGrace → stays AHEAD(since)',
        cluster,
        record({ status: { type: 'AHEAD', since: AHEAD_SINCE } }),
        readInput({
          reads: reads({ cursors: new Map([[C, cursor(12)]]) }),
          now: AHEAD_SINCE + timings.failoverGrace - 1,
        }),
        { status: { type: 'AHEAD', since: AHEAD_SINCE } },
        { behind: undefined, events: [] },
      ],
      [
        'AHEAD past failoverGrace → STOPPED',
        cluster,
        record({ status: { type: 'AHEAD', since: AHEAD_SINCE } }),
        readInput({
          reads: reads({ cursors: new Map([[C, cursor(12)]]) }),
          now: AHEAD_SINCE + timings.failoverGrace,
        }),
        {
          status: { type: 'STOPPED', reason: expect.stringMatching(/above the checkpoint/) },
          scan: undefined,
        },
        {
          behind: undefined,
          events: [
            {
              type: 'consumerStopped',
              id: C,
              reason: expect.stringMatching(/above the checkpoint/),
            },
          ],
        },
      ],
      [
        'BACKOFF with until not passed → unchanged',
        cluster,
        record({ status: { type: 'BACKOFF', until: NOW + 1 } }),
        readInput(),
        { status: { type: 'BACKOFF', until: NOW + 1 }, admittedAtRead: true },
        { behind: undefined, events: [] },
      ],
      [
        'BACKOFF with until passed → READY, scan from cursor',
        cluster,
        record({ status: { type: 'BACKOFF', until: NOW } }),
        readInput(),
        { status: { type: 'READY' }, scan: scanAt(4), knownSavedPosition: 4 },
        { behind: 4, events: [] },
      ],
      [
        'HUNG unsettled → unchanged',
        cluster,
        record({ status: { type: 'HUNG', since: 0, until: NOW } }),
        readInput({ settled: false }),
        { status: { type: 'HUNG', since: 0, until: NOW } },
        { behind: undefined, events: [] },
      ],
      [
        'HUNG settled while backoff not passed → BACKOFF(until)',
        cluster,
        record({ status: { type: 'HUNG', since: 0, until: NOW + 50 } }),
        readInput({ settled: true }),
        { status: { type: 'BACKOFF', until: NOW + 50 } },
        { behind: undefined, events: [] },
      ],
      [
        'HUNG settled after backoff passed → READY, validated',
        cluster,
        record({ status: { type: 'HUNG', since: 0, until: NOW } }),
        readInput({ settled: true }),
        { status: { type: 'READY' }, scan: scanAt(4) },
        { behind: 4, events: [] },
      ],
      [
        'not admitted (cluster scope) → unchanged, keeps earned scan and dirty',
        cluster,
        record({ scan: scanAt(9), dirty: 'handled', admittedAtRead: true }),
        readInput({ admitted: false }),
        { scan: scanAt(9), dirty: 'handled', admittedAtRead: false },
        { behind: undefined, events: [] },
      ],
      [
        'READY behind checkpoint → READY, scan from max(saved, scan)',
        cluster,
        record({ scan: scanAt(7) }),
        readInput(),
        { status: { type: 'READY' }, scan: scanAt(7), knownSavedPosition: 4 },
        { behind: 7, events: [] },
      ],
      [
        'ignores scan from another index or above checkpoint',
        cluster,
        record({ scan: scanAt(12) }),
        readInput(),
        { status: { type: 'READY' }, scan: scanAt(4) },
        { behind: 4, events: [] },
      ],
      [
        'READY at checkpoint → READY, not behind',
        cluster,
        record(),
        readInput({ reads: reads({ checkpoint: 4 }) }),
        { status: { type: 'READY' }, scan: scanAt(4) },
        { behind: undefined, events: [] },
      ],
      [
        'AHEAD back under checkpoint → clears AHEAD to READY',
        cluster,
        record({ status: { type: 'AHEAD', since: 0 } }),
        readInput(),
        { status: { type: 'READY' }, scan: scanAt(4) },
        { behind: 4, events: [] },
      ],
      [
        'kept cluster key with cursor > scan → emits replay ahead',
        cluster,
        record({ scan: scanAt(4), admittedAtRead: true }),
        readInput({ reads: reads({ cursors: new Map([[C, cursor(6)]]) }) }),
        { status: { type: 'READY' }, scan: scanAt(6), knownSavedPosition: 6 },
        {
          behind: 6,
          events: [{ type: 'replayDetected', replay: { id: C, signal: 'ahead', position: 6 } }],
        },
      ],
      [
        'regained cluster key with cursor > scan → no replay signal',
        cluster,
        record({ scan: scanAt(4), admittedAtRead: false }),
        readInput({ reads: reads({ cursors: new Map([[C, cursor(6)]]) }) }),
        { status: { type: 'READY' }, scan: scanAt(6), knownSavedPosition: 6 },
        { behind: 6, events: [] },
      ],
      [
        'node scope validates in-memory scan without admission or cursor',
        node,
        record({ scan: scanAt(7) }),
        readInput({ admitted: false }),
        { status: { type: 'READY' }, scan: scanAt(7), knownSavedPosition: -1 },
        { behind: 7, events: [] },
      ],
      [
        'node scope stops when events index UUID changed',
        node,
        record({ scan: scanAt(7, 'old') }),
        readInput({ admitted: false }),
        { status: { type: 'STOPPED', reason: expect.stringMatching(/old/) }, scan: undefined },
        {
          behind: undefined,
          events: [{ type: 'consumerStopped', id: N, reason: expect.stringMatching(/old/) }],
        },
      ],
      [
        'node scope waits in AHEAD when its scan is above the checkpoint',
        node,
        record({ scan: scanAt(7) }),
        readInput({ admitted: false, reads: reads({ checkpoint: 5 }) }),
        { status: { type: 'AHEAD', since: NOW }, scan: scanAt(7) },
        { behind: undefined, events: [] },
      ],
    ])('%s', (_, info, before, input, expectedRecord, expectedMeta) => {
      const step = afterRead(before, info, input, timings);
      expect(step.record).toMatchObject(expectedRecord);
      expect(step.searchFrom).toBe(expectedMeta.behind);
      if (expectedMeta.events !== undefined) {
        expect(step.events ?? []).toEqual(expectedMeta.events);
      }
    });

    it('emits consumerStuck once per noProgressWarning interval while failing or hung', () => {
      const later = timings.noProgressWarning + 1;
      const first = afterRead(
        record({ attempts: 2, lastProgressAt: 0 }),
        cluster,
        readInput({ reads: undefined, now: later }),
        timings
      );
      expect(first.events).toEqual([{ type: 'consumerStuck', id: C }]);
      expect(first.record.warnedAt).toBe(later);

      const again = afterRead(
        first.record,
        cluster,
        readInput({ reads: undefined, now: later + 1 }),
        timings
      );
      expect(again.events ?? []).toEqual([]);
    });
  });

  describe('after SEARCH', () => {
    const ready = record({ scan: scanAt(4), attempts: 1 });
    const fullPage: readonly [ReturnType<typeof event>, ...Array<ReturnType<typeof event>>] = [
      event(5),
      ...Array.from({ length: PAGE_SIZE - 1 }, (_, i) => event(6 + i)),
    ];

    it.each<[string, SearchInput, Partial<ConsumerRecord>, unknown]>([
      [
        'fence > start → work: report start+1..fence lost',
        searchInput({ fence: 6 }),
        { scan: scanAt(4) },
        {
          kind: 'lost',
          id: C,
          indexUuid: 'u1',
          lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 },
        },
      ],
      [
        'events on a short page → work through the checkpoint',
        searchInput({ fence: 4 }),
        { scan: scanAt(4) },
        {
          kind: 'events',
          id: C,
          indexUuid: 'u1',
          events: [event(5), event(7)],
          scannedTo: 10,
          attempt: 2,
        },
      ],
      [
        'events on a full page → work through the last event',
        searchInput({ page: fullPage }),
        { scan: scanAt(4) },
        {
          kind: 'events',
          id: C,
          indexUuid: 'u1',
          events: fullPage,
          scannedTo: 4 + PAGE_SIZE,
          attempt: 2,
        },
      ],
      [
        'no events for this topic on the page → scanned through the page end',
        searchInput({ page: [event(5, 'other')] }),
        { status: { type: 'READY' }, scan: scanAt(10) },
        undefined,
      ],
    ])('%s', (_, input, expectedRecord, expectedWork) => {
      const step = afterSearch(ready, cluster, input);
      expect(step.record).toMatchObject(expectedRecord);
      expect(step.record.status).toEqual({ type: 'READY' });
      expect(step.work).toEqual(expectedWork);
      expect(step.events).toBeUndefined();
    });
  });

  describe('after DELIVER', () => {
    const before = record({ scan: scanAt(4), knownSavedPosition: 4, attempts: 2 });

    it.each<[string, ConsumerRecord, Outcome, Partial<ConsumerRecord>, unknown[]]>([
      [
        'handled (drained) through n → READY, earned n (dirty)',
        before,
        { type: 'handled', id: C, position: 10, drained: true },
        {
          status: { type: 'READY' },
          scan: scanAt(10),
          dirty: 'handled',
          attempts: 0,
          lastProgressAt: NOW,
        },
        [],
      ],
      [
        'handled (cut short) → READY, earned prefix (dirty)',
        before,
        { type: 'handled', id: C, position: 5, drained: false },
        { status: { type: 'READY' }, scan: scanAt(5), dirty: 'handled', attempts: 0 },
        [],
      ],
      [
        'handled with failure on next event → BACKOFF, prefix kept',
        before,
        { type: 'handled', id: C, position: 5, drained: false, failure },
        {
          scan: scanAt(5),
          dirty: 'handled',
          attempts: 1,
          status: { type: 'BACKOFF', until: NOW + 2_500 },
        },
        [{ type: 'consumerFailed', failure: { id: C, ...failure, attempt: 1, delay: 2_500 } }],
      ],
      [
        'reportedLost → READY, earned fence (dirty: reportedLost)',
        before,
        { type: 'reportedLost', id: C, recoveryTarget: 8 },
        {
          status: { type: 'READY' },
          scan: scanAt(8),
          dirty: 'reportedLost',
          knownSavedPosition: 4,
          attempts: 0,
        },
        [],
      ],
      [
        'unsaved reportedLost keeps dirty: reportedLost after later handled',
        record({ scan: scanAt(8), dirty: 'reportedLost' }),
        { type: 'handled', id: C, position: 9, drained: true },
        { status: { type: 'READY' }, scan: scanAt(9), dirty: 'reportedLost' },
        [],
      ],
      [
        'failed → BACKOFF(until)',
        before,
        { type: 'failed', id: C, failure },
        { scan: scanAt(4), attempts: 3, status: { type: 'BACKOFF', until: NOW + 10_000 } },
        [{ type: 'consumerFailed', failure: { id: C, ...failure, attempt: 3, delay: 10_000 } }],
      ],
      [
        'timed out → HUNG(since, until)',
        before,
        { type: 'failed', id: C, failure: timeoutFailure },
        { attempts: 3, status: { type: 'HUNG', since: NOW, until: NOW + 10_000 } },
        [
          {
            type: 'consumerFailed',
            failure: { id: C, ...timeoutFailure, attempt: 3, delay: 10_000 },
          },
        ],
      ],
      [
        'nothing invoked → unchanged',
        record({ scan: scanAt(4), attempts: 2 }),
        { type: 'none', id: C },
        { status: { type: 'READY' }, scan: scanAt(4), attempts: 2 },
        [],
      ],
    ])('%s', (_, rec, outcome, expectedRecord, expectedEvents) => {
      const step = afterDeliver(rec, cluster, outcome, { now: NOW, sample: 0.5 }, timings);
      expect(step.record).toMatchObject(expectedRecord);
      expect(step.events ?? []).toEqual(expectedEvents);
    });

    it('is only given a READY consumer', () => {
      const backoff = record({ attempts: 1, status: { type: 'BACKOFF', until: NOW } });
      const outcome: Outcome = { type: 'none', id: C };
      expect(() =>
        afterDeliver(backoff, cluster, outcome, { now: NOW, sample: 0.5 }, timings)
      ).toThrow(/work for a consumer in BACKOFF/);
    });

    it('varies retry delay with the jitter sample', () => {
      const outcome: Outcome = { type: 'failed', id: C, failure };
      const low = afterDeliver(before, cluster, outcome, { now: NOW, sample: 0.1 }, timings);
      const high = afterDeliver(before, cluster, outcome, { now: NOW, sample: 0.9 }, timings);
      expect(low.events?.[0]).toMatchObject({ type: 'consumerFailed', failure: { delay: 2_000 } });
      expect(high.events?.[0]).toMatchObject({
        type: 'consumerFailed',
        failure: { delay: 18_000 },
      });
    });
  });

  describe('after COMMIT', () => {
    const earned = record({
      scan: scanAt(9),
      knownSavedPosition: 4,
      knownSavedAt: 1,
      dirty: 'handled',
    });

    it.each<
      [string, ConsumerInfo, ConsumerRecord, CursorWrite, Partial<ConsumerRecord>, unknown[]]
    >([
      [
        'updated → saved = n, knownSavedAt = now, clears dirty',
        cluster,
        earned,
        { id: C, position: 9, outcome: 'updated' },
        { knownSavedPosition: 9, knownSavedAt: NOW, dirty: undefined },
        [],
      ],
      [
        'updated below scan → keeps dirty',
        cluster,
        earned,
        { id: C, position: 7, outcome: 'updated' },
        { knownSavedPosition: 7, knownSavedAt: NOW, dirty: 'handled' },
        [],
      ],
      [
        'noop of earned (handled) → saved = n, clears dirty, emits replay noop',
        cluster,
        earned,
        { id: C, position: 9, outcome: 'noop' },
        { knownSavedPosition: 9, knownSavedAt: 1, dirty: undefined },
        [{ type: 'replayDetected', replay: { id: C, signal: 'noop', position: 9 } }],
      ],
      [
        'noop of earned (reportedLost) → emits replay noop',
        cluster,
        record({ scan: scanAt(9), knownSavedPosition: 4, dirty: 'reportedLost' }),
        { id: C, position: 9, outcome: 'noop' },
        { knownSavedPosition: 9, dirty: undefined },
        [{ type: 'replayDetected', replay: { id: C, signal: 'noop', position: 9 } }],
      ],
      [
        'noop of scanned-only position → no replay signal',
        cluster,
        record({ scan: scanAt(9), knownSavedPosition: 4, dirty: undefined }),
        { id: C, position: 9, outcome: 'noop' },
        { knownSavedPosition: 9, dirty: undefined },
        [],
      ],
      [
        'noop on node scope → no replay signal',
        node,
        record({ scan: scanAt(9), knownSavedPosition: 4, dirty: 'handled' }),
        { id: N, position: 9, outcome: 'noop' },
        { knownSavedPosition: 9, dirty: undefined },
        [],
      ],
      [
        'failed → keeps earned position and dirty for next COMMIT',
        cluster,
        earned,
        { id: C, position: 9, outcome: 'failed', error: '429' },
        { knownSavedPosition: 4, knownSavedAt: 1, dirty: 'handled' },
        [],
      ],
    ])('%s', (_, info, rec, write, expectedRecord, expectedEvents) => {
      const step = afterCommit(rec, info, write, NOW);
      expect(step.record).toMatchObject(expectedRecord);
      expect(step.events ?? []).toEqual(expectedEvents);
    });
  });
});

describe('helpers', () => {
  it('readableIds filters by admission, settlement, and backoff expiry', () => {
    const hung = record({ status: { type: 'HUNG', since: 0, until: 50 } });
    const backoff = record({ status: { type: 'BACKOFF', until: 101 } });
    expect(readableIds(new Map([[C, hung]]), config, OWNED, NONE, 100)).toEqual([]);
    expect(readableIds(new Map([[C, hung]]), config, OWNED, new Set([C]), 100)).toEqual([C]);
    expect(readableIds(new Map([[C, backoff]]), config, OWNED, NONE, 100)).toEqual([]);
    expect(readableIds(new Map([[N, record()]]), config, NONE, NONE, 100)).toEqual([N]);
  });

  it('groupByStart shares one sub-search per start position', () => {
    expect(
      groupByStart([
        { id: 'a', topic: 't1', position: 3 },
        { id: 'b', topic: 't2', position: 3 },
        { id: 'c', topic: 't1', position: 5 },
      ])
    ).toEqual([
      {
        from: 3,
        keys: [
          { id: 'a', topic: 't1' },
          { id: 'b', topic: 't2' },
        ],
      },
      { from: 5, keys: [{ id: 'c', topic: 't1' }] },
    ]);
  });

  it.each<[Outcome, boolean]>([
    [{ type: 'none', id: C }, true],
    [{ type: 'reportedLost', id: C, recoveryTarget: 8 }, true],
    [{ type: 'handled', id: C, position: 5, drained: false }, true],
    [{ type: 'handled', id: C, position: 10, drained: true }, false],
    [{ type: 'handled', id: C, position: 5, drained: false, failure }, false],
    [{ type: 'failed', id: C, failure }, false],
  ])('unfinished(%j) === %s', (outcome, expected) => {
    expect(unfinished(outcome)).toBe(expected);
  });

  describe('planCommit', () => {
    const lazy = timings.lazyPersistInterval;
    const at = (id: string, r: Partial<ConsumerRecord>) =>
      new Map([[id, record({ knownSavedPosition: 4, ...r })]]);

    it.each<[string, Map<string, ConsumerRecord>, number, boolean, number[]]>([
      [
        'cluster scope with handled events: at once',
        at(C, { scan: scanAt(9), dirty: 'handled' }),
        1,
        false,
        [9],
      ],
      ['cluster scope, only scanned: not yet', at(C, { scan: scanAt(9) }), lazy - 1, false, []],
      [
        'cluster scope, only scanned: after lazy interval',
        at(C, { scan: scanAt(9) }),
        lazy,
        false,
        [9],
      ],
      [
        'cluster scope with reported loss: at once',
        at(C, { scan: scanAt(9), dirty: 'reportedLost' }),
        1,
        false,
        [9],
      ],
      [
        'node scope: never (even on shutdown)',
        at(N, { scan: scanAt(9), dirty: 'handled' }),
        lazy,
        true,
        [],
      ],
      [
        'backoff key: commits handled prefix',
        at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'BACKOFF', until: 99 } }),
        1,
        false,
        [9],
      ],
      [
        'stopped key: never (even on shutdown)',
        at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'STOPPED', reason: 'x' } }),
        lazy,
        true,
        [],
      ],
      [
        'ahead key: not while ahead',
        at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'AHEAD', since: 0 } }),
        lazy,
        true,
        [],
      ],
      ['nothing new', at(C, { scan: scanAt(4), dirty: 'handled' }), lazy, true, []],
      ['everything at shutdown', at(C, { scan: scanAt(9) }), 0, true, [9]],
    ])('%s', (_, consumers, now, final, expected) => {
      expect(planCommit(consumers, config, now, final).map(({ position }) => position)).toEqual(
        expected
      );
    });
  });

  it('idleFor returns earliest backoff expiry, capped by fallback', () => {
    const backoff = (until: number) => record({ status: { type: 'BACKOFF', until } });
    expect(idleFor(new Map([[C, record()]]), 0, 10_000)).toBe(10_000);
    expect(
      idleFor(
        new Map([
          [C, backoff(3_000)],
          [N, backoff(5_000)],
        ]),
        1_000,
        10_000
      )
    ).toBe(2_000);
    expect(idleFor(new Map([[C, backoff(500)]]), 1_000, 10_000)).toBe(0);
  });
});
