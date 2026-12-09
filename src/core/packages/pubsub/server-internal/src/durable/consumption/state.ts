/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import type { DurableTimings } from '../constants';
import type { StoredEvent } from '../event_store';
import type { CursorDoc } from '../state_store';

/**
 * State types of the node's consumption machine (§14): one flat type per control state carrying
 * only the data whose invariant holds there, plus the per-consumer record and named action
 * outcomes.
 *
 * Vocabulary, shared with `DurableLog.tla` and `Handoff.tla`: `indexUuid` is the events index
 * UUID; the `checkpoint` bounds every read; the `retentionFence` is the position at or below
 * which events may be deleted; the saved position is the cursor document; the scan position is
 * how far this node has handled or scanned, in memory; a commit candidate is a scan position to
 * write; being `admitted` is a local predicate that gates new work, not a lock.
 *
 * Node scope has no saved position. Its scan position starts at the checkpoint the node started
 * with and is all there is: it is validated like a cursor, never written, and gone with the
 * process.
 */
export type ConsumerStatus =
  | { readonly type: 'READY' }
  /** The saved position is above the checkpoint (a primary failover), since `since`. */
  | { readonly type: 'AHEAD'; readonly since: number }
  /** History loss detected by SEARCH, to be reported in DELIVER. */
  | { readonly type: 'LOSING'; readonly indexUuid: string; readonly lost: PubSubHistoryLost }
  /** Events found by SEARCH, to be delivered in DELIVER. */
  | {
      readonly type: 'DELIVERING';
      readonly indexUuid: string;
      readonly events: readonly [StoredEvent, ...StoredEvent[]];
      /** Attempt of the head event (1 on its first try). */
      readonly attempt: number;
      /** Position reached once every event is handled (the checkpoint, for a short page). */
      readonly scannedTo: number;
    }
  /** Retry the head after `until`. */
  | { readonly type: 'BACKOFF'; readonly until: number }
  /** A timed-out invocation has not settled since `since`; then BACKOFF until `until`. */
  | { readonly type: 'HUNG'; readonly since: number; readonly until: number }
  | { readonly type: 'STOPPED'; readonly reason: string };

export interface ConsumerRecord {
  /** Handled or scanned through, in memory, in this events index. */
  readonly scan?: { readonly indexUuid: string; readonly position: number };
  /**
   * Cluster scope: the saved position as this node last read or wrote it, and when it last
   * wrote it.
   */
  readonly knownSavedPosition: number;
  readonly knownSavedAt: number;
  /**
   * Cluster scope: the scan position holds progress that is not saved yet, because events were
   * `handled` or a history loss was `reportedLost`. It is stored at the next COMMIT. A scan
   * that only moved over other topics is not dirty and is stored lazily.
   */
  readonly dirty?: 'handled' | 'reportedLost';
  /** Cluster scope: this node was admitted for the key at its last READ. */
  readonly admittedAtRead: boolean;
  /** Consecutive failures at the head. */
  readonly attempts: number;
  readonly lastProgressAt: number;
  readonly warnedAt?: number;
  readonly status: ConsumerStatus;
}

export type Consumers = ReadonlyMap<string, ConsumerRecord>;

/** What never changes about a consumer key. */
export interface ConsumerInfo {
  readonly id: string;
  readonly topic: string;
  /**
   * Cluster scope: new work only while admitted; positions are saved. Node scope: always
   * admitted; the position is in memory only.
   */
  readonly cluster: boolean;
}

export interface ConsumptionConfig {
  readonly keys: ReadonlyMap<string, ConsumerInfo>;
  readonly timings: DurableTimings;
}

export type Work =
  | {
      readonly kind: 'events';
      readonly id: string;
      readonly indexUuid: string;
      readonly events: readonly [StoredEvent, ...StoredEvent[]];
      /** Attempt of the head event (1 on its first try). */
      readonly attempt: number;
      /** Position reached once every event is handled (the checkpoint, for a short page). */
      readonly scannedTo: number;
    }
  | {
      readonly kind: 'lost';
      readonly id: string;
      readonly indexUuid: string;
      readonly lost: PubSubHistoryLost;
    };

/** Consumers sharing a start position share one sub-search, whatever their topics. */
export interface Group {
  readonly from: number;
  readonly keys: ReadonlyArray<{ readonly id: string; readonly topic: string }>;
}

/** READ's samples: the checkpoint first, then the events index UUID, then cursors. */
export interface Reads {
  readonly checkpoint: number;
  readonly indexUuid: string;
  readonly cursors: ReadonlyMap<string, CursorDoc>;
}

export type SearchItem =
  | { readonly ok: true; readonly events: readonly StoredEvent[] }
  | { readonly ok: false; readonly error: string };

export interface Failure {
  readonly what: string;
  readonly error: string;
  /** The invocation is still running: the key is HUNG until it settles. */
  readonly timedOut: boolean;
}

/** One consumer's DELIVER outcome: what was invoked, and what that earned. */
export type Outcome =
  /** Nothing was invoked: the deadline passed, the node is stopping or is not admitted. */
  | { readonly type: 'none'; readonly id: string }
  /**
   * Events were handled through `position` (the page end if `drained`); `failure` is the next
   * event's, which is retried at the head.
   */
  | {
      readonly type: 'handled';
      readonly id: string;
      readonly position: number;
      readonly drained: boolean;
      readonly failure?: Failure;
    }
  /** The history loss was reported (hook, then log): `recoveryTarget` is the fence to save. */
  | { readonly type: 'reportedLost'; readonly id: string; readonly recoveryTarget: number }
  /** The head event or the history-loss hook failed: nothing earned. */
  | { readonly type: 'failed'; readonly id: string; readonly failure: Failure };

