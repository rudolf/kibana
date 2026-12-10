/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Action, StateActionMachine } from '@kbn/core-base-server-internal';
import { STATE_INDEX, type DurableTimings } from './constants';
import { transitionsFor, type StateOf, type StepOf } from './machine_types';
import { statusCode } from './indices';
import { nodeId } from './state_store';

/**
 * Membership (§4) as its own state-action machine (its cadence is the liveness assumption), with
 * the steps of `Handoff.tla`: VIEW reads the view, HEARTBEAT writes this node's doc, and the
 * driver then waits one interval. A view is applied before the heartbeat is sent, so the
 * consumption machine never acts on a view older than the one this node has read. Ownership is
 * a pure function of the state (`owns`). A node advertises no keys before its first complete view.
 */

export interface Peer {
  readonly seqNo: number;
  /** Time of the view read that first saw this `_seq_no`; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

/** What this node knows about the cluster; the same in both control states. */
interface View {
  /** When the last heartbeat was acknowledged. */
  readonly lastAckAt?: number;
  /** First acknowledged heartbeat advertising keys since (re)gaining liveness: the join time. */
  readonly joinAckAt?: number;
  /** Last successful, complete view read; peers age only up to it. */
  readonly viewReadAt?: number;
  readonly peers: ReadonlyMap<string, Peer>;
}

type StateIn<TName extends 'VIEW' | 'HEARTBEAT'> = View & { readonly controlState: TName };

/** The step to take next (`Handoff.tla`: mphase WAIT, BEAT). */
export type MembershipState = StateIn<'VIEW'> | StateIn<'HEARTBEAT'>;
type StateName = MembershipState['controlState'];

export const initialMembership: MembershipState = { controlState: 'VIEW', peers: new Map() };

/** The membership graph: a view, then a heartbeat, for ever. */
export const SUCCESSORS = {
  VIEW: ['HEARTBEAT'],
  HEARTBEAT: ['VIEW'],
} as const satisfies Record<StateName, readonly StateName[]>;

export interface ViewDoc {
  readonly id: string;
  readonly seqNo: number;
  readonly keys: readonly string[];
  readonly lastSeen: string;
}

/** A complete view; it is timestamped by the driver when the read completes. */
export interface ViewRead {
  readonly type: 'view_read';
  readonly wall: number;
  readonly docs: readonly ViewDoc[];
}

export interface HeartbeatAcked {
  readonly type: 'heartbeat_acked';
  /** The heartbeat carried keys (a view had been read). */
  readonly advertised: boolean;
}

export type MembershipResult = ViewRead | HeartbeatAcked;

export type MembershipEvent =
  | { readonly type: 'viewRead' }
  | { readonly type: 'viewFailed'; readonly error: string }
  | { readonly type: 'heartbeatAcked' }
  | { readonly type: 'heartbeatFailed'; readonly error: string };

export interface MembershipConfig {
  readonly kibanaUuid: string;
  readonly timings: DurableTimings;
}

export interface MembershipIO {
  readonly readView: Action<ViewRead>;
  /** `hasView`: a view has been read, so the heartbeat may advertise keys. */
  readonly heartbeat: (hasView: boolean) => Promise<HeartbeatAcked>;
}

/** Pinned wire format: every version must rank `(key, node)` pairs identically. */
export const rendezvousScore = (key: string, kibanaUuid: string): string =>
  createHash('sha256').update(`${key}\n${kibanaUuid}`).digest('hex');

const selfAlive = (state: MembershipState, now: number, timings: DurableTimings): boolean =>
  state.lastAckAt !== undefined && now - state.lastAckAt <= timings.selfLivenessTimeout;

/**
 * Whether this node is the rendezvous owner of `key` at `now` (`Handoff.tla`: Owner): it must
 * be alive, joined (the join wait past its join acknowledgement), have read a view, and
 * advertise the key. Nodes never agree on this: it admits new work, it is not a lock.
 */
export const owns = (
  state: MembershipState,
  key: string,
  advertised: readonly string[],
  now: number,
  { kibanaUuid, timings }: MembershipConfig
): boolean => {
  const { joinAckAt, viewReadAt } = state;
  if (
    !selfAlive(state, now, timings) ||
    joinAckAt === undefined ||
    now - joinAckAt < timings.joinWait ||
    viewReadAt === undefined ||
    !advertised.includes(key)
  ) {
    return false;
  }
  const mine = rendezvousScore(key, kibanaUuid);
  for (const [id, peer] of state.peers) {
    const alive = viewReadAt - peer.changedAt < timings.peerLivenessTimeout;
    if (alive && peer.keys.has(key) && rendezvousScore(key, id) > mine) {
      return false;
    }
  }
  return true;
};

const nextPeers = (
  previous: ReadonlyMap<string, Peer>,
  docs: readonly ViewDoc[],
  wall: number,
  now: number,
  { kibanaUuid, timings }: MembershipConfig
): Map<string, Peer> => {
  const peers = new Map<string, Peer>();
  for (const { id, seqNo, keys, lastSeen } of docs) {
    if (id === kibanaUuid) continue;
    const before = previous.get(id);
    let changedAt = before?.seqNo === seqNo ? before.changedAt : now;
    if (!before && wall - Date.parse(lastSeen) > timings.staleDocAge) {
      changedAt = -Infinity;
    }
    peers.set(id, { seqNo, changedAt, keys: new Set(keys) });
  }
  return peers;
};

/** The membership machine, for the shared step typing (`machine_types.ts`). */
interface Membership {
  readonly state: MembershipState;
  readonly graph: typeof SUCCESSORS;
  readonly event: MembershipEvent;
}

/** What this node knows about the cluster carries over from one step to the next. */
const transitionTo = transitionsFor<Membership, keyof View>([
  'lastAckAt',
  'joinAckAt',
  'viewReadAt',
  'peers',
]);

const STEPS = {
  /** In VIEW, read the view (a failed read keeps the previous one); then HEARTBEAT at once. */
  VIEW: (
    state: StateOf<Membership, 'VIEW'>,
    io: MembershipIO,
    config: MembershipConfig
  ): StepOf<Membership, 'VIEW', ViewRead> => ({
    action: io.readView,
    // A rejected action is a failed step; the time is when the action completed.
    transition: (result) => {
      if (!result.ok) {
        return transitionTo(state, 'HEARTBEAT', {}, [
          { type: 'viewFailed', error: result.error.message },
        ]);
      }
      const { completedAt: at, value } = result;
      const peers = nextPeers(state.peers, value.docs, value.wall, at, config);
      return transitionTo(state, 'HEARTBEAT', { viewReadAt: at, peers }, [{ type: 'viewRead' }]);
    },
  }),

  /** In HEARTBEAT, write this node's doc; then VIEW after one interval. */
  HEARTBEAT: (
    state: StateOf<Membership, 'HEARTBEAT'>,
    io: MembershipIO,
    { timings }: MembershipConfig
  ): StepOf<Membership, 'HEARTBEAT', HeartbeatAcked> => ({
    action: () => io.heartbeat(state.viewReadAt !== undefined),
    transition: (result) => {
      const wait = timings.heartbeatInterval;
      if (!result.ok) {
        const failed = { type: 'heartbeatFailed', error: result.error.message } as const;
        return transitionTo(state, 'VIEW', {}, [failed], wait);
      }
      const { completedAt: at, value } = result;
      // Regaining liveness is a re-join: wait again so peers' fresh heartbeats show up first.
      const joined = selfAlive(state, at, timings) ? state.joinAckAt : undefined;
      const joinAckAt = joined ?? (value.advertised ? at : undefined);
      const acked = [{ type: 'heartbeatAcked' } as const];
      return transitionTo(state, 'VIEW', { lastAckAt: at, joinAckAt }, acked, wait);
    },
  }),
} as const satisfies Record<StateName, unknown>;

/** The step of `state`: the one cast of the dispatch. */
export const membershipStep = (
  state: MembershipState,
  io: MembershipIO,
  config: MembershipConfig
): StepOf<Membership, StateName, MembershipResult> =>
  (
    STEPS[state.controlState] as unknown as (
      state: MembershipState,
      io: MembershipIO,
      config: MembershipConfig
    ) => StepOf<Membership, StateName, MembershipResult>
  )(state, io, config);

export const membershipMachine = (
  io: MembershipIO,
  config: MembershipConfig
): StateActionMachine<MembershipState, MembershipResult, readonly MembershipEvent[]> => ({
  initialState: initialMembership,
  next: (state) => membershipStep(state, io, config).action,
  model: (state, result) => membershipStep(state, io, config).transition(result),
});

/**
 * Membership's invariant (Lamport §5.1.1), asserted by its tests after every transition: the
 * transition is in `SUCCESSORS`; acknowledgements and views only move forward; a node joins
 * only once it is acknowledged.
 */
export const assertMembershipInvariants = (
  state: MembershipState,
  previous?: MembershipState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`membership invariant violated in ${state.controlState}: ${clause}`);
  };
  const { lastAckAt, joinAckAt } = state;
  check(
    joinAckAt === undefined || (lastAckAt !== undefined && joinAckAt <= lastAckAt),
    'joined at an acknowledged heartbeat'
  );
  if (!previous) return;
  const successors: readonly StateName[] = SUCCESSORS[previous.controlState];
  check(
    successors.includes(state.controlState),
    `${previous.controlState} → ${state.controlState}`
  );
  const forward = (key: 'lastAckAt' | 'viewReadAt') =>
    previous[key] === undefined || (state[key] ?? -Infinity) >= (previous[key] ?? -Infinity);
  check(forward('lastAckAt'), 'lastAckAt never moves back');
  check(forward('viewReadAt'), 'viewReadAt never moves back');
};

