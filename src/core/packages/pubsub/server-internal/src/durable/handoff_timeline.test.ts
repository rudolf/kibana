/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { DEFAULT_TIMINGS, joinWait, REFRESH_INTERVAL, type DurableTimings } from './constants';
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

/** The peer's doc as a search at `at` sees it: its heartbeats are at `first`, `first + H`, ... */
const visible = (id: string, first: number, at: number, timings: DurableTimings): ViewDoc[] => {
  const written = Math.floor((at - timings.refreshBudget - first) / timings.heartbeatInterval);
  return written < 0 ? [] : [{ id, seqNo: written + 1, keys: [KEY], lastSeen: LAST_SEEN }];
};

/**
 * `timings` are what really happens; `joinerTimings` are what the joiner believes, and so how
 * long it waits. `phase` is when the old owner's first round after the joiner's start falls.
 */
const handoff = (timings: DurableTimings, joinerTimings: DurableTimings, phase: number) => {
  const H = timings.heartbeatInterval;
  const oldConfig = { kibanaUuid: 'old', timings };
  const joinerConfig = { kibanaUuid: 'joiner', timings: joinerTimings };
  const horizon = 6 * H;

  // The old owner joined long ago and sees nobody.
  let old = initialMembership;
  for (let at = phase - 10 * H; at < phase; at += H) old = round(oldConfig, old, at, []).next;
  // Its first view that shows the joiner ends its admission: it starts nothing from then on.
  let oldSeesJoinerAt = Infinity;
  for (let at = phase; at <= horizon && oldSeesJoinerAt === Infinity; at += H) {
    const { seen, next } = round(oldConfig, old, at, visible('joiner', 0, at, timings));
    if (!owns(seen, KEY, [KEY], at, oldConfig)) oldSeesJoinerAt = at;
    old = next;
  }

  // The joiner's rounds are at 0, H, ...; it is admitted once its join wait has passed.
  let joiner = initialMembership;
  let joinerAdmittedAt = Infinity;
  for (let at = 0; at <= horizon && joinerAdmittedAt === Infinity; at += STEP) {
    if (at % H === 0) {
      const docs = visible('old', phase - 10 * H, at, timings);
      joiner = round(joinerConfig, joiner, at, docs).next;
    }
    if (owns(joiner, KEY, [KEY], at, joinerConfig)) joinerAdmittedAt = at;
  }

  // The old owner may have read just before that view: a full DELIVER and its cursor write follow.
  const { drainBudget, handlerTimeout, commitMargin } = timings;
  const oldDoneBy = oldSeesJoinerAt + drainBudget + handlerTimeout + commitMargin;
  return { oldSeesJoinerAt, oldDoneBy, joinerAdmittedAt };
};

const phases = (timings: DurableTimings) =>
  Array.from({ length: timings.heartbeatInterval / STEP }, (_, i) => (i + 1) * STEP);

describe('join wait', () => {
  it('is one view interval, the refresh, a full DELIVER, its cursor write and slack', () => {
    const {
      heartbeatInterval,
      refreshBudget,
      drainBudget,
      handlerTimeout,
      commitMargin,
      handoffSlack,
    } = DEFAULT_TIMINGS;
    expect(joinWait(DEFAULT_TIMINGS)).toBe(
      heartbeatInterval + refreshBudget + drainBudget + handlerTimeout + commitMargin + handoffSlack
    );
    expect(joinWait(DEFAULT_TIMINGS)).toBe(20_500);
    // Raising any of the timings it covers lengthens it: none can outgrow the handoff.
    expect(joinWait({ ...DEFAULT_TIMINGS, handlerTimeout: 30_000 })).toBe(45_500);
  });

  it('rests on budgets the configuration keeps', () => {
    const { refreshBudget, heartbeatInterval, selfLivenessTimeout, peerLivenessTimeout } =
      DEFAULT_TIMINGS;
    // A heartbeat is searchable within the refresh interval the indices are created with.
    expect(refreshBudget).toBeGreaterThanOrEqual(REFRESH_INTERVAL);
    // A joiner is still alive, to itself and to its peers, when its wait ends.
    expect(selfLivenessTimeout).toBeGreaterThanOrEqual(2 * heartbeatInterval);
    expect(peerLivenessTimeout).toBeGreaterThan(selfLivenessTimeout);
  });
});

describe('handoff timeline on a join', () => {
  it.each([
    ['the default timings', DEFAULT_TIMINGS],
    [
      'a 5s heartbeat and a 2.5s handler timeout',
      { ...DEFAULT_TIMINGS, heartbeatInterval: 5_000, handlerTimeout: 2_500 },
    ],
    ['a 30s handler timeout', { ...DEFAULT_TIMINGS, handlerTimeout: 30_000 }],
  ])(
    'with %s, the old owner is done before the joiner starts, at every phase offset',
    (_, timings) => {
      for (const phase of phases(timings)) {
        const { oldSeesJoinerAt, oldDoneBy, joinerAdmittedAt } = handoff(timings, timings, phase);
        expect(oldSeesJoinerAt).toBeLessThanOrEqual(
          timings.heartbeatInterval + timings.refreshBudget
        );
        expect(joinerAdmittedAt).toBe(joinWait(timings));
        expect({ phase, done: oldDoneBy <= joinerAdmittedAt }).toEqual({ phase, done: true });
      }
    }
  );

  it('a join wait of one heartbeat interval (a0) lets the joiner start while the old owner works', () => {
    const impatient = {
      ...DEFAULT_TIMINGS,
      refreshBudget: 0,
      drainBudget: 0,
      handlerTimeout: 0,
      commitMargin: 0,
      handoffSlack: 0,
    };
    expect(joinWait(impatient)).toBe(DEFAULT_TIMINGS.heartbeatInterval);
    const overlapping = phases(DEFAULT_TIMINGS).filter((phase) => {
      const { oldDoneBy, joinerAdmittedAt } = handoff(DEFAULT_TIMINGS, impatient, phase);
      return oldDoneBy > joinerAdmittedAt;
    });
    expect(overlapping.length).toBeGreaterThan(0);
  });

  it('absorbs up to the slack of extra delay at every phase offset', () => {
    // The old owner's cursor write takes the whole slack longer than its budget.
    const slow = {
      ...DEFAULT_TIMINGS,
      commitMargin: DEFAULT_TIMINGS.commitMargin + DEFAULT_TIMINGS.handoffSlack,
    };
    const overlapping = phases(DEFAULT_TIMINGS).filter((phase) => {
      const { oldDoneBy, joinerAdmittedAt } = handoff(slow, DEFAULT_TIMINGS, phase);
      return oldDoneBy > joinerAdmittedAt;
    });
    expect(overlapping).toEqual([]);
  });

  it('overlaps only at the worst phase offset once a delay exceeds the slack', () => {
    const slower = {
      ...DEFAULT_TIMINGS,
      commitMargin: DEFAULT_TIMINGS.commitMargin + DEFAULT_TIMINGS.handoffSlack + 2 * STEP,
    };
    const overlapping = phases(DEFAULT_TIMINGS).filter((phase) => {
      const { oldDoneBy, joinerAdmittedAt } = handoff(slower, DEFAULT_TIMINGS, phase);
      return oldDoneBy > joinerAdmittedAt;
    });
    // The old owner's round just before the joiner's first heartbeat becomes searchable.
    expect(overlapping).toEqual([DEFAULT_TIMINGS.refreshBudget - STEP]);
  });
});
