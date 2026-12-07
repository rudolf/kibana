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

/**
 * Timings (ms). None of them is needed for safety: whatever their values, no event is skipped
 * and no saved position moves back, because a position is justified by what was read and every
 * write is a maximum. Timings decide only how often an event is handled twice and how soon it
 * is handled.
 *
 * There are two knobs. Everything else is derived from them or fixed here, so the relations
 * between timings cannot be broken by choosing a value. By role:
 * - safety: none;
 * - liveness: `selfLivenessTimeout` and `peerLivenessTimeout`, derived from `heartbeatInterval`;
 * - handoff: `joinWait`, derived from both knobs and the fixed handoff budgets;
 * - handler contract: `handlerTimeout`;
 * - pure tuning: `Tuning`, fixed.
 */
export interface TimingKnobs {
  /** H: a node reads the view and heartbeats this often. Liveness and the join wait follow. */
  readonly heartbeatInterval: number;
  /**
   * The handler contract: handlers are cheap side effects, and one that takes longer is
   * abandoned (its key is HUNG until the invocation settles).
   */
  readonly handlerTimeout: number;
}

export const DEFAULT_KNOBS: TimingKnobs = { heartbeatInterval: 10_000, handlerTimeout: 5_000 };

/*
 * Handoff: fixed budgets. With the two knobs they make up the join wait.
 */

/** Refresh interval both indices are created with: a search sees a write within it. */
export const REFRESH_INTERVAL = 1_000;
/** A peer's view shows a heartbeat within one refresh of its write. */
export const REFRESH_BUDGET = REFRESH_INTERVAL;
/**
 * DELIVER starts no invocation later than this into the step, so a step lasts at most
 * `DRAIN_BUDGET + handlerTimeout`. Fixed, not a fraction of `handlerTimeout`: it trades
 * events per cycle against how long positions stay unsaved, which has nothing to do with how
 * long one handler may run, and a longer timeout should not lengthen the step twice.
 */
export const DRAIN_BUDGET = 1_500;
/** A cursor write is applied within this of its submission when Elasticsearch is healthy. */
export const COMMIT_MARGIN = 500;
/**
 * Covers what the budgets above leave out (request latency of the view read, the heartbeat
 * and the search, event-loop lag, a slow refresh or cursor write) before a handoff replays.
 */
export const HANDOFF_SLACK = 2_500;

/** What follows from the knobs. */
export interface DerivedTimings {
  /**
   * 2H: a node starts no handler unless a heartbeat was acknowledged this recently. One missed
   * heartbeat is tolerated; after two the node stops itself.
   */
  readonly selfLivenessTimeout: number;
  /**
   * A peer whose heartbeat `_seq_no` has not changed for this long is dead: `selfLivenessTimeout`
   * plus one interval, or plus the longest DELIVER and its cursor write if that is longer (3H
   * with the defaults). A cut-off node has then stopped starting handlers, and finished the ones
   * it had started, before a peer takes its keys.
   */
  readonly peerLivenessTimeout: number;
  /**
   * How long a node waits after joining before it runs cluster-scope keys (handoff variant a;
   * `Handoff.tla`: JoinWait): one view interval and the refresh for every peer to see it, then
   * the longest DELIVER and its cursor write for a peer to finish what it had started, plus
   * slack. A sum of the terms it must cover, so that none can outgrow it.
   */
  readonly joinWait: number;
}

/** Kibana's default `elasticsearch.requestTimeout`. */
const ES_REQUEST_TIMEOUT = 30_000;
/** A long-poll request is given this much longer than the poll itself to answer. */
export const LONG_POLL_MARGIN = 10_000;

/**
 * Pure tuning: fixed in production, with no relation to the knobs or to each other that a value
 * could break. Tests scale them down.
 */
