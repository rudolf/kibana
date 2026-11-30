/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, take, virtualClock } from '@kbn/core-base-server-internal';
import { DEFAULT_TIMINGS } from './constants';
import {
  initialMembership,
  membershipMachine,
  membershipModel,
  owns,
  rendezvousScore,
  type MembershipRound,
  type MembershipState,
  type ViewDoc,
} from './membership';

const timings = DEFAULT_TIMINGS;
const config = { kibanaUuid: 'me', timings };
const WALL = Date.parse('2026-01-01T00:00:00Z');
const HB = timings.heartbeatInterval;

const round = (
  docs: readonly ViewDoc[] | 'fail' = [],
  heartbeat: 'ok' | 'fail' = 'ok'
): MembershipRound => ({
  heartbeat:
    heartbeat === 'ok' ? { ok: true, seqNo: 1, primaryTerm: 1 } : { ok: false, error: '429' },
  view: docs === 'fail' ? { ok: false, error: '503' } : { ok: true, wall: WALL, docs },
});
const peer = (
  id: string,
  seqNo: number,
  keys: string[],
  lastSeen = '2026-01-01T00:00:00Z'
): ViewDoc => ({
  id,
  seqNo,
  keys,
  lastSeen,
});

/** Applies rounds at the given times. */
const apply = (
  rounds: Array<[number, MembershipRound]>,
  from = initialMembership
): MembershipState =>
  rounds.reduce((state, [at, r]) => membershipModel(config, state, r, at).state, from);

/** A key that `winner` outranks `loser` for. */
const keyWonBy = (winner: string, loser: string): string => {
  for (let i = 0; ; i++) {
    const key = `c${i}:t`;
    if (rendezvousScore(key, winner) > rendezvousScore(key, loser)) return key;
  }
};

describe('rendezvousScore', () => {
  it('pins the wire format: sha256("key\\nnode")', () => {
    expect(rendezvousScore('a.b:topic', 'node-1')).toBe(
      'c4581cc606a523710b272b277051a43f07d2dbef5f35641384ac51bc9b69a8cf'
    );
  });
});

describe('owns', () => {
  const k = keyWonBy('peer', 'me');
  const mine = keyWonBy('me', 'peer');
  const joined = apply([
    [0, round()],
    [HB, round()],
  ]);

  it.each<[string, MembershipState, string, readonly string[], number, boolean]>([
    ['before any round', initialMembership, mine, [mine], 0, false],
    ['before the join wait', apply([[0, round()]]), mine, [mine], 0, false],
    [
      'without a successful view, even when heartbeating and joined',
      apply([
        [0, round('fail')],
        [HB, round('fail')],
      ]),
      mine,
      [mine],
      HB,
      false,
    ],
    ['after the join wait and a view', joined, mine, [mine], HB, true],
    ['a key it does not advertise', joined, mine, [], HB, false],
    [
      'when its heartbeat is too old',
      joined,
      mine,
      [mine],
      HB + timings.selfLivenessTimeout + 1,
      false,
    ],
    [
      'a key a live peer outranks it for',
      apply([
        [0, round([peer('peer', 1, [k])])],
        [HB, round([peer('peer', 2, [k])])],
      ]),
      k,
      [k],
      HB,
      false,
    ],
    [
      'a key the peer does not advertise',
      apply([
        [0, round([peer('peer', 1, [])])],
        [HB, round([peer('peer', 2, [])])],
      ]),
      k,
      [k],
      HB,
      true,
    ],
    [
      'a key of a peer first seen with a stale last_seen',
      apply([
        [0, round([peer('peer', 1, [k], '2025-12-31T23:00:00Z')])],
        [HB, round([peer('peer', 1, [k], '2025-12-31T23:00:00Z')])],
      ]),
      k,
      [k],
      HB,
      true,
    ],
  ])('%s', (_, state, key, advertised, now, expected) => {
    expect(owns(state, key, advertised, now, config)).toBe(expected);
  });

  it('takes the key of a peer whose seq_no stays unchanged across successful views', () => {
    const rounds: Array<[number, MembershipRound]> = [];
    for (let t = 0; t <= timings.peerLivenessTimeout + HB; t += HB)
      rounds.push([t, round([peer('peer', 1, [k])])]);
    const state = apply(rounds);
    expect(owns(state, k, [k], timings.peerLivenessTimeout + HB, config)).toBe(true);
  });

  it('never ages peers during a view outage longer than the liveness timeout', () => {
    const rounds: Array<[number, MembershipRound]> = [[0, round([peer('peer', 1, [k])])]];
    for (let t = HB; t <= 3 * timings.peerLivenessTimeout; t += HB) rounds.push([t, round('fail')]);
    const now = 3 * timings.peerLivenessTimeout;
    expect(owns(apply(rounds), k, [k], now, config)).toBe(false);
  });
});

describe('membershipModel', () => {
  it('re-joins after regaining liveness: one more interval before owning', () => {
    const key = keyWonBy('me', 'peer');
    const lapsed = apply([
      [0, round()],
      [HB, round()],
      [HB * 4, round([], 'fail')],
    ]);
    const recovered = membershipModel(config, lapsed, round(), HB * 5).state;
    expect(recovered.firstAck).toBe(HB * 5);
    expect(owns(recovered, key, [key], HB * 5, config)).toBe(false);
    expect(owns(apply([[HB * 6, round()]], recovered), key, [key], HB * 6, config)).toBe(true);
  });

  it.each<[string, MembershipRound, string]>([
    ['both succeed', round(), 'NORMAL'],
    ['the heartbeat fails', round([], 'fail'), 'FAILING'],
    ['the view fails', round('fail'), 'FAILING'],
  ])('is %s → %s, waiting one interval', (_, r, control) => {
    const step = membershipModel(config, initialMembership, r, 0);
    expect(step.state.control).toBe(control);
    expect(step.wait).toBe(HB);
  });

  it('keeps the version of the last acknowledged heartbeat for a conditional leave', () => {
    expect(apply([[0, round()]]).written).toEqual({ seqNo: 1, primaryTerm: 1 });
  });
});

describe('membershipMachine', () => {
  it('runs a round every heartbeat interval; an action error counts as a failed round', async () => {
    const clock = virtualClock();
    let calls = 0;
    const machine = membershipMachine(async () => {
      calls++;
      if (calls === 2) throw new Error('boom');
      return round();
    }, config);
    const steps = await take(run(machine, clock), 4);
    expect(steps.map(({ state }) => state.control)).toEqual([
      'STARTING',
      'NORMAL',
      'FAILING',
      'NORMAL',
    ]);
    expect(clock.now()).toBe(2 * HB);
  });
});
