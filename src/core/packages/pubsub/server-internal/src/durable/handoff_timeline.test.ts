/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import {
  COMMIT_MARGIN,
  DEFAULT_KNOBS,
  DEFAULT_TIMINGS,
  DRAIN_BUDGET,
  HANDOFF_SLACK,
  LONG_POLL_MARGIN,
  REFRESH_BUDGET,
  REFRESH_INTERVAL,
  SLOW_COMMIT_WARNING,
  timingsFor,
  touchIntervalFor,
  TUNING,
  type DurableTimings,
  type TimingKnobs,
} from './constants';
import { deliverLimits } from './deliver';
import {
  initialMembership,
  membershipModel,
  owns,
  rendezvousScore,
  type MembershipConfig,
  type MembershipState,
  type ViewDoc,
} from './membership';

/**
 * The handoff on a join (variant a, `Handoff.tla`), as a pure timeline over two membership
 * models: `old` runs a key; `joiner`, which outranks it, starts at time 0. No Elasticsearch, no
 * timers: every phase offset between the two nodes' rounds is tried.
 */
const STEP = 250;
const LAST_SEEN = '2026-01-01T00:00:00Z';
const WALL = Date.parse(LAST_SEEN);

const KEY = (() => {
  for (let i = 0; ; i++) {
    const key = `c${i}:t`;
    if (rendezvousScore(key, 'joiner') > rendezvousScore(key, 'old')) return key;
  }
})();

/** One round at `at`: the view shows `docs`; the heartbeat is acknowledged at once. */
const round = (
  config: MembershipConfig,
  state: MembershipState,
  at: number,
  docs: ViewDoc[]
): { seen: MembershipState; next: MembershipState } => {
  const seen = membershipModel(config, state, { type: 'view', ok: true, at, wall: WALL, docs });
  const beat = { type: 'heartbeat', ok: true, at, advertised: true } as const;
  return { seen: seen.state, next: membershipModel(config, seen.state, beat).state };
};

/** What really happens in a handoff, as opposed to what the timings budget for. */
interface Actual {
  /** A heartbeat is searchable this long after its write. */
  readonly refresh: number;
  /** The old owner's DELIVER and cursor write, from the view that ended its admission. */
  readonly work: number;
}

/** Everything takes exactly as long as budgeted. */
const asBudgeted = ({ handlerTimeout }: DurableTimings): Actual => ({
  refresh: REFRESH_BUDGET,
  work: DRAIN_BUDGET + handlerTimeout + COMMIT_MARGIN,
});

/** The peer's doc as a search at `at` sees it: its heartbeats are at `first`, `first + H`, ... */
const visible = (id: string, first: number, at: number, H: number, refresh: number): ViewDoc[] => {
  const written = Math.floor((at - refresh - first) / H);
  return written < 0 ? [] : [{ id, seqNo: written + 1, keys: [KEY], lastSeen: LAST_SEEN }];
};

/**
 * `old` and `joiner` are each node's timings (the joiner's decide how long it waits); `phase`
 * is when the old owner's first round after the joiner's start falls.
 */
const handoff = (
  old: DurableTimings,
  joiner: DurableTimings,
  phase: number,
  { refresh, work }: Actual = asBudgeted(old)
) => {
  const H = old.heartbeatInterval;
  const oldConfig = { kibanaUuid: 'old', timings: old };
  const joinerConfig = { kibanaUuid: 'joiner', timings: joiner };
  const horizon = 6 * H;

  // The old owner joined long ago and sees nobody.
  let owner = initialMembership;
  for (let at = phase - 10 * H; at < phase; at += H) owner = round(oldConfig, owner, at, []).next;
  // Its first view that shows the joiner ends its admission: it starts nothing from then on.
  let oldSeesJoinerAt = Infinity;
  for (let at = phase; at <= horizon && oldSeesJoinerAt === Infinity; at += H) {
    const { seen, next } = round(oldConfig, owner, at, visible('joiner', 0, at, H, refresh));
    if (!owns(seen, KEY, [KEY], at, oldConfig)) oldSeesJoinerAt = at;
    owner = next;
  }

  // The joiner's rounds are at 0, H, ...; it is admitted once its join wait has passed.
  let joining = initialMembership;
  let joinerAdmittedAt = Infinity;
  for (let at = 0; at <= horizon && joinerAdmittedAt === Infinity; at += STEP) {
    if (at % H === 0) {
      const docs = visible('old', phase - 10 * H, at, H, refresh);
      joining = round(joinerConfig, joining, at, docs).next;
    }
    if (owns(joining, KEY, [KEY], at, joinerConfig)) joinerAdmittedAt = at;
  }

  // The old owner may have read just before that view: a full DELIVER and its cursor write follow.
  return { oldSeesJoinerAt, oldDoneBy: oldSeesJoinerAt + work, joinerAdmittedAt };
};

