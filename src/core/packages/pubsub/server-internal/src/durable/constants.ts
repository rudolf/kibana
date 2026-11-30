/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';

/** Aliases; every write uses `require_alias` so nothing is auto-created. */
export const EVENTS_INDEX = '.kibana-pubsub-events';
export const STATE_INDEX = '.kibana-pubsub-state';

/** Timings (ms). Only `retention` and `maxConcurrentHandlers` are configurable. */
export interface DurableTimings {
  readonly heartbeatInterval: number;
  /** A node starts no handler unless a heartbeat was acknowledged this recently. */
  readonly selfLivenessTimeout: number;
  /** A peer whose heartbeat `_seq_no` has not changed for this long is dead. */
  readonly peerLivenessTimeout: number;
  /** A peer doc first seen with an older `last_seen` is ignored (wall clock). */
  readonly staleDocAge: number;
  readonly longPollTimeout: number;
  readonly minCycleInterval: number;
  readonly handlerTimeout: number;
  /** Unsettled past `handlerTimeout + hungGrace`: the key is no longer advertised. */
  readonly hungGrace: number;
  readonly drainBudget: number;
  readonly lazyPersistInterval: number;
  readonly retryBase: number;
  readonly retryCap: number;
  readonly backpressureBase: number;
  readonly backpressureCap: number;
  /** `C > G` longer than this (a primary failover can cause it briefly) stops the consumer. */
  readonly failoverGrace: number;
  /** Node-scope cursors are touched at least this often, so cleanup can tell abandoned ones. */
  readonly touchInterval: number;
  readonly noProgressWarning: number;
  readonly cleanupInterval: number;
  readonly cleanupBudget: number;
  readonly shutdownGrace: number;
}

export const DEFAULT_TIMINGS: DurableTimings = {
  heartbeatInterval: 10_000,
  selfLivenessTimeout: 20_000,
  peerLivenessTimeout: 30_000,
  staleDocAge: 5 * 60_000,
  longPollTimeout: 20_000,
  minCycleInterval: 1_000,
  handlerTimeout: 30_000,
  hungGrace: 60_000,
  drainBudget: 10_000,
  lazyPersistInterval: 60_000,
  retryBase: 5_000,
  retryCap: 5 * 60_000,
  backpressureBase: 1_000,
  backpressureCap: 60_000,
  failoverGrace: 60_000,
  touchInterval: 3600_000,
  noProgressWarning: 30 * 60_000,
  cleanupInterval: 60_000,
  cleanupBudget: 20_000,
  shutdownGrace: 3_000,
};

export const PAGE_SIZE = 100;
export const CLEANUP_PAGE_SIZE = 500;
/** Reserved rendezvous key for the retention cleanup owner. */
export const CLEANUP_KEY = '__cleanup';

/** Monotonic clock (ms) for intervals and wall clock (ms) for stored timestamps. */
export interface Clock {
  monotonic(): number;
  wall(): number;
}

export const systemClock: Clock = {
  monotonic: () => performance.now(),
  wall: () => Date.now(),
};

/** Durable key: one cursor per `(consumer, topic)`. Neither part can contain `:`. */
export const durableKey = (consumer: string, topic: string): string => `${consumer}:${topic}`;

/**
 * Full-jitter exponential backoff, pure: the jitter is a hash of `seed` (node or key) and
 * `attempt`, so models stay deterministic while different nodes and keys spread out.
 * `attempt` starts at 1.
 */
export const backoffDelay = (seed: string, attempt: number, base: number, cap: number): number => {
  const fraction =
    createHash('sha256').update(`${seed}\n${attempt}`).digest().readUInt32BE(0) / 2 ** 32;
  return Math.floor(fraction * Math.min(cap, base * 2 ** Math.min(attempt - 1, 30)));
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