export const TUNING = Object.freeze({
  /** A peer doc first seen with an older `last_seen` is a crash leftover (wall clock, coarse). */
  staleDocAge: 5 * 60_000,
  /** The checkpoint long-poll: below the request timeout it is sent with (`readCheckpoint`). */
  longPollTimeout: ES_REQUEST_TIMEOUT - LONG_POLL_MARGIN,
  /** Cycles are at least this far apart: a refresh, so that a cycle finds new events. */
  minCycleInterval: REFRESH_INTERVAL,
  /** A key unsettled for `handlerTimeout + hungGrace` is no longer advertised: it moves on. */
  hungGrace: 60_000,
  /** Node-scope and scanned-only positions are stored at most this often: bounds the writes. */
  lazyPersistInterval: 60_000,
  /** Backoff of a failing handler: slow enough not to hammer, capped to recover in minutes. */
  retryBase: 5_000,
  retryCap: 5 * 60_000,
  /** Backoff of a failing cycle or poll (Elasticsearch trouble). */
  backpressureBase: 1_000,
  backpressureCap: 60_000,
  /** A position above the checkpoint for longer (a primary failover is brief) stops the key. */
  failoverGrace: 60_000,
  /**
   * Node-scope cursors are touched this often, so cleanup can tell abandoned ones; never less
   * often than a quarter of the retention (`touchIntervalFor`).
   */
  touchInterval: 3600_000,
  /** A key failing or hung this long without progress is logged, again after each interval. */
  noProgressWarning: 30 * 60_000,
  /** Retention cleanup runs this often, for at most its budget. */
  cleanupInterval: 60_000,
  cleanupBudget: 20_000,
  /** At shutdown, running handlers get this long to finish before they are abandoned. */
  shutdownGrace: 3_000,
  /** At startup, incomplete storage is polled this long (a peer may be creating it). */
  storageGrace: 30_000,
});
export type Tuning = Readonly<Record<keyof typeof TUNING, number>>;

/** Everything the runtime reads. Built by `timingsFor` only. */
export type DurableTimings = TimingKnobs & DerivedTimings & Tuning;

/**
 * The timings for the two knobs. The derived ones cannot be set; `tuning` is for tests, which
 * shorten waits that have no bearing on the relations.
 */
export const timingsFor = (
  knobs: TimingKnobs = DEFAULT_KNOBS,
  tuning: Partial<Tuning> = {}
): DurableTimings => {
  const { heartbeatInterval, handlerTimeout } = knobs;
  const selfLivenessTimeout = 2 * heartbeatInterval;
  const lastWork = DRAIN_BUDGET + handlerTimeout + COMMIT_MARGIN;
  const peerLivenessTimeout = selfLivenessTimeout + Math.max(heartbeatInterval, lastWork);
  const tuned: Tuning = { ...TUNING, ...tuning };
  const { staleDocAge } = tuned;
  if (heartbeatInterval <= REFRESH_BUDGET) {
    // A view must show the heartbeats of the round before it.
    throw new Error(`heartbeatInterval must be above the refresh interval (${REFRESH_BUDGET}ms)`);
  }
  if (handlerTimeout <= 0) throw new Error('handlerTimeout must be positive');
  if (peerLivenessTimeout > staleDocAge) {
    // Otherwise the doc of a live peer could be taken for a crash leftover.
    throw new Error(
      `peerLivenessTimeout (${peerLivenessTimeout}ms) must be at most staleDocAge (${staleDocAge}ms)`
    );
  }
  return {
    ...tuned,
    heartbeatInterval,
    handlerTimeout,
    selfLivenessTimeout,
    peerLivenessTimeout,
    joinWait:
      heartbeatInterval +
      REFRESH_BUDGET +
      DRAIN_BUDGET +
      handlerTimeout +
      COMMIT_MARGIN +
      HANDOFF_SLACK,
  };
};

export const DEFAULT_TIMINGS: DurableTimings = timingsFor();

/**
 * How often node-scope cursors are touched: at least four times per retention, so cleanup, which
 * collects cursors untouched for longer than the retention, never takes a live one.
 */
export const touchIntervalFor = ({ touchInterval }: DurableTimings, retention: number): number =>
  Math.min(touchInterval, Math.floor(retention / 4));

/** A DELIVER step longer than this is logged with its slowest key. */
export const SLOW_DELIVER_WARNING = 2_000;
/**
 * Storing positions for longer than this is logged. Within `COMMIT_MARGIN + HANDOFF_SLACK`, so
 * the warning comes before a slow write can make a handoff replay.
 */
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