const phases = ({ heartbeatInterval }: DurableTimings) =>
  Array.from({ length: heartbeatInterval / STEP }, (_, i) => (i + 1) * STEP);

/** The phase offsets at which the joiner is admitted while the old owner still works. */
const overlaps = (joiner: DurableTimings, actual?: Actual) =>
  phases(DEFAULT_TIMINGS).filter((phase) => {
    const { oldDoneBy, joinerAdmittedAt } = handoff(DEFAULT_TIMINGS, joiner, phase, actual);
    return oldDoneBy > joinerAdmittedAt;
  });

const H = DEFAULT_KNOBS.heartbeatInterval;

describe('timingsFor', () => {
  it('derives liveness and the join wait from the two knobs', () => {
    expect(DEFAULT_TIMINGS).toEqual({
      ...TUNING,
      heartbeatInterval: 10_000,
      handlerTimeout: 5_000,
      selfLivenessTimeout: 20_000,
      peerLivenessTimeout: 30_000,
      joinWait: 20_500,
    });
    expect(timingsFor({ heartbeatInterval: 4_000, handlerTimeout: 1_000 })).toMatchObject({
      selfLivenessTimeout: 8_000,
      peerLivenessTimeout: 12_000,
      joinWait: 4_000 + REFRESH_BUDGET + DRAIN_BUDGET + 1_000 + COMMIT_MARGIN + HANDOFF_SLACK,
    });
  });

  it('touches node-scope cursors at least four times per retention', () => {
    expect(touchIntervalFor(DEFAULT_TIMINGS, 7 * 24 * 3600_000)).toBe(TUNING.touchInterval);
    expect(touchIntervalFor(DEFAULT_TIMINGS, 3600_000)).toBe(900_000);
    expect(touchIntervalFor(DEFAULT_TIMINGS, 60_000)).toBe(15_000);
  });

  it('lets tuning be scaled, never what is derived', () => {
    const tuned = timingsFor(DEFAULT_KNOBS, { minCycleInterval: 100 });
    expect(tuned).toEqual({ ...DEFAULT_TIMINGS, minCycleInterval: 100 });
    // A derived value passed as tuning (possible only by defeating the types) is ignored.
    const forced = { joinWait: 1, selfLivenessTimeout: 1, peerLivenessTimeout: 1 } as object;
    expect(timingsFor(DEFAULT_KNOBS, forced)).toEqual(DEFAULT_TIMINGS);
  });

  it.each<[string, number, number, RegExp]>([
    [
      'a heartbeat interval within the refresh interval',
      REFRESH_INTERVAL,
      5_000,
      /above the refresh/,
    ],
    ['a handler timeout of zero', 10_000, 0, /must be positive/],
    [
      'a heartbeat interval that makes live peers look stale',
      101_000,
      5_000,
      /at most staleDocAge/,
    ],
  ])('rejects %s', (_, heartbeatInterval, handlerTimeout, message) => {
    expect(() => timingsFor({ heartbeatInterval, handlerTimeout })).toThrow(message);
  });

  it('keeps the relations for any knobs', () => {
    for (const heartbeatInterval of [1_500, 5_000, 10_000, 60_000]) {
      for (const handlerTimeout of [100, 1_000, 5_000, 30_000, 120_000]) {
        const timings = timingsFor({ heartbeatInterval, handlerTimeout });
        const { selfLivenessTimeout, peerLivenessTimeout, joinWait } = timings;
        // A node tolerates one missed heartbeat, and stops itself, and finishes what it had
        // started, before its peers give up on it.
        expect(selfLivenessTimeout).toBe(2 * heartbeatInterval);
        const lastWork = DRAIN_BUDGET + handlerTimeout + COMMIT_MARGIN;
        expect(peerLivenessTimeout - selfLivenessTimeout).toBe(
          Math.max(heartbeatInterval, lastWork)
        );
        // The join wait covers a view interval, the refresh, and the old owner's longest work.
        const { deadline, handlerTimeout: timeout } = deliverLimits(timings);
        expect(joinWait - HANDOFF_SLACK).toBe(
          heartbeatInterval + REFRESH_BUDGET + deadline + timeout + COMMIT_MARGIN
        );
      }
    }
  });

  it('rests on budgets the rest of the code keeps', () => {
    // A heartbeat is searchable within the refresh interval the indices are created with.
    expect(REFRESH_BUDGET).toBeGreaterThanOrEqual(REFRESH_INTERVAL);
    // A slow cursor write is logged before it can outlast what the join wait allows for it.
    expect(SLOW_COMMIT_WARNING).toBeLessThanOrEqual(COMMIT_MARGIN + HANDOFF_SLACK);
    // The long-poll request is given longer than the poll, and the poll stays below the
    // default request timeout.
    expect(TUNING.longPollTimeout + LONG_POLL_MARGIN).toBeLessThanOrEqual(30_000);
    // With the defaults the last DELIVER fits in one interval, so peer liveness stays 3H.
    expect(DRAIN_BUDGET + DEFAULT_KNOBS.handlerTimeout + COMMIT_MARGIN).toBeLessThanOrEqual(H);
    expect(DEFAULT_TIMINGS.peerLivenessTimeout).toBe(3 * H);
  });
});

