/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, take, virtualClock, type ActionResult } from '@kbn/core-base-server-internal';
import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { DEFAULT_TIMINGS } from './constants';
import {
  assertMembershipInvariants,
  initialMembership,
  membershipIO,
  membershipMachine,
  membershipStep,
  owns,
  rendezvousScore,
  SUCCESSORS,
  type MembershipIO,
  type MembershipResult,
  type MembershipState,
  type NodeDocVersion,
  type ViewDoc,
} from './membership';

const timings = DEFAULT_TIMINGS;
const config = { kibanaUuid: 'me', timings };
const WALL = Date.parse('2026-01-01T00:00:00Z');
const HB = timings.heartbeatInterval;
const J = timings.joinWait;

type Result = ActionResult<MembershipResult>;

/** A round's two results: the view read, then the heartbeat (advertising keys unless 'bare'). */
type Round = readonly [view: Result, heartbeat: Result];
const round = (
  docs: readonly ViewDoc[] | 'fail' = [],
  heartbeat: 'ok' | 'bare' | 'fail' = 'ok',
  at = 0
): Round => [
  docs === 'fail'
    ? { ok: false, error: new Error('503'), completedAt: at }
    : { ok: true, value: { type: 'view_read', wall: WALL, docs }, completedAt: at },
  heartbeat === 'fail'
    ? { ok: false, error: new Error('429'), completedAt: at }
    : {
        ok: true,
        value: { type: 'heartbeat_acked', advertised: heartbeat === 'ok' },
        completedAt: at,
      },
];

/** In `state`, the action resulted in `result`: the transition, checked against the invariant. */
const membershipModel = (state: MembershipState, result: Result) => {
  const step = membershipStep(state, {} as MembershipIO, config).transition(result);
  assertMembershipInvariants(step.state, state);
  return step;
};

const peer = (
  id: string,
  seqNo: number,
  keys: string[],
  lastSeen = '2026-01-01T00:00:00Z'
): ViewDoc => ({ id, seqNo, keys, lastSeen });

const stamp = (result: Result, at: number): Result => ({ ...result, completedAt: at });

/** Applies rounds (VIEW, then HEARTBEAT) at the given times. */
const apply = (
  rounds: Array<[number, Round]>,
  from: MembershipState = initialMembership
): MembershipState =>
  rounds.reduce(
    (state, [at, [view, heartbeat]]) =>
      membershipModel(membershipModel(state, stamp(view, at)).state, stamp(heartbeat, at)).state,
    from
  );

/** A key that `winner` outranks `loser` for. */
const keyWonBy = (winner: string, loser: string): string => {
  for (let i = 0; ; i++) {
    const key = `c${i}:t`;
    if (rendezvousScore(key, winner) > rendezvousScore(key, loser)) return key;
  }
};

describe('rendezvousScore', () => {
  it('pins the wire format: sha256("key\nnode")', () => {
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
    ['one heartbeat interval after joining: still waiting', joined, mine, [mine], HB, false],
    ['just before the join wait ends', joined, mine, [mine], J - 1, false],
    [
      'without a successful view, even when heartbeating and joined',
      apply([
        [0, round('fail')],
        [HB, round('fail')],
      ]),
      mine,
      [mine],
      J,
      false,
    ],
    ['after the join wait and a view', joined, mine, [mine], J, true],
    ['a key it does not advertise', joined, mine, [], J, false],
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
      J,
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
      J,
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
      J,
      true,
    ],
  ])('%s', (_, state, key, advertised, now, expected) => {
    expect(owns(state, key, advertised, now, config)).toBe(expected);
  });

  it('takes the key of a peer whose seq_no stays unchanged across successful views', () => {
    const rounds: Array<[number, Round]> = [];
    for (let t = 0; t <= timings.peerLivenessTimeout + HB; t += HB) {
      rounds.push([t, round([peer('peer', 1, [k])])]);
    }
    const state = apply(rounds);
    expect(owns(state, k, [k], timings.peerLivenessTimeout + HB, config)).toBe(true);
  });

  it('never ages peers during a view outage longer than the liveness timeout', () => {
    const rounds: Array<[number, Round]> = [[0, round([peer('peer', 1, [k])])]];
    for (let t = HB; t <= 3 * timings.peerLivenessTimeout; t += HB) {
      rounds.push([t, round('fail')]);
    }
    const now = 3 * timings.peerLivenessTimeout;
    expect(owns(apply(rounds), k, [k], now, config)).toBe(false);
  });
});

