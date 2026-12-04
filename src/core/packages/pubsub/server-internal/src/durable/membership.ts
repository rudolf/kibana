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
import type { Action, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { errorMessage, joinWait, STATE_INDEX, type DurableTimings } from './constants';
import { nodeId } from './state_store';
import { statusCode } from './indices';

/**
 * Membership (§4) as its own state-action machine (its cadence is the liveness assumption), with
 * the steps of `Handoff.tla`: VIEW reads the view, HEARTBEAT writes this node's doc, and the
 * driver then waits one interval. A view is applied before the heartbeat is sent, so the
 * consumption machine never acts on a view older than the one this node has read. Ownership is
 * a pure function of the state. A node advertises no keys before its first complete view.
 */
export interface Peer {
  readonly seqNo: number;
  /** Time of the view read that first saw this `_seq_no`; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

export interface MembershipState {
  /** The step to take next (`Handoff.tla`: mphase WAIT, BEAT). */
  readonly phase: 'VIEW' | 'HEARTBEAT';
  /** When the last heartbeat was acknowledged. */
  readonly lastAckAt?: number;
  /** First acknowledged heartbeat advertising keys since (re)gaining liveness: the join time. */
  readonly joinAckAt?: number;
  /** Last successful, complete view read; peers age only up to it. */
  readonly viewReadAt?: number;
  readonly peers: ReadonlyMap<string, Peer>;
}

export interface ViewDoc {
  readonly id: string;
  readonly seqNo: number;
  readonly keys: readonly string[];
  readonly lastSeen: string;
}

/** What a step found, timestamped at its own boundary. */
export type MembershipResult =
  | {
      readonly type: 'view';
      readonly ok: true;
      readonly at: number;
      readonly wall: number;
      readonly docs: readonly ViewDoc[];
    }
  | {
      readonly type: 'heartbeat';
      readonly ok: true;
      /** Monotonic time of the acknowledgement. */
      readonly at: number;
      /** The heartbeat carried keys (a view had been read). */
      readonly advertised: boolean;
    }
  | { readonly type: 'view' | 'heartbeat'; readonly ok: false; readonly error: string };

export interface MembershipEvent {
  readonly type: 'view' | 'heartbeat';
  readonly error?: string;
}

export interface MembershipConfig {
  readonly kibanaUuid: string;
  readonly timings: DurableTimings;
}

/** Pinned wire format: every version must rank `(key, node)` pairs identically. */
export const rendezvousScore = (key: string, kibanaUuid: string): string =>
  createHash('sha256').update(`${key}\n${kibanaUuid}`).digest('hex');

export const initialMembership: MembershipState = { phase: 'VIEW', peers: new Map() };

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
    now - joinAckAt < joinWait(timings) ||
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

/**
 * VIEW folds a view read (a failed one keeps the previous view) and goes to HEARTBEAT at once;
 * HEARTBEAT folds the acknowledgement and waits one interval before the next VIEW.
 */
export const membershipModel = (
  config: MembershipConfig,
  state: MembershipState,
  result: MembershipResult
): Step<MembershipState, MembershipEvent> => {
  const error = result.ok ? undefined : result.error;
  if (state.phase === 'VIEW' && result.type === 'view') {
    const seen = result.ok
      ? {
          viewReadAt: result.at,
          peers: nextPeers(state.peers, result.docs, result.wall, result.at, config),
        }
      : {};
    return {
      state: { ...state, ...seen, phase: 'HEARTBEAT' },
      event: { type: 'view', error },
      wait: 0,
    };
  }
  if (state.phase === 'HEARTBEAT' && result.type === 'heartbeat') {
    let next: MembershipState = { ...state, phase: 'VIEW' };
    if (result.ok) {
      const { at, advertised } = result;
      // Regaining liveness is a re-join: wait again so peers' fresh heartbeats show up first.
      const joined = selfAlive(state, at, config.timings) ? state.joinAckAt : undefined;
      const joinAckAt = joined ?? (advertised ? at : undefined);
      next = { ...next, lastAckAt: at, joinAckAt };
    }
    const wait = config.timings.heartbeatInterval;
    return { state: next, event: { type: 'heartbeat', error }, wait };
  }
  throw new Error(`unexpected ${result.type} result in ${state.phase}`);
};

export interface MembershipActions {
  readonly viewRead: Action<MembershipResult>;
  /** `hasView`: a view has been read, so the heartbeat may advertise keys. */
  readonly heartbeat: (hasView: boolean) => Action<MembershipResult>;
}

/** An action that throws counts as that step having failed. */
export const membershipMachine = (
  actions: MembershipActions,
  config: MembershipConfig
): StateActionMachine<MembershipState, MembershipResult, MembershipEvent> => ({
  initialState: initialMembership,
  next: (state) =>
    state.phase === 'VIEW' ? actions.viewRead : actions.heartbeat(state.viewReadAt !== undefined),
  model: (state, result) => {
    const type = state.phase === 'VIEW' ? 'view' : 'heartbeat';
    const failed = { type, ok: false, error: result.ok ? '' : result.error.message } as const;
    return membershipModel(config, state, result.ok ? result.value : failed);
  },
});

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
  readonly now: () => number;
  readonly wall: () => number;
  /** Receives the version of every acknowledged heartbeat, also one whose step is dropped at stop. */
  readonly onAck: (version: NodeDocVersion | undefined) => void;
}

/**
 * The Elasticsearch side of the machine: one search, one index write. Neither throws. The
 * driver starts no step once stopped, so no heartbeat is sent after a stop. A heartbeat in
 * flight at the stop is not aborted (Elasticsearch may have applied it already): the machine
 * ends when it has been answered, and `onAck` has its version for the leave.
 */
export const membershipActions = ({
  client,
  kibanaUuid,
  kibanaVersion,
  advertised,
  now,
  wall,
  onAck,
}: MembershipDeps): MembershipActions => ({
  viewRead: async (signal) => {
    try {
      const docs = await readView(client, signal);
      return { type: 'view', ok: true, at: now(), wall: wall(), docs };
    } catch (error) {
      return { type: 'view', ok: false, error: errorMessage(error) };
    }
  },
  heartbeat: (hasView) => async () => {
    const keys = hasView ? [...advertised()] : [];
    try {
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
      return { type: 'heartbeat', ok: true, at: now(), advertised: keys.length > 0 };
    } catch (error) {
      return { type: 'heartbeat', ok: false, error: errorMessage(error) };
    }
  },
});

const readView = async (client: ElasticsearchClient, signal?: AbortSignal): Promise<ViewDoc[]> => {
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
  return hits.flatMap(({ _id, _seq_no, _source }) =>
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
};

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
