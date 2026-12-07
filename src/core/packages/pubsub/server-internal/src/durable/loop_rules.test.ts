/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { PAGE_SIZE } from './constants';
import type { CursorWrite, KeyRecord, Outcome, SearchItem } from './loop_model';
import {
  acknowledge,
  admitRead,
  fold,
  groupByStart,
  idleFor,
  isStuck,
  planCommit,
  planPages,
  readableIds,
  savedPosition,
  settle,
  unfinished,
  validate,
  type Validation,
} from './loop_rules';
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
import type { CursorDoc } from './state_store';

const cluster = { id: C, topic: 'orders', cluster: true };
const node = { id: N, topic: 'orders', cluster: false };

describe('admitRead / settle', () => {
  it.each<[string, KeyRecord, boolean, ReadonlySet<string>, boolean]>([
    ['READY, admitted', record(), true, OWNED, true],
    ['READY, not admitted', record(), true, NONE, false],
    ['node scope needs no admission', record(), false, NONE, true],
    ['AHEAD', record({ status: { type: 'AHEAD', since: 0 } }), true, OWNED, true],
    [
      'BACKOFF not expired',
      record({ status: { type: 'BACKOFF', until: 101 } }),
      true,
      OWNED,
      false,
    ],
    ['BACKOFF expired', record({ status: { type: 'BACKOFF', until: 100 } }), true, OWNED, true],
    ['HUNG', record({ status: { type: 'HUNG', since: 0, until: 0 } }), true, OWNED, false],
    ['STOPPED', record({ status: { type: 'STOPPED', reason: 'x' } }), true, OWNED, false],
  ])('%s', (_, r, isCluster, owned, expected) => {
    expect(admitRead(isCluster ? cluster : node, r, owned, 100)).toBe(expected);
  });

  it('a settled HUNG key waits out the rest of its backoff', () => {
    const hung = record({ status: { type: 'HUNG', since: 0, until: 50 } });
    expect(settle(hung, false)).toBe(hung);
    expect(settle(hung, true).status).toEqual({ type: 'BACKOFF', until: 50 });
    expect(settle(record(), true)).toEqual(record());
    const keys = new Map([[C, hung]]);
    expect(readableIds(keys, config, OWNED, new Set(), 100)).toEqual([]);
    expect(readableIds(keys, config, OWNED, new Set([C]), 100)).toEqual([C]);
  });
});

describe('savedPosition', () => {
  const [clusterKey, nodeKey] = [config.keys.get(C), config.keys.get(N)];
  if (!clusterKey || !nodeKey) throw new Error('missing fixture');
  const cursors = new Map([[C, cursor(4)]]);

  it('is the cursor document for cluster scope, whatever the scan position', () => {
    expect(savedPosition(clusterKey, record({ scan: scanAt(9) }), cursors)).toEqual(cursor(4));
    expect(savedPosition(clusterKey, record(), new Map())).toBeUndefined();
  });

  it('is the scan position, in memory, for node scope: there is no cursor to read', () => {
    expect(savedPosition(nodeKey, record({ scan: scanAt(9, 'u7') }), cursors)).toEqual(
      cursor(9, 'u7')
    );
    // A stopped key has dropped its scan; it is never validated again.
    expect(savedPosition(nodeKey, record(), cursors)).toBeUndefined();
  });
});

