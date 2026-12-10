/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';
import type { Action, StateActionMachine } from '@kbn/core-base-server-internal';
import type { DurableTimings } from './constants';
import { transitionsFor, type StateOf, type StepOf } from './machine_types';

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
