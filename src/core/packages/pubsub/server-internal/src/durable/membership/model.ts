/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { next, type MembershipActions } from './next';
import { selfAlive } from './owns';
import {
  initialMembership,
  type MembershipConfig,
  type MembershipEvent,
  type MembershipResult,
  type MembershipState,
  type Peer,
  type ViewDoc,
} from './state';

/**
 * Membership (§4) as its own state-action machine (its cadence is the liveness assumption), with
 * the steps of `Handoff.tla`: VIEW reads the view, HEARTBEAT writes this node's doc, and the
 * driver then waits one interval. A view is applied before the heartbeat is sent, so the
 * consumption machine never acts on a view older than the one this node has read. Ownership is
 * a pure function of the state (`owns`). A node advertises no keys before its first complete view.
 */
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
  if (state.controlState === 'VIEW') {
    if (result.type === 'view_read') {
      const peers = nextPeers(state.peers, result.docs, result.wall, result.at, config);
      return {
        state: { ...state, controlState: 'HEARTBEAT', viewReadAt: result.at, peers },
        event: { type: 'viewRead' },
        wait: 0,
      };
    }
    if (result.type === 'view_failed') {
      return {
        state: { ...state, controlState: 'HEARTBEAT' },
        event: { type: 'viewFailed', error: result.error },
        wait: 0,
      };
    }
  }

  if (state.controlState === 'HEARTBEAT') {
    const wait = config.timings.heartbeatInterval;
    if (result.type === 'heartbeat_acked') {
      const { at, advertised } = result;
      // Regaining liveness is a re-join: wait again so peers' fresh heartbeats show up first.
      const joined = selfAlive(state, at, config.timings) ? state.joinAckAt : undefined;
      const joinAckAt = joined ?? (advertised ? at : undefined);
      return {
        state: { ...state, controlState: 'VIEW', lastAckAt: at, joinAckAt },
        event: { type: 'heartbeatAcked' },
        wait,
      };
    }
    if (result.type === 'heartbeat_failed') {
      return {
        state: { ...state, controlState: 'VIEW' },
        event: { type: 'heartbeatFailed', error: result.error },
        wait,
      };
    }
  }

  throw new Error(`unexpected ${result.type} result in ${state.controlState}`);
};

/** An action that throws counts as that step having failed. */
export const membershipMachine = (
  actions: MembershipActions,
  config: MembershipConfig
): StateActionMachine<MembershipState, MembershipResult, MembershipEvent> => ({
  initialState: initialMembership,
  next: next(actions),
  model: (state, result) => {
    const failed: MembershipResult =
      state.controlState === 'VIEW'
        ? { type: 'view_failed', error: result.ok ? '' : result.error.message }
        : { type: 'heartbeat_failed', error: result.ok ? '' : result.error.message };
    return membershipModel(config, state, result.ok ? result.value : failed);
  },
});
