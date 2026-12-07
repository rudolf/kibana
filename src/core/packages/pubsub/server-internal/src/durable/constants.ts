/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/** Aliases; every write uses `require_alias` so nothing is auto-created. */
export const EVENTS_INDEX = '.kibana-pubsub-events';
export const STATE_INDEX = '.kibana-pubsub-state';

/** Timings (ms). Only `retention` and `maxConcurrentHandlers` are configurable. */
/** Refresh interval of both indices: a search sees a write within it. */
export const REFRESH_INTERVAL = 1_000;

export interface DurableTimings {
  readonly heartbeatInterval: number;
  /** Search sees a heartbeat within this of its write (the state index refresh interval). */
  readonly refreshBudget: number;
  /** A cursor write is applied within this of its submission when Elasticsearch is healthy. */
  readonly commitMargin: number;
  /**
   * Extra join wait that absorbs delays outside the other budgets (view and heartbeat request
   * latency, event-loop lag, a slow refresh or cursor write) before a handoff can replay events.
   */
  readonly handoffSlack: number;
  /** A node starts no handler unless a heartbeat was acknowledged this recently. */
  readonly selfLivenessTimeout: number;
  /** A peer whose heartbeat `_seq_no` has not changed for this long is dead. */
  readonly peerLivenessTimeout: number;
  /** A peer doc first seen with an older `last_seen` is ignored (wall clock). */
  readonly staleDocAge: number;
  readonly longPollTimeout: number;
  readonly minCycleInterval: number;
  /** Handlers are cheap side effects; a slower one is abandoned (its key HUNG until it settles). */
  readonly handlerTimeout: number;
  /** Unsettled past `handlerTimeout + hungGrace`: the key is no longer advertised. */
  readonly hungGrace: number;
  /** DELIVER deadline: no handler invocation starts later than this into a DELIVER step. */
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
  /** At startup, how long incomplete storage is polled (a peer may be creating it) before it disables durable. */
  readonly storageGrace: number;
}

export const DEFAULT_TIMINGS: DurableTimings = {
  heartbeatInterval: 10_000,
  refreshBudget: 1_000,
  commitMargin: 500,
  handoffSlack: 2_500,
  selfLivenessTimeout: 20_000,
  peerLivenessTimeout: 30_000,
  staleDocAge: 5 * 60_000,
  longPollTimeout: 20_000,
  minCycleInterval: 1_000,
  handlerTimeout: 5_000,
  hungGrace: 60_000,
  drainBudget: 1_500,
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
  storageGrace: 30_000,
};

/**
 * How long a node waits after joining before it runs cluster-scope keys (handoff variant a):
 * one view interval and the refresh for every peer to see it, then a full DELIVER and its
 * cursor write for a peer to finish what it had started, plus slack for delays outside those
 * budgets. Derived, so that changing a timing cannot silently shorten the handoff.
 * `Handoff.tla`: JoinWait.
 */
export const joinWait = ({
  heartbeatInterval,
  refreshBudget,
  drainBudget,
  handlerTimeout,
  commitMargin,
  handoffSlack,
}: DurableTimings): number =>
  heartbeatInterval + refreshBudget + drainBudget + handlerTimeout + commitMargin + handoffSlack;

/** A DELIVER step longer than this is logged with its slowest key. */
export const SLOW_DELIVER_WARNING = 2_000;
/** Storing positions for longer than this is logged: it eats into the join wait's margin. */
export const SLOW_COMMIT_WARNING = 2_000;

export const PAGE_SIZE = 100;
export const CLEANUP_PAGE_SIZE = 500;
/** Reserved rendezvous key for the retention cleanup owner. */
export const CLEANUP_KEY = '__cleanup';

/** Monotonic clock (ms), wall clock (ms) for stored timestamps, and random samples for jitter. */
export interface Clock {
  monotonic(): number;
  wall(): number;
  random(): number;
}

export const systemClock: Clock = {
  monotonic: () => performance.now(),
  wall: () => Date.now(),
  random: () => Math.random(),
};

/** Durable key: one cursor per `(consumer, topic)`. Neither part can contain `:`. */
export const durableKey = (consumer: string, topic: string): string => `${consumer}:${topic}`;

/**
 * Full-jitter exponential backoff. `sample` in [0, 1) is drawn at the action boundary, so models
 * stay pure while delays vary across nodes, keys and incidents. `attempt` starts at 1.
 */
export const backoffDelay = (sample: number, attempt: number, base: number, cap: number): number =>
  Math.floor(sample * Math.min(cap, base * 2 ** Math.min(attempt - 1, 30)));

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
