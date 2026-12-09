/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { DurableTimings } from '../constants';

/**
 * State types of the membership machine (§4, `Handoff.tla`): VIEW reads the view, HEARTBEAT
 * writes this node's doc, then the driver waits one interval before the next VIEW.
 */
export interface Peer {
  readonly seqNo: number;
  /** Time of the view read that first saw this `_seq_no`; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

interface BaseMembershipState {
  /** When the last heartbeat was acknowledged. */
  readonly lastAckAt?: number;
  /** First acknowledged heartbeat advertising keys since (re)gaining liveness: the join time. */
  readonly joinAckAt?: number;
  /** Last successful, complete view read; peers age only up to it. */
  readonly viewReadAt?: number;
  readonly peers: ReadonlyMap<string, Peer>;
}

export interface ViewState extends BaseMembershipState {
  readonly controlState: 'VIEW';
}

export interface HeartbeatState extends BaseMembershipState {
  readonly controlState: 'HEARTBEAT';
}

export type MembershipState = ViewState | HeartbeatState;
export type MembershipControlState = MembershipState['controlState'];

export const initialMembership: MembershipState = { controlState: 'VIEW', peers: new Map() };

export interface ViewDoc {
  readonly id: string;
  readonly seqNo: number;
  readonly keys: readonly string[];
  readonly lastSeen: string;
}

export type ViewOutcome =
  | {
      readonly type: 'view_read';
      readonly at: number;
      readonly wall: number;
      readonly docs: readonly ViewDoc[];
    }
  | { readonly type: 'view_failed'; readonly error: string };

export type HeartbeatOutcome =
  | {
      readonly type: 'heartbeat_acked';
      /** Monotonic time of the acknowledgement. */
      readonly at: number;
      /** The heartbeat carried keys (a view had been read). */
      readonly advertised: boolean;
    }
  | { readonly type: 'heartbeat_failed'; readonly error: string };

/** Named outcomes of membership actions, timestamped at their own boundary. */
export type MembershipResult = ViewOutcome | HeartbeatOutcome;

export type MembershipEvent =
  | { readonly type: 'viewRead' }
  | { readonly type: 'viewFailed'; readonly error: string }
  | { readonly type: 'heartbeatAcked' }
  | { readonly type: 'heartbeatFailed'; readonly error: string };

export interface MembershipConfig {
  readonly kibanaUuid: string;
  readonly timings: DurableTimings;
}