/** A cluster-scope scan position to write to its cursor. */
export interface CommitCandidate {
  readonly id: string;
  readonly indexUuid: string;
  readonly position: number;
}

/**
 * One cursor write, acknowledged: `updated` raised the saved position; `noop` found it at or
 * above the candidate already (or in another events index); `failed` wrote nothing.
 */
export interface CursorWrite {
  readonly id: string;
  readonly position: number;
  readonly outcome: 'updated' | 'noop' | 'failed';
  readonly error?: string;
}

/*
 * Control states: one interface per control state carrying only the data valid there.
 */

interface CycleState {
  readonly consumers: Consumers;
  /** Consecutive failed cycles, for backpressure. */
  readonly errors: number;
}

/** Sleep `pause`, then wait up to `idle` for a wake (none when more work is known). */
export interface WaitState extends CycleState {
  readonly controlState: 'WAIT';
  readonly pause: number;
  readonly idle: number;
}

export interface ReadState extends CycleState {
  readonly controlState: 'READ';
}

export interface SearchState extends CycleState {
  readonly controlState: 'SEARCH';
  readonly reads: Reads;
  readonly groups: readonly Group[];
}

export interface DeliverState extends CycleState {
  readonly controlState: 'DELIVER';
  readonly work: readonly Work[];
  /** More work is known (a full page): skip waiting for a wake after COMMIT. */
  readonly more: boolean;
}

export interface CommitState extends CycleState {
  readonly controlState: 'COMMIT';
  /** More work is known: skip waiting for a wake. */
  readonly more: boolean;
}

/** Shutdown: store every candidate, report anything left unsaved, then DONE. */
export interface FinalCommitState {
  readonly controlState: 'FINAL_COMMIT';
  readonly consumers: Consumers;
}

export interface DoneState {
  readonly controlState: 'DONE';
  readonly consumers: Consumers;
}

export type ConsumptionState =
  | WaitState
  | ReadState
  | SearchState
  | DeliverState
  | CommitState
  | FinalCommitState
  | DoneState;

export type ConsumptionControlState = ConsumptionState['controlState'];
export type ConsumptionActionState = Exclude<ConsumptionControlState, 'DONE'>;

/*
 * Named outcomes per action, plus the boundary facts attached by the action wrapper.
 */

export interface ActionFacts {
  /** The node is shutting down. */
  readonly stopping: boolean;
  /** A random sample in [0, 1) for backoff jitter, drawn at the action boundary. */
  readonly sample: number;
}

export type WaitOutcome =
  | { readonly type: 'woken' }
  | { readonly type: 'retryable'; readonly error: string };

export type ReadOutcome =
  | {
      readonly type: 'read';
      /** Cluster-scope keys this node is admitted for now. */
      readonly admitted: ReadonlySet<string>;
      /** HUNG keys whose invocation has settled. */
      readonly settled: ReadonlySet<string>;
      /** Monotonic time admission was decided at. */
      readonly at: number;
      /** Absent when no key could read. */
      readonly reads?: Reads;
    }
  | { readonly type: 'storage_lost'; readonly reason: string }
  | { readonly type: 'retryable'; readonly error: string };

export type SearchOutcome =
  | {
      readonly type: 'searched';
      readonly items: readonly SearchItem[];
      readonly retentionFence: number;
    }
  | { readonly type: 'index_replaced' }
  | { readonly type: 'retryable'; readonly error: string };

export type DeliverOutcome =
  | {
      readonly type: 'delivered';
      readonly outcomes: readonly Outcome[];
      readonly duration: number;
      readonly slowest?: string;
    }
  | { readonly type: 'retryable'; readonly error: string };

export type CommitOutcome =
  | {
      readonly type: 'committed';
      readonly writes: readonly CursorWrite[];
      readonly duration: number;
    }
  | { readonly type: 'retryable'; readonly error: string };

export type ConsumptionOutcome =
  | WaitOutcome
  | ReadOutcome
  | SearchOutcome
  | DeliverOutcome
  | CommitOutcome;

export type ConsumptionResult = ActionFacts & ConsumptionOutcome;

/*
 * Typed events emitted by the model (Lamport's augmented state), for logging and tests.
 */

export interface ConsumerFailure extends Failure {
  readonly id: string;
  readonly attempt: number;
  readonly delay: number;
}

/** A sign that another node ran the key too: counted and logged, never acted on. */
export interface ReplaySignal {
  readonly id: string;
  /**
   * `noop`: the position of what this node handled or reported lost was saved already.
   * `ahead`: READ found the saved position above this node's scan for a key it kept.
   */
  readonly signal: 'noop' | 'ahead';
  readonly position: number;
}

export type ConsumptionEvent =
  | { readonly type: 'cycleFailed'; readonly error: string; readonly delay: number }
  | { readonly type: 'consumerStopped'; readonly id: string; readonly reason: string }
  | { readonly type: 'consumerFailed'; readonly failure: ConsumerFailure }
  | { readonly type: 'consumerStuck'; readonly id: string }
  | { readonly type: 'delivered'; readonly duration: number; readonly slowest?: string }
  | { readonly type: 'committed'; readonly duration: number }
  | { readonly type: 'replayDetected'; readonly replay: ReplaySignal }
  | { readonly type: 'unsavedAtShutdown'; readonly candidate: CommitCandidate };
