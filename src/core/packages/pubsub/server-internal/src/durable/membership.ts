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
import { errorMessage, STATE_INDEX, type DurableTimings } from './constants';
import { nodeId } from './state_store';
import { statusCode } from './indices';

/**
 * Membership (§4) as its own state-action machine (its cadence is the liveness assumption): each
 * step reads the view, then heartbeats, then waits one interval. Ownership is a pure function of
 * the state. A node advertises no keys before its first complete view, so peers keep them.
 */
export interface Peer {
  readonly seqNo: number;
  /** Time of the view read that first saw this `_seq_no`; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

export interface MembershipState {
  /** When the last heartbeat was acknowledged. */
  readonly lastAck?: number;
  /** First acknowledged heartbeat advertising keys since (re)gaining liveness: the join time. */
  readonly firstAck?: number;
  /** Last successful, complete view read; peers age only up to it. */
  readonly viewAt?: number;
  readonly peers: ReadonlyMap<string, Peer>;
  /** Version of the last acknowledged heartbeat, for a conditional leave. */
  readonly written?: { readonly seqNo: number; readonly primaryTerm: number };
}

export interface ViewDoc {
  readonly id: string;
  readonly seqNo: number;
  readonly keys: readonly string[];
  readonly lastSeen: string;
}

export interface MembershipRound {
  readonly view:
    | {
        readonly ok: true;
        readonly at: number;
        readonly wall: number;
        readonly docs: readonly ViewDoc[];
      }
    | { readonly ok: false; readonly error: string };
  readonly heartbeat:
    | {
        readonly ok: true;
        /** Monotonic time of the acknowledgement. */
        readonly at: number;
        /** The heartbeat carried keys (a view had been read). */
        readonly advertised: boolean;
        readonly seqNo?: number;
        readonly primaryTerm?: number;
      }
    | { readonly ok: false; readonly error: string };
}

export interface MembershipEvent {
  readonly type: 'round';
  readonly heartbeatError?: string;
  readonly viewError?: string;
}

export interface MembershipConfig {
  readonly kibanaUuid: string;
  readonly timings: DurableTimings;
}

/** Pinned wire format: every version must rank `(key, node)` pairs identically. */
export const rendezvousScore = (key: string, kibanaUuid: string): string =>
  createHash('sha256').update(`${key}\n${kibanaUuid}`).digest('hex');

export const initialMembership: MembershipState = { peers: new Map() };

const selfAlive = (state: MembershipState, now: number, timings: DurableTimings): boolean =>
  state.lastAck !== undefined && now - state.lastAck <= timings.selfLivenessTimeout;

/**
 * Whether this node is the rendezvous owner of `key` at `now`: it must be alive, joined (one
 * interval past its first acknowledged heartbeat), have read a view, and advertise the key.
 */
export const owns = (
  state: MembershipState,
  key: string,
  advertised: readonly string[],
  now: number,
  { kibanaUuid, timings }: MembershipConfig
): boolean => {
  const { firstAck, viewAt } = state;
  if (
    !selfAlive(state, now, timings) ||
    firstAck === undefined ||
    now - firstAck < timings.heartbeatInterval ||
    viewAt === undefined ||
    !advertised.includes(key)
  ) {
    return false;
  }
  const mine = rendezvousScore(key, kibanaUuid);
  for (const [id, peer] of state.peers) {
    const alive = viewAt - peer.changedAt < timings.peerLivenessTimeout;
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

export const membershipModel = (
  config: MembershipConfig,
  state: MembershipState,
  round: MembershipRound
): Step<MembershipState, MembershipEvent> => {
  let next: MembershipState = state;
  const { heartbeat, view } = round;
  if (view.ok) {
    const peers = nextPeers(state.peers, view.docs, view.wall, view.at, config);
    next = { ...next, viewAt: view.at, peers };
  }
  if (heartbeat.ok) {
    const { at, advertised, seqNo, primaryTerm } = heartbeat;
    // Regaining liveness is a re-join: wait one interval so peers' fresh heartbeats show up first.
    const joined = selfAlive(state, at, config.timings) ? state.firstAck : undefined;
    const firstAck = joined ?? (advertised ? at : undefined);
    const written =
      seqNo !== undefined && primaryTerm !== undefined ? { seqNo, primaryTerm } : undefined;
    next = { ...next, lastAck: at, firstAck, written };
  }
  return {
    state: next,
    event: {
      type: 'round',
      heartbeatError: heartbeat.ok ? undefined : heartbeat.error,
      viewError: view.ok ? undefined : view.error,
    },
    wait: config.timings.heartbeatInterval,
  };
};

/** `round(hasView)` builds the step's action; a round that throws counts as failed. */
export const membershipMachine = (
  round: (hasView: boolean) => Action<MembershipRound>,
  config: MembershipConfig
): StateActionMachine<MembershipState, MembershipRound, MembershipEvent> => ({
  initialState: initialMembership,
  next: (state) => round(state.viewAt !== undefined),
  model: (state, result) => {
    const failed = { ok: false, error: result.ok ? '' : result.error.message } as const;
    const value = result.ok ? result.value : { heartbeat: failed, view: failed };
    return membershipModel(config, state, value);
  },
});

export interface RoundDeps {
  readonly client: ElasticsearchClient;
  readonly kibanaUuid: string;
  readonly kibanaVersion: string;
  /** Keys to advertise once a view has been read. */
  readonly advertised: () => readonly string[];
  readonly now: () => number;
  readonly wall: () => number;
}

/** One round: read the view, then heartbeat (with keys once a view was read). Never throws. */
export const membershipRound =
  ({ client, kibanaUuid, kibanaVersion, advertised, now, wall }: RoundDeps) =>
  (hasView: boolean): Action<MembershipRound> =>
  async () => {
    let view: MembershipRound['view'];
    try {
      const docs = await readView(client);
      view = { ok: true, at: now(), wall: wall(), docs };
    } catch (error) {
      view = { ok: false, error: errorMessage(error) };
    }
    let heartbeat: MembershipRound['heartbeat'];
    const keys = hasView || view.ok ? [...advertised()] : [];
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
      heartbeat = { ok: true, at: now(), advertised: keys.length > 0, seqNo, primaryTerm };
    } catch (error) {
      heartbeat = { ok: false, error: errorMessage(error) };
    }
    return { view, heartbeat };
  };

const readView = async (client: ElasticsearchClient): Promise<ViewDoc[]> => {
  const response = await client.search<{ keys: string[]; last_seen: string }>({
    index: STATE_INDEX,
    query: { term: { type: 'node' } },
    size: 10_000,
    seq_no_primary_term: true,
    track_total_hits: true,
    _source: ['keys', 'last_seen'],
  });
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

/** Deletes this node's doc, conditional on its last heartbeat (a restart may have rewritten it). */
export const leave = async (
  client: ElasticsearchClient,
  kibanaUuid: string,
  written: MembershipState['written']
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
