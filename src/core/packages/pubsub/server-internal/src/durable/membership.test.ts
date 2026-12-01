/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, take, virtualClock } from '@kbn/core-base-server-internal';
import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { DEFAULT_TIMINGS } from './constants';
import {
  initialMembership,
  membershipMachine,
  membershipModel,
  membershipRound,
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

/** A round at `at`: the view read, then the heartbeat (advertising keys unless 'bare'). */
const round = (
  docs: readonly ViewDoc[] | 'fail' = [],
  heartbeat: 'ok' | 'bare' | 'fail' = 'ok',
  at = 0
): MembershipRound => ({
  view: docs === 'fail' ? { ok: false, error: '503' } : { ok: true, at, wall: WALL, docs },
  heartbeat:
    heartbeat === 'fail'
      ? { ok: false, error: '429' }
      : { ok: true, at, advertised: heartbeat === 'ok', seqNo: 1, primaryTerm: 1 },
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

/** The round with its view and acknowledgement at `at`. */
const stamp = (r: MembershipRound, at: number): MembershipRound => ({
  view: r.view.ok ? { ...r.view, at } : r.view,
  heartbeat: r.heartbeat.ok ? { ...r.heartbeat, at } : r.heartbeat,
});
/** Applies rounds at the given times. */
const apply = (
  rounds: Array<[number, MembershipRound]>,
  from = initialMembership
): MembershipState =>
  rounds.reduce((state, [at, r]) => membershipModel(config, state, stamp(r, at)).state, from);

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
    const recovered = membershipModel(config, lapsed, round([], 'ok', HB * 5)).state;
    expect(recovered.firstAck).toBe(HB * 5);
    expect(owns(recovered, key, [key], HB * 5, config)).toBe(false);
    expect(owns(apply([[HB * 6, round()]], recovered), key, [key], HB * 6, config)).toBe(true);
  });

  it.each<[string, MembershipRound, Partial<MembershipState>]>([
    ['both succeed', round(), { lastAck: 0, firstAck: 0, viewAt: 0 }],
    ['the heartbeat fails', round([], 'fail'), { viewAt: 0 }],
    ['the view fails', round('fail', 'bare'), { lastAck: 0, firstAck: undefined }],
  ])('when %s, records it and waits one interval', (_, r, expected) => {
    const step = membershipModel(config, initialMembership, r);
    expect(step.state).toMatchObject(expected);
    expect(step.wait).toBe(HB);
  });

  it('stamps liveness at the acknowledgement, not when the round completes', () => {
    const r: MembershipRound = {
      view: { ok: true, at: 100, wall: WALL, docs: [] },
      heartbeat: { ok: true, at: 40, advertised: true },
    };
    expect(membershipModel(config, initialMembership, r).state).toMatchObject({
      lastAck: 40,
      firstAck: 40,
      viewAt: 100,
    });
  });

  it('joins only from the first heartbeat that advertised keys', () => {
    const bare = apply([[0, round('fail', 'bare')]]);
    expect(bare.firstAck).toBeUndefined();
    const joined = apply([[HB, round()]], bare);
    expect(joined.firstAck).toBe(HB);
    const key = keyWonBy('me', 'peer');
    expect(owns(joined, key, [key], HB, config)).toBe(false);
    expect(owns(joined, key, [key], 2 * HB, config)).toBe(true);
  });

  it('keeps the version of the last acknowledged heartbeat for a conditional leave', () => {
    expect(apply([[0, round()]]).written).toEqual({ seqNo: 1, primaryTerm: 1 });
  });
});

describe('membershipMachine', () => {
  it('runs a round every heartbeat interval; an action error counts as a failed round', async () => {
    const clock = virtualClock();
    let calls = 0;
    const views: boolean[] = [];
    const machine = membershipMachine(
      (hasView) => async () => {
        views.push(hasView);
        calls++;
        if (calls === 2) throw new Error('boom');
        return round([], 'ok', clock.now());
      },
      config
    );
    const steps = await take(run(machine, clock), 4);
    expect(steps.map(({ state }) => state.lastAck)).toEqual([undefined, 0, 0, 2 * HB]);
    expect(steps[2].event).toEqual({ type: 'round', heartbeatError: 'boom', viewError: 'boom' });
    expect(views).toEqual([false, true, true]);
    expect(clock.now()).toBe(2 * HB);
  });
});

describe('membershipRound', () => {
  const view = (overrides: object = {}) => ({
    took: 1,
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0, skipped: 0 },
    hits: { total: { value: 0, relation: 'eq' as const }, hits: [] },
    ...overrides,
  });
  const setup = (response: object) => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.search.mockResolvedValue(response as never);
    client.index.mockResolvedValue({ _seq_no: 3, _primary_term: 1 } as never);
    let now = 0;
    const nextRound = membershipRound({
      client,
      kibanaUuid: 'me',
      kibanaVersion: '9.7.0',
      advertised: () => ['__cleanup', 'k'],
      now: () => (now += 10),
      wall: () => WALL,
    });
    return { client, nextRound };
  };
  const keysSent = (client: ReturnType<typeof setup>['client']) =>
    (client.index.mock.calls[0][0] as { document: { keys: string[] } }).document.keys;

  it.each([
    ['timed out', view({ timed_out: true })],
    ['with a failed shard', view({ _shards: { total: 1, successful: 0, failed: 1, skipped: 0 } })],
    ['truncated', view({ hits: { total: { value: 1, relation: 'eq' }, hits: [] } })],
  ])('treats a view read %s as failed and advertises nothing before a first view', async (_, r) => {
    const { client, nextRound } = setup(r);
    const result = await nextRound(false)();
    expect(result.view).toEqual({ ok: false, error: 'incomplete membership view' });
    expect(keysSent(client)).toEqual([]);
    expect(result.heartbeat).toMatchObject({ ok: true, advertised: false });
  });

  it('reads the view first, then heartbeats with its keys, stamped at the acknowledgement', async () => {
    const { client, nextRound } = setup(view());
    const result = await nextRound(false)();
    expect(result.view).toMatchObject({ ok: true, at: 10 });
    expect(result.heartbeat).toEqual({
      ok: true,
      at: 20,
      advertised: true,
      seqNo: 3,
      primaryTerm: 1,
    });
    expect(keysSent(client)).toEqual(['__cleanup', 'k']);
  });

  it('keeps advertising during a view outage once it had a view', async () => {
    const { client, nextRound } = setup(view({ timed_out: true }));
    await nextRound(true)();
    expect(keysSent(client)).toEqual(['__cleanup', 'k']);
  });
});
