/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';
import type { DurableTimings } from '../constants';
import type { MembershipConfig, MembershipState } from './state';

/** Pinned wire format: every version must rank `(key, node)` pairs identically. */
export const rendezvousScore = (key: string, kibanaUuid: string): string =>
  createHash('sha256').update(`${key}\n${kibanaUuid}`).digest('hex');

export const selfAlive = (state: MembershipState, now: number, timings: DurableTimings): boolean =>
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
