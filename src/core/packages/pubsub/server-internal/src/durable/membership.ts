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
 * Membership (§4) as a state-action machine, like the ES version check: each step heartbeats and
 * reads the view, then waits one heartbeat interval. Ownership is a pure function of the state.
 */
export interface Peer {
  readonly seqNo: number;
  /** Time of the view read that first saw this `_seq_no`; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

export interface MembershipState {
  readonly control: 'STARTING' | 'NORMAL' | 'FAILING';
  readonly lastAck?: number;
  /** First acknowledged heartbeat since (re)gaining liveness: the join time. */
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
  readonly heartbeat:
    | { readonly ok: true; readonly seqNo?: number; readonly primaryTerm?: number }
    | { readonly ok: false; readonly error: string };
  readonly view:
    | { readonly ok: true; readonly wall: number; readonly docs: readonly ViewDoc[] }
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

export const initialMembership: MembershipState = { control: 'STARTING', peers: new Map() };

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
  round: MembershipRound,
  now: number
): Step<MembershipState, MembershipEvent> => {
  let next: MembershipState = state;
  const { heartbeat, view } = round;
  if (heartbeat.ok) {
    // Regaining liveness is a re-join: wait one interval so peers' fresh heartbeats show up first.
    const firstAck = selfAlive(state, now, config.timings) ? state.firstAck : now;
    const written =
      heartbeat.seqNo !== undefined && heartbeat.primaryTerm !== undefined
        ? { seqNo: heartbeat.seqNo, primaryTerm: heartbeat.primaryTerm }
        : undefined;
    next = { ...next, lastAck: now, firstAck, written };
  }
  if (view.ok) {
    next = {
      ...next,
      viewAt: now,
      peers: nextPeers(state.peers, view.docs, view.wall, now, config),
    };
  }
  return {
    state: { ...next, control: heartbeat.ok && view.ok ? 'NORMAL' : 'FAILING' },
    event: {
      type: 'round',
      heartbeatError: heartbeat.ok ? undefined : heartbeat.error,
      viewError: view.ok ? undefined : view.error,
    },
    wait: config.timings.heartbeatInterval,
  };
};

export const membershipMachine = (
  round: Action<MembershipRound>,
  config: MembershipConfig
): StateActionMachine<MembershipState, MembershipRound, MembershipEvent> => ({
  initialState: initialMembership,
  next: () => round,
  model: (state, result) =>
    membershipModel(
      config,
      state,
      result.ok
        ? result.value
        : {
            heartbeat: { ok: false, error: result.error.message },
            view: { ok: false, error: result.error.message },
          },
      result.completedAt
    ),
});

/** One round: heartbeat with the currently advertised keys, then read the view. Never throws. */
export const membershipRound =
  (
    client: ElasticsearchClient,
    kibanaUuid: string,
    kibanaVersion: string,
    advertised: () => readonly string[],
    wall: () => number
  ): Action<MembershipRound> =>
  async () => {
    let heartbeat: MembershipRound['heartbeat'];
    try {
      const response = await client.index({
        index: STATE_INDEX,
        id: nodeId(kibanaUuid),
        document: {
          type: 'node',
          keys: [...advertised()],
          last_seen: new Date(wall()).toISOString(),
          kibana_version: kibanaVersion,
        },
        require_alias: true,
      });
      heartbeat = { ok: true, seqNo: response._seq_no, primaryTerm: response._primary_term };
    } catch (error) {
      heartbeat = { ok: false, error: errorMessage(error) };
    }
    let view: MembershipRound['view'];
    try {
      view = { ok: true, wall: wall(), docs: await readView(client) };
    } catch (error) {
      view = { ok: false, error: errorMessage(error) };
    }
    return { heartbeat, view };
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
  if (count > hits.length) {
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