describe('validate', () => {
  const AHEAD_SINCE = 1_000;
  it.each<
    [
      string,
      KeyRecord,
      CursorDoc | undefined,
      Partial<ReturnType<typeof reads>>,
      number,
      Validation['type'],
      object
    ]
  >([
    [
      'missing cursor',
      record(),
      undefined,
      {},
      0,
      'stop',
      { reason: expect.stringMatching(/missing/) },
    ],
    [
      'cursor of another log',
      record(),
      cursor(4, 'old'),
      {},
      0,
      'stop',
      { reason: expect.stringMatching(/old/) },
    ],
    ['behind the checkpoint', record(), cursor(4), {}, 0, 'read', { position: 4 }],
    [
      'in-memory scan ahead of the cursor',
      record({ scan: scanAt(7) }),
      cursor(4),
      {},
      0,
      'read',
      { position: 7 },
    ],
    [
      'scan of another log ignored',
      record({ scan: scanAt(7, 'old') }),
      cursor(4),
      {},
      0,
      'read',
      { position: 4 },
    ],
    [
      'scan above the checkpoint ignored',
      record({ scan: scanAt(12) }),
      cursor(4),
      {},
      0,
      'read',
      { position: 4 },
    ],
    [
      'a reported loss not saved yet advances position via scan',
      record({ scan: scanAt(8), dirty: 'reportedLost' }),
      cursor(4),
      {},
      0,
      'read',
      { position: 8 },
    ],
    [
      'above the checkpoint: AHEAD from now',
      record(),
      cursor(12),
      {},
      500,
      'ahead',
      { since: 500 },
    ],
    [
      'still AHEAD within the grace',
      record({ status: { type: 'AHEAD', since: AHEAD_SINCE } }),
      cursor(12),
      {},
      AHEAD_SINCE + timings.failoverGrace - 1,
      'ahead',
      { since: AHEAD_SINCE },
    ],
    [
      'AHEAD past the grace',
      record({ status: { type: 'AHEAD', since: AHEAD_SINCE } }),
      cursor(12),
      {},
      AHEAD_SINCE + timings.failoverGrace,
      'stop',
      { reason: expect.stringMatching(/above the checkpoint/) },
    ],
  ])('%s', (_, r, c, overrides, now, type, fields) => {
    expect(validate(r, c, reads(overrides), now, timings)).toEqual({ type, ...fields });
  });
});

