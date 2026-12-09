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
import { DEFAULT_TIMINGS } from '../constants';
import { membershipActions, type NodeDocVersion } from './actions';
import { membershipMachine, membershipModel } from './model';
import { owns, rendezvousScore } from './owns';
import {
  initialMembership,
  type MembershipResult,
  type MembershipState,
  type ViewDoc,
} from './state';

const timings = DEFAULT_TIMINGS;
const config = { kibanaUuid: 'me', timings };
const WALL = Date.parse('2026-01-01T00:00:00Z');
const HB = timings.heartbeatInterval;
const J = timings.joinWait;

/** A round's two results: the view read, then the heartbeat (advertising keys unless 'bare'). */
type Round = readonly [view: MembershipResult, heartbeat: MembershipResult];
const round = (
  docs: readonly ViewDoc[] | 'fail' = [],
  heartbeat: 'ok' | 'bare' | 'fail' = 'ok',
  at = 0
): Round => [
  docs === 'fail'
    ? { type: 'view_failed', error: '503' }
    : { type: 'view_read', at, wall: WALL, docs },
  heartbeat === 'fail'
    ? { type: 'heartbeat_failed', error: '429' }
    : { type: 'heartbeat_acked', at, advertised: heartbeat === 'ok' },
];

const peer = (
  id: string,
  seqNo: number,
  keys: string[],
  lastSeen = '2026-01-01T00:00:00Z'
): ViewDoc => ({ id, seqNo, keys, lastSeen });

const stamp = (result: MembershipResult, at: number): MembershipResult =>
  result.type === 'view_read' || result.type === 'heartbeat_acked' ? { ...result, at } : result;

/** Applies rounds (VIEW, then HEARTBEAT) at the given times. */
const apply = (
  rounds: Array<[number, Round]>,
  from: MembershipState = initialMembership
): MembershipState =>
  rounds.reduce(
    (state, [at, [view, heartbeat]]) =>
      membershipModel(
        config,
        membershipModel(config, state, stamp(view, at)).state,
        stamp(heartbeat, at)
      ).state,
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

describe('membershipModel', () => {
  const [viewOk, beatOk] = round();

  describe('in VIEW', () => {
    it.each<[string, MembershipState, MembershipResult, Partial<MembershipState>, string, number]>([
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
      const step = membershipModel(config, state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.type).toBe(expectedEvent);
      expect(step.wait).toBe(wait);
    });
  });

  describe('in HEARTBEAT', () => {
    const inHeartbeat: MembershipState = { ...initialMembership, controlState: 'HEARTBEAT' };

    it.each<[string, MembershipState, MembershipResult, Partial<MembershipState>, string, number]>([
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
      const step = membershipModel(config, state, result);
      expect(step.state).toMatchObject(expectedState);
      expect(step.event.type).toBe(expectedEvent);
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
    const seen = membershipModel(config, owner, view).state;
    expect(seen.controlState).toBe('HEARTBEAT');
    expect(owns(seen, k, [k], J + HB, config)).toBe(false);
  });

  it.each<[MembershipState, MembershipResult]>([
    [initialMembership, beatOk],
    [{ ...initialMembership, controlState: 'HEARTBEAT' }, viewOk],
  ])('rejects a result the controlState cannot produce (%#)', (state, result) => {
    expect(() => membershipModel(config, state, result)).toThrow(/unexpected/);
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
  it('reads the view, heartbeats at once, then waits one interval; a throwing action is a failed step', async () => {
    const clock = virtualClock();
    const calls: string[] = [];
    let beats = 0;
    const machine = membershipMachine(
      {
        viewRead: async () => {
          calls.push(`view@${clock.now()}`);
          return { type: 'view_read', at: clock.now(), wall: WALL, docs: [] };
        },
        heartbeat: (hasView) => async () => {
          calls.push(`beat(${hasView})@${clock.now()}`);
          if (++beats === 2) throw new Error('boom');
          return { type: 'heartbeat_acked', at: clock.now(), advertised: hasView };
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
    expect(steps[4].event).toEqual({ type: 'heartbeatFailed', error: 'boom' });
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
        viewRead: async () => {
          stop.abort();
          return { type: 'view_read', at: 0, wall: WALL, docs: [] };
        },
        heartbeat: () => heartbeat,
      },
      config
    );
    await take(run(machine, virtualClock(), stop.signal), 5);
    expect(heartbeat).not.toHaveBeenCalled();
  });
});

describe('membershipActions', () => {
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
    const acks: Array<NodeDocVersion | undefined> = [];
    const actions = membershipActions({
      client,
      kibanaUuid: 'me',
      kibanaVersion: '9.7.0',
      advertised: () => ['__cleanup', 'k'],
      now: () => (now += 10),
      wall: () => WALL,
      onAck: (version) => acks.push(version),
    });
    return { client, actions, acks };
  };
  const keysSent = (client: ReturnType<typeof setup>['client']) =>
    (client.index.mock.calls[0][0] as { document: { keys: string[] } }).document.keys;

  it.each([
    ['timed out', view({ timed_out: true })],
    ['with a failed shard', view({ _shards: { total: 1, successful: 0, failed: 1, skipped: 0 } })],
    ['truncated', view({ hits: { total: { value: 1, relation: 'eq' }, hits: [] } })],
  ])('treats a view read %s as view_failed', async (_, response) => {
    const { actions } = setup(response);
    expect(await actions.viewRead()).toEqual({
      type: 'view_failed',
      error: 'incomplete membership view',
    });
  });

  it('stamps the view at its own boundary', async () => {
    const { actions } = setup(view());
    expect(await actions.viewRead()).toMatchObject({ type: 'view_read', at: 10, docs: [] });
  });

  it('advertises nothing before a first view, its keys after; reports each acknowledged version', async () => {
    const { client, actions, acks } = setup(view());
    expect(await actions.heartbeat(false)()).toEqual({
      type: 'heartbeat_acked',
      at: 10,
      advertised: false,
    });
    expect(keysSent(client)).toEqual([]);
    client.index.mockClear();
    expect(await actions.heartbeat(true)()).toMatchObject({
      type: 'heartbeat_acked',
      advertised: true,
    });
    expect(keysSent(client)).toEqual(['__cleanup', 'k']);
    expect(acks).toEqual([
      { seqNo: 3, primaryTerm: 1 },
      { seqNo: 3, primaryTerm: 1 },
    ]);
  });

  it('aborts a view read with the machine, but never a heartbeat already sent', async () => {
    const { client, actions, acks } = setup(view());
    const stop = new AbortController();
    await actions.viewRead(stop.signal);
    expect(client.search.mock.calls[0][1]).toEqual({ signal: stop.signal });
    stop.abort();
    expect(await actions.heartbeat(true)(stop.signal)).toMatchObject({ type: 'heartbeat_acked' });
    expect(client.index.mock.calls[0]).toHaveLength(1);
    expect(acks).toEqual([{ seqNo: 3, primaryTerm: 1 }]);
  });

  it('reports heartbeat_failed without an ack', async () => {
    const { client, actions, acks } = setup(view());
    client.index.mockRejectedValue(new Error('429'));
    expect(await actions.heartbeat(true)()).toEqual({ type: 'heartbeat_failed', error: '429' });
    expect(acks).toEqual([]);
  });
});