describe('handoff timeline on a join', () => {
  it.each<[string, TimingKnobs]>([
    ['the default timings', DEFAULT_KNOBS],
    [
      'a 5s heartbeat and a 2.5s handler timeout',
      { heartbeatInterval: 5_000, handlerTimeout: 2_500 },
    ],
    ['a 30s handler timeout', { heartbeatInterval: 10_000, handlerTimeout: 30_000 }],
    ['the timings of the integration tests', { heartbeatInterval: 1_500, handlerTimeout: 1_000 }],
  ])(
    'with %s, the old owner is done, with the slack to spare, before the joiner starts, at every phase offset',
    (_, knobs) => {
      const timings = timingsFor(knobs);
      for (const phase of phases(timings)) {
        const { oldSeesJoinerAt, oldDoneBy, joinerAdmittedAt } = handoff(timings, timings, phase);
        expect(oldSeesJoinerAt).toBeLessThanOrEqual(timings.heartbeatInterval + REFRESH_BUDGET);
        expect(joinerAdmittedAt).toBe(timings.joinWait);
        const spare = joinerAdmittedAt - oldDoneBy;
        expect({ phase, spare: spare >= HANDOFF_SLACK }).toEqual({ phase, spare: true });
      }
    }
  );

  it('a join wait of one heartbeat interval (a0) lets the joiner start while the old owner works', () => {
    // Not a value `timingsFor` can produce: the wait is forced, to show why it is derived.
    expect(overlaps({ ...DEFAULT_TIMINGS, joinWait: H }).length).toBeGreaterThan(0);
  });

  it('absorbs up to the slack of extra delay at every phase offset', () => {
    // The old owner's cursor write takes the whole slack longer than its budget.
    const { refresh, work } = asBudgeted(DEFAULT_TIMINGS);
    expect(overlaps(DEFAULT_TIMINGS, { refresh, work: work + HANDOFF_SLACK })).toEqual([]);
  });

  it('overlaps only at the worst phase offset once a delay exceeds the slack', () => {
    const { refresh, work } = asBudgeted(DEFAULT_TIMINGS);
    const slower = { refresh, work: work + HANDOFF_SLACK + 2 * STEP };
    // The old owner's round just before the joiner's first heartbeat becomes searchable.
    expect(overlaps(DEFAULT_TIMINGS, slower)).toEqual([REFRESH_BUDGET - STEP]);
  });
});