describe('groupByStart', () => {
  it('shares one sub-search per start position', () => {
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
});

describe('planPages', () => {
  const groups = [
    {
      from: 4,
      keys: [
        { id: C, topic: 'orders' },
        { id: N, topic: 'other' },
      ],
    },
  ];
  const ok = (events = [event(5), event(7)]): SearchItem => ({ ok: true, events });
  const plan = (items: SearchItem[], indexUuidAfter: string | undefined, fence = -1) =>
    planPages(groups, reads(), items, indexUuidAfter, fence, () => 2);

  it('turns a short page into work up to the checkpoint; a key without events just scans', () => {
    expect(plan([ok()], 'u1')).toEqual({
      work: [
        {
          kind: 'events',
          id: C,
          indexUuid: 'u1',
          events: [event(5), event(7)],
          scannedTo: 10,
          attempt: 2,
        },
      ],
      scanned: new Map([[N, 10]]),
      more: false,
      failure: undefined,
    });
  });

  it('a full page ends at its last event and asks for more', () => {
    const full = Array.from({ length: PAGE_SIZE }, (_, i) => event(5 + i));
    const pages = plan([ok(full)], 'u1');
    expect(pages.more).toBe(true);
    expect(pages.work[0]).toMatchObject({ scannedTo: 4 + PAGE_SIZE });
  });

  it('delivers the page when the fence is at or below the start', () => {
    expect(plan([ok()], 'u1', 4)).toEqual({
      work: [
        {
          kind: 'events',
          id: C,
          indexUuid: 'u1',
          events: [event(5), event(7)],
          scannedTo: 10,
          attempt: 2,
        },
      ],
      scanned: new Map([[N, 10]]),
      more: false,
      failure: undefined,
    });
  });

  it('reports history loss for every key in the group when the fence passed the start, discarding the page', () => {
    const lost = { reason: 'retention', fromSeqNo: 5, toSeqNo: 6 } as const;
    expect(plan([ok([event(7)])], 'u1', 6)).toEqual({
      work: [
        { kind: 'lost', id: C, indexUuid: 'u1', lost },
        { kind: 'lost', id: N, indexUuid: 'u1', lost },
      ],
      scanned: new Map(),
      more: false,
      failure: undefined,
    });
  });

  it.each<[string, SearchItem[], string | undefined, number, object]>([
    ['the events index UUID changed', [ok()], 'u2', -1, { work: [], more: true }],
    ['the events index is gone', [ok()], undefined, -1, { work: [], more: true }],
    [
      'the sub-search failed',
      [{ ok: false, error: 'shard failure' }],
      'u1',
      -1,
      { work: [], more: false, failure: 'event search failed: shard failure' },
    ],
    [
      'the response is missing',
      [],
      'u1',
      -1,
      { work: [], more: false, failure: 'event search failed: missing response' },
    ],
  ])('discards the page when %s', (_, items, indexUuidAfter, fence, expected) => {
    expect(plan(items, indexUuidAfter, fence)).toMatchObject({ ...expected, scanned: new Map() });
  });
});

describe('fold', () => {
  const failure = { what: 'handling', error: 'boom', timedOut: false };
  const before = record({ scan: scanAt(4), knownSavedPosition: 4, attempts: 2 });

  it.each<[string, Outcome, Partial<KeyRecord>]>([
    [
      'the page drained: scanned to its end',
      { type: 'handled', id: C, position: 10, drained: true },
      { scan: scanAt(10), dirty: 'handled', attempts: 0, lastProgressAt: 100 },
    ],
    [
      'cut short by the deadline: the prefix is earned',
      { type: 'handled', id: C, position: 5, drained: false },
      { scan: scanAt(5), dirty: 'handled', attempts: 0 },
    ],
    ['nothing invoked', { type: 'none', id: C }, { scan: scanAt(4), attempts: 2 }],
    [
      'failed after a prefix: backoff, prefix kept',
      { type: 'handled', id: C, position: 5, drained: false, failure },
      {
        scan: scanAt(5),
        dirty: 'handled',
        attempts: 1,
        status: { type: 'BACKOFF', until: 100 + 2_500 },
      },
    ],
    [
      'failed at the head',
      { type: 'failed', id: C, failure },
      { scan: scanAt(4), attempts: 3, status: { type: 'BACKOFF', until: 100 + 10_000 } },
    ],
    [
      'timed out: HUNG',
      { type: 'failed', id: C, failure: { ...failure, timedOut: true } },
      { attempts: 3, status: { type: 'HUNG', since: 100, until: 100 + 10_000 } },
    ],
    [
      'history loss reported: the fence is the candidate, not yet known saved',
      { type: 'reportedLost', id: C, recoveryTarget: 8 },
      { scan: scanAt(8), dirty: 'reportedLost', knownSavedPosition: 4, attempts: 0 },
    ],
  ])('%s', (_, outcome, expected) => {
    expect(fold(before, outcome, 100, 0.5, timings).record).toMatchObject(expected);
  });

  it('a reported loss still unsaved stays due at once when events are handled after it', () => {
    const reported = record({ scan: scanAt(8), dirty: 'reportedLost' });
    const outcome: Outcome = { type: 'handled', id: C, position: 9, drained: true };
    expect(fold(reported, outcome, 0, 0.5, timings).record).toMatchObject({
      scan: scanAt(9),
      dirty: 'reportedLost',
    });
  });

  it('varies the retry delay with the sample', () => {
    const outcome: Outcome = { type: 'failed', id: C, failure };
    expect(fold(before, outcome, 0, 0.1, timings).delay).toBe(2_000);
    expect(fold(before, outcome, 0, 0.9, timings).delay).toBe(18_000);
  });

  it.each<[Outcome, boolean]>([
    [{ type: 'none', id: C }, true],
    [{ type: 'reportedLost', id: C, recoveryTarget: 8 }, true],
    [{ type: 'handled', id: C, position: 5, drained: false }, true],
    [{ type: 'handled', id: C, position: 10, drained: true }, false],
    [{ type: 'handled', id: C, position: 5, drained: false, failure }, false],
    [{ type: 'failed', id: C, failure }, false],
  ])('unfinished(%j) is %s: the next READ follows at once', (outcome, expected) => {
    expect(unfinished(outcome)).toBe(expected);
  });
});

describe('planCommit', () => {
  const lazy = timings.lazyPersistInterval;
  const at = (id: string, r: Partial<KeyRecord>) =>
    new Map([[id, record({ knownSavedPosition: 4, ...r })]]);
  it.each<[string, Map<string, KeyRecord>, number, boolean, number[]]>([
    [
      'cluster scope with handled events: at once',
      at(C, { scan: scanAt(9), dirty: 'handled' }),
      1,
      false,
      [9],
    ],
    ['cluster scope, only scanned: not yet', at(C, { scan: scanAt(9) }), lazy - 1, false, []],
    [
      'cluster scope, only scanned: after the lazy interval',
      at(C, { scan: scanAt(9) }),
      lazy,
      false,
      [9],
    ],
    [
      'cluster scope with a reported loss: at once',
      at(C, { scan: scanAt(9), dirty: 'reportedLost' }),
      1,
      false,
      [9],
    ],
    [
      'node scope with handled events: never, its position is in memory',
      at(N, { scan: scanAt(9), dirty: 'handled' }),
      lazy,
      false,
      [],
    ],
    [
      'node scope with a reported loss: never',
      at(N, { scan: scanAt(9), dirty: 'reportedLost' }),
      lazy,
      false,
      [],
    ],
    ['node scope at shutdown: never', at(N, { scan: scanAt(9), dirty: 'handled' }), lazy, true, []],
    [
      'a key in backoff: its handled prefix all the same',
      at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'BACKOFF', until: 99 } }),
      1,
      false,
      [9],
    ],
    [
      'a stopped key: never, even at shutdown',
      at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'STOPPED', reason: 'x' } }),
      lazy,
      true,
      [],
    ],
    [
      'a key above the checkpoint: not while that lasts',
      at(C, { scan: scanAt(9), dirty: 'handled', status: { type: 'AHEAD', since: 0 } }),
      lazy,
      true,
      [],
    ],
    ['nothing new', at(C, { scan: scanAt(4), dirty: 'handled' }), lazy, true, []],
    ['everything at shutdown', at(C, { scan: scanAt(9) }), 0, true, [9]],
  ])('%s', (_, keys, now, final, expected) => {
    expect(planCommit(keys, config, now, final).map(({ position }) => position)).toEqual(expected);
  });

  it('names the key, its events index UUID and the position to write', () => {
    expect(planCommit(at(C, { scan: scanAt(9) }), config, 0, true)).toEqual([
      { id: C, indexUuid: 'u1', position: 9 },
    ]);
  });
});