describe('SUCCESSORS', () => {
  it('is the membership graph', () => {
    expect(SUCCESSORS).toMatchInlineSnapshot(`
      Object {
        "HEARTBEAT": Array [
          "VIEW",
        ],
        "VIEW": Array [
          "HEARTBEAT",
        ],
      }
    `);
  });
});

describe('membership steps', () => {
  const [viewOk, beatOk] = round();

  describe('in VIEW', () => {
    it.each<[string, MembershipState, Result, Partial<MembershipState>, string, number]>([
      [
        'view_read → HEARTBEAT updating viewReadAt and peers',
        initialMembership,
        viewOk,
        { controlState: 'HEARTBEAT', viewReadAt: 0 },
        'viewRead',
        0,
      ],
      [
        'view_failed → HEARTBEAT keeping previous view',
        { ...initialMembership, viewReadAt: 7 },
        round('fail')[0],
        { controlState: 'HEARTBEAT', viewReadAt: 7 },
        'viewFailed',
        0,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = membershipModel(state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.map(({ type }) => type)).toEqual([expectedEvent]);
      expect(step.wait).toBe(wait);
    });
  });

  describe('in HEARTBEAT', () => {
    const inHeartbeat: MembershipState = { ...initialMembership, controlState: 'HEARTBEAT' };

    it.each<[string, MembershipState, Result, Partial<MembershipState>, string, number]>([
      [
        'heartbeat_acked (advertised) → VIEW, alive and joining',
        inHeartbeat,
        beatOk,
        { controlState: 'VIEW', lastAckAt: 0, joinAckAt: 0 },
        'heartbeatAcked',
        HB,
      ],
      [
        'heartbeat_acked (bare) → VIEW, alive, not joining yet',
        inHeartbeat,
        round([], 'bare')[1],
        { controlState: 'VIEW', lastAckAt: 0, joinAckAt: undefined },
        'heartbeatAcked',
        HB,
      ],
      [
        'heartbeat_failed → VIEW, keeping previous liveness state',
        { ...inHeartbeat, lastAckAt: 3 },
        round([], 'fail')[1],
        { controlState: 'VIEW', lastAckAt: 3 },
        'heartbeatFailed',
        HB,
      ],
    ])('%s', (_, state, result, expectedState, expectedEvent, wait) => {
      const step = membershipModel(state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.map(({ type }) => type)).toEqual([expectedEvent]);
      expect(step.wait).toBe(wait);
    });
  });

  it('applies a view before the heartbeat is sent: ownership follows it at once', () => {
    const k = keyWonBy('peer', 'me');
    const owner = apply([
      [0, round()],
      [HB, round()],
      [2 * HB, round()],
    ]);
    expect(owns(owner, k, [k], J + HB, config)).toBe(true);
    const [view] = round([peer('peer', 1, [k])], 'ok', J + HB);
    const seen = membershipModel(owner, view).state;
    expect(seen.controlState).toBe('HEARTBEAT');
    expect(owns(seen, k, [k], J + HB, config)).toBe(false);
  });

  it('re-joins after regaining liveness: the join wait starts again', () => {
    const key = keyWonBy('me', 'peer');
    const lapsed = apply([
      [0, round()],
      [HB, round()],
      [HB * 4, round([], 'fail')],
    ]);
    const recovered = apply([[HB * 5, round()]], lapsed);
    expect(recovered.joinAckAt).toBe(HB * 5);
    expect(owns(recovered, key, [key], HB * 5 + J - 1, config)).toBe(false);
    const later = apply([[HB * 6, round()]], recovered);
    expect(owns(later, key, [key], HB * 5 + J, config)).toBe(true);
  });

  it('joins only from the first heartbeat that advertised keys, and waits from there', () => {
    const bare = apply([[0, round('fail', 'bare')]]);
    expect(bare.joinAckAt).toBeUndefined();
    const joined = apply([[HB, round()]], bare);
    expect(joined.joinAckAt).toBe(HB);
    expect(apply([[2 * HB, round()]], joined).joinAckAt).toBe(HB);
    const key = keyWonBy('me', 'peer');
    expect(owns(joined, key, [key], HB + J - 1, config)).toBe(false);
    expect(owns(apply([[2 * HB, round()]], joined), key, [key], HB + J, config)).toBe(true);
  });
});

describe('membershipMachine', () => {
  it('reads the view, heartbeats at once, then waits one interval; a rejected action is a failed step', async () => {
    const clock = virtualClock();
    const calls: string[] = [];
    let beats = 0;
    const machine = membershipMachine(
      {
        readView: async () => {
          calls.push(`view@${clock.now()}`);
          return { type: 'view_read', wall: WALL, docs: [] };
        },
        heartbeat: async (hasView) => {
          calls.push(`beat(${hasView})@${clock.now()}`);
          if (++beats === 2) throw new Error('boom');
          return { type: 'heartbeat_acked', advertised: hasView };
        },
      },
      config
    );
    const steps = await take(run(machine, clock), 7);
    expect(calls).toEqual([
      'view@0',
      'beat(true)@0',
      `view@${HB}`,
      `beat(true)@${HB}`,
      `view@${2 * HB}`,
      `beat(true)@${2 * HB}`,
    ]);
    expect(steps.map(({ state }) => state.controlState)).toEqual([
      'VIEW',
      'HEARTBEAT',
      'VIEW',
      'HEARTBEAT',
      'VIEW',
      'HEARTBEAT',
      'VIEW',
    ]);
    expect(steps[4].event).toEqual([{ type: 'heartbeatFailed', error: 'boom' }]);
    expect(steps.map(({ state }) => state.lastAckAt)).toEqual([
      undefined,
      undefined,
      0,
      0,
      0,
      0,
      2 * HB,
    ]);
  });

  it('sends no heartbeat once stopped after the view read', async () => {
    const stop = new AbortController();
    const heartbeat = jest.fn();
    const machine = membershipMachine(
      {
        readView: async () => {
          stop.abort();
          return { type: 'view_read', wall: WALL, docs: [] };
        },
        heartbeat,
      },
      config
    );
    await take(run(machine, virtualClock(), stop.signal), 5);
    expect(heartbeat).not.toHaveBeenCalled();
  });
});

describe('membershipIO', () => {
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
    const acks: Array<NodeDocVersion | undefined> = [];
    const io = membershipIO({
      client,
      kibanaUuid: 'me',
      kibanaVersion: '9.7.0',
      advertised: () => ['__cleanup', 'k'],
      wall: () => WALL,
      onAck: (version) => acks.push(version),
    });
    return { client, io, acks };
  };
  const keysSent = (client: ReturnType<typeof setup>['client']) =>
    (client.index.mock.calls[0][0] as { document: { keys: string[] } }).document.keys;

  it.each([
    ['timed out', view({ timed_out: true })],
    ['with a failed shard', view({ _shards: { total: 1, successful: 0, failed: 1, skipped: 0 } })],
    ['truncated', view({ hits: { total: { value: 1, relation: 'eq' }, hits: [] } })],
  ])('fails a view read %s', async (_, response) => {
    const { io } = setup(response);
    await expect(io.readView()).rejects.toThrow('incomplete membership view');
  });

  it('reads the view with the wall time it was read at', async () => {
    const { io } = setup(view());
    expect(await io.readView()).toEqual({ type: 'view_read', wall: WALL, docs: [] });
  });

  it('advertises nothing before a first view, its keys after; reports each acknowledged version', async () => {
    const { client, io, acks } = setup(view());
    expect(await io.heartbeat(false)).toEqual({ type: 'heartbeat_acked', advertised: false });
    expect(keysSent(client)).toEqual([]);
    client.index.mockClear();
    expect(await io.heartbeat(true)).toEqual({ type: 'heartbeat_acked', advertised: true });
    expect(keysSent(client)).toEqual(['__cleanup', 'k']);
    expect(acks).toEqual([
      { seqNo: 3, primaryTerm: 1 },
      { seqNo: 3, primaryTerm: 1 },
    ]);
  });

  it('aborts a view read with the machine, but never a heartbeat already sent', async () => {
    const { client, io, acks } = setup(view());
    const stop = new AbortController();
    await io.readView(stop.signal);
    expect(client.search.mock.calls[0][1]).toEqual({ signal: stop.signal });
    stop.abort();
    expect(await io.heartbeat(true)).toMatchObject({ type: 'heartbeat_acked' });
    expect(client.index.mock.calls[0]).toHaveLength(1);
    expect(acks).toEqual([{ seqNo: 3, primaryTerm: 1 }]);
  });

  it('fails a heartbeat without an ack', async () => {
    const { client, io, acks } = setup(view());
    client.index.mockRejectedValue(new Error('429'));
    await expect(io.heartbeat(true)).rejects.toThrow('429');
    expect(acks).toEqual([]);
  });
});