/** Version of a heartbeat Elasticsearch acknowledged, for a conditional leave. */
export interface NodeDocVersion {
  readonly seqNo: number;
  readonly primaryTerm: number;
}

export interface MembershipDeps {
  readonly client: ElasticsearchClient;
  readonly kibanaUuid: string;
  readonly kibanaVersion: string;
  /** Keys to advertise once a view has been read. */
  readonly advertised: () => readonly string[];
  readonly wall: () => number;
  /** Receives the version of every acknowledged heartbeat, also one whose step is dropped at stop. */
  readonly onAck: (version: NodeDocVersion | undefined) => void;
}

/**
 * The Elasticsearch side of the machine: one search, one index write; a failure is thrown. The
 * driver starts no step once stopped, so no heartbeat is sent after a stop. A heartbeat in
 * flight at the stop is not aborted (Elasticsearch may have applied it already): the machine
 * ends when it has been answered, and `onAck` has its version for the leave.
 */
export const membershipIO = ({
  client,
  kibanaUuid,
  kibanaVersion,
  advertised,
  wall,
  onAck,
}: MembershipDeps): MembershipIO => ({
  readView: async (signal) => {
    const response = await client.search<{ keys: string[]; last_seen: string }>(
      {
        index: STATE_INDEX,
        query: { term: { type: 'node' } },
        size: 10_000,
        seq_no_primary_term: true,
        track_total_hits: true,
        _source: ['keys', 'last_seen'],
      },
      { signal }
    );
    const { total, hits } = response.hits;
    const count = typeof total === 'number' ? total : total?.value ?? 0;
    // A partial view would age or drop peers that are alive.
    if (response.timed_out || response._shards.failed > 0 || count > hits.length) {
      throw new Error('incomplete membership view');
    }
    const docs = hits.flatMap(({ _id, _seq_no, _source }) =>
      _id && _source && _seq_no !== undefined
        ? [
            {
              id: _id.slice('node:'.length),
              seqNo: _seq_no,
              keys: _source.keys,
              lastSeen: _source.last_seen,
            },
          ]
        : []
    );
    return { type: 'view_read', wall: wall(), docs };
  },
  heartbeat: async (hasView) => {
    const keys = hasView ? [...advertised()] : [];
    const response = await client.index({
      index: STATE_INDEX,
      id: nodeId(kibanaUuid),
      document: {
        type: 'node',
        keys,
        last_seen: new Date(wall()).toISOString(),
        kibana_version: kibanaVersion,
      },
      require_alias: true,
    });
    const { _seq_no: seqNo, _primary_term: primaryTerm } = response;
    onAck(seqNo !== undefined && primaryTerm !== undefined ? { seqNo, primaryTerm } : undefined);
    return { type: 'heartbeat_acked', advertised: keys.length > 0 };
  },
});

/**
 * Deletes this node's doc, conditional on its last acknowledged heartbeat (a restart may have
 * rewritten it). Call it only once the machine has ended: no heartbeat is in flight then.
 */
export const leave = async (
  client: ElasticsearchClient,
  kibanaUuid: string,
  written: NodeDocVersion | undefined
): Promise<void> => {
  if (!written) return;
  try {
    await client.delete({
      index: STATE_INDEX,
      id: nodeId(kibanaUuid),
      if_seq_no: written.seqNo,
      if_primary_term: written.primaryTerm,
    });
  } catch (error) {
    if (statusCode(error) !== 404 && statusCode(error) !== 409) {
      throw error;
    }
  }
};