describe('acknowledge', () => {
  const before = record({
    scan: scanAt(9),
    knownSavedPosition: 4,
    knownSavedAt: 1,
    dirty: 'handled',
  });
  const write = (outcome: CursorWrite['outcome'], position = 9): CursorWrite => ({
    id: C,
    position,
    outcome,
  });
  it.each<[string, CursorWrite, Partial<KeyRecord>]>([
    [
      'updated: saved, and no longer dirty',
      write('updated'),
      { knownSavedPosition: 9, knownSavedAt: 100, dirty: undefined },
    ],
    [
      'noop: saved at or above the candidate by someone else',
      write('noop'),
      { knownSavedPosition: 9, knownSavedAt: 1, dirty: undefined },
    ],
    [
      'failed: the candidate stays for the next COMMIT',
      write('failed'),
      { knownSavedPosition: 4, knownSavedAt: 1, dirty: 'handled' },
    ],
    [
      'updated below the scan: what was earned since stays dirty',
      write('updated', 7),
      { knownSavedPosition: 7, dirty: 'handled' },
    ],
  ])('%s', (_, w, expected) => {
    expect(acknowledge(before, w, 100)).toMatchObject(expected);
  });
});

describe('isStuck / idleFor', () => {
  const warn = timings.noProgressWarning;
  it.each<[string, Partial<KeyRecord>, number, boolean]>([
    ['healthy', {}, warn + 1, false],
    ['failing, within the interval', { attempts: 1 }, warn, false],
    ['failing past the interval', { attempts: 1 }, warn + 1, true],
    ['hung past the interval', { status: { type: 'HUNG', since: 0, until: 0 } }, warn + 1, true],
    ['warned recently', { attempts: 1, warnedAt: warn + 1 }, warn + 2, false],
  ])('%s', (_, r, now, expected) => {
    expect(isStuck(record(r), now, timings)).toBe(expected);
  });

  it('idles until the earliest backoff expires, at most the fallback', () => {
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
