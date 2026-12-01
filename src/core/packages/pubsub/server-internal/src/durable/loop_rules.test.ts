/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { PAGE_SIZE } from './constants';
import type { KeyRecord, Outcome, SearchItem, Work } from './loop_model';
import {
  duePositions,
  fold,
  groupByStart,
  idleFor,
  isStuck,
  planPages,
  readable,
  readableIds,
  settle,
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

describe('readable / settle', () => {
  it.each<[string, KeyRecord, boolean, ReadonlySet<string>, boolean]>([
    ['READY, owned', record(), true, OWNED, true],
    ['READY, not owned', record(), true, NONE, false],
    ['node scope, never owned', record(), false, NONE, true],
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
    expect(readable(isCluster ? cluster : node, r, owned, 100)).toBe(expected);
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
      'fence passed',
      record(),
      cursor(4),
      { fence: 8 },
      0,
      'lost',
      {
        position: 4,
        work: {
          kind: 'lost',
          id: C,
          uuid: 'u1',
          lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 8 },
        },
      },
    ],
    ['at the fence', record(), cursor(8), { fence: 8 }, 0, 'read', { position: 8 }],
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
    expect(validate(C, r, c, reads(overrides), now, timings)).toEqual({ type, ...fields });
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
  const plan = (items: SearchItem[], afterUuid = 'u1', fence = -1) =>
    planPages(groups, reads(), items, afterUuid, fence, () => 2);

  it('turns a short page into work up to the checkpoint; a key without events just scans', () => {
    expect(plan([ok()])).toEqual({
      work: [
        {
          kind: 'events',
          id: C,
          uuid: 'u1',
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
    const pages = plan([ok(full)]);
    expect(pages.more).toBe(true);
    expect(pages.work[0]).toMatchObject({ scannedTo: 4 + PAGE_SIZE });
  });

  it.each<[string, SearchItem[], string, number, object]>([
    ['the log changed', [ok()], 'u2', -1, { work: [], more: true }],
    ['a deletion passed the start', [ok()], 'u1', 5, { work: [], more: true }],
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
  ])('discards the page when %s', (_, items, afterUuid, fence, expected) => {
    expect(plan(items, afterUuid, fence)).toMatchObject({ ...expected, scanned: new Map() });
  });
});

describe('fold', () => {
  const work: Work = {
    kind: 'events',
    id: C,
    uuid: 'u1',
    events: [event(5), event(7)],
    scannedTo: 10,
    attempt: 1,
  };
  const lostWork: Work = {
    kind: 'lost',
    id: C,
    uuid: 'u1',
    lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 8 },
  };
  const failure = { what: 'handling', error: 'boom', timedOut: false };
  const before = record({ scan: scanAt(4), persisted: 4, attempts: 2 });

  it.each<[string, Work, Outcome, Partial<KeyRecord>]>([
    [
      'all handled: scanned to the page end',
      work,
      { id: C, delivered: 7, completed: true },
      { scan: scanAt(10), unsaved: true, attempts: 0, lastProgressAt: 100 },
    ],
    [
      'cut short by the deadline',
      work,
      { id: C, delivered: 5 },
      { scan: scanAt(5), unsaved: true, attempts: 0 },
    ],
    ['nothing started', work, { id: C }, { scan: scanAt(4), unsaved: false, attempts: 2 }],
    [
      'failed after a prefix: backoff, prefix kept',
      work,
      { id: C, delivered: 5, failure },
      {
        scan: scanAt(5),
        unsaved: true,
        attempts: 1,
        status: { type: 'BACKOFF', until: 100 + 2_500 },
      },
    ],
    [
      'failed at the head',
      work,
      { id: C, failure },
      { scan: scanAt(4), attempts: 3, status: { type: 'BACKOFF', until: 100 + 10_000 } },
    ],
    [
      'timed out: HUNG',
      work,
      { id: C, failure: { ...failure, timedOut: true } },
      { attempts: 3, status: { type: 'HUNG', since: 100, until: 100 + 10_000 } },
    ],
    [
      'history loss recovered',
      lostWork,
      { id: C, recoveredTo: 8 },
      { scan: scanAt(8), persisted: 8, persistedAt: 100, attempts: 0 },
    ],
  ])('%s', (_, w, outcome, expected) => {
    expect(fold(before, w, outcome, 100, 0.5, timings).record).toMatchObject(expected);
  });

  it('varies the retry delay with the sample', () => {
    const outcome = { id: C, failure };
    expect(fold(before, work, outcome, 0, 0.1, timings).delay).toBe(2_000);
    expect(fold(before, work, outcome, 0, 0.9, timings).delay).toBe(18_000);
  });
});

describe('duePositions', () => {
  const lazy = timings.lazyPersistInterval;
  const at = (id: string, r: Partial<KeyRecord>) => new Map([[id, record({ persisted: 4, ...r })]]);
  it.each<[string, Map<string, KeyRecord>, ReadonlySet<string>, number, boolean, number[]]>([
    [
      'cluster scope with handled events: at once',
      at(C, { scan: scanAt(9), unsaved: true }),
      OWNED,
      1,
      false,
      [9],
    ],
    [
      'cluster scope, only scanned: not yet',
      at(C, { scan: scanAt(9) }),
      OWNED,
      lazy - 1,
      false,
      [],
    ],
    [
      'cluster scope, only scanned: after the lazy interval',
      at(C, { scan: scanAt(9) }),
      OWNED,
      lazy,
      false,
      [9],
    ],
    [
      'node scope with handled events: lazily',
      at(N, { scan: scanAt(9), unsaved: true }),
      NONE,
      lazy - 1,
      false,
      [],
    ],
    [
      'node scope after the lazy interval',
      at(N, { scan: scanAt(9), unsaved: true }),
      NONE,
      lazy,
      false,
      [9],
    ],
    [
      'not owned: never, even forced',
      at(C, { scan: scanAt(9), unsaved: true }),
      NONE,
      lazy,
      true,
      [],
    ],
    ['nothing new', at(C, { scan: scanAt(4), unsaved: true }), OWNED, lazy, true, []],
    ['forced at shutdown', at(N, { scan: scanAt(9) }), NONE, 0, true, [9]],
  ])('%s', (_, keys, owned, now, force, expected) => {
    expect(duePositions(keys, config, owned, now, force).map(({ seqNo }) => seqNo)).toEqual(
      expected
    );
  });

  it('marks node-scope positions so they carry touched_at', () => {
    expect(duePositions(at(N, { scan: scanAt(9) }), config, NONE, 0, true)).toEqual([
      { id: N, uuid: 'u1', seqNo: 9, node: true },
    ]);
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
