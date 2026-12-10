/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action, Step } from '@kbn/core-base-server-internal';
import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import type { DurableTimings } from '../constants';
import type { StoredEvent } from '../event_store';
import type { CursorDoc } from '../state_store';
import type * as COMMIT from './steps/commit';
import type * as DELIVER from './steps/deliver';
import type * as DONE from './steps/done';
import type * as FINAL_COMMIT from './steps/final_commit';
import type * as READ from './steps/read';
import type * as SEARCH from './steps/search';
import type * as WAIT from './steps/wait';
import type { Result } from './io';
import type { SuccessorsOf } from './successors';

/**
 * The data of the node's consumption machine (§14): the control states (one per file in
 * `steps/`), the per-consumer record, and the events the machine emits.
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

/** A consumer's status across cycles; its transitions are `STATUS_SUCCESSORS` in `consumer.ts`. */
export type ConsumerStatus =
  /** May read and be given work. */
  | { readonly type: 'READY' }
  /** The saved position is above the checkpoint (a primary failover), since `since`. */
  | { readonly type: 'AHEAD'; readonly since: number }
  /** Retry the head after `until`. */
  | { readonly type: 'BACKOFF'; readonly until: number }
  /** A timed-out invocation has not settled since `since`; then BACKOFF until `until`. */
  | { readonly type: 'HUNG'; readonly since: number; readonly until: number }
  | { readonly type: 'STOPPED'; readonly reason: string };

export type StatusName = ConsumerStatus['type'];
export type StatusOf<T extends StatusName> = Extract<ConsumerStatus, { type: T }>;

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

/** One consumer's DELIVER work: events found by SEARCH, or a history loss to report. */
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
 * Control states.
 */

export type ConsumptionState =
  | WAIT.State
  | READ.State
  | SEARCH.State
  | DELIVER.State
  | COMMIT.State
  | FINAL_COMMIT.State
  | DONE.State;

export type StateName = ConsumptionState['controlState'];
export type NonTerminalState = Exclude<ConsumptionState, DONE.State>;
export type StateOf<TName extends StateName> = Extract<ConsumptionState, { controlState: TName }>;

/** What every control state of a running cycle carries. */
export interface Cycle {
  readonly consumers: Consumers;
  /** Consecutive failed cycles, for backpressure. */
  readonly errors: number;
}

/**
 * Builds the next state from what it carries over (`carry`) and what it adds (`extras`): every
 * field of the target that `carry` lacks is required, so no field is forgotten or left over.
 */
export const transitionTo = <TCarry extends object, TTo extends StateName>(
  carry: TCarry,
  controlState: TTo,
  extras: Omit<StateOf<TTo>, keyof TCarry | 'controlState'>
): StateOf<TTo> => ({ ...carry, controlState, ...extras } as unknown as StateOf<TTo>);

/** A transition out of `TName`, to a state in its row of `SUCCESSORS` (the driver's step). */
export type Transition<TName extends StateName> = Step<
  StateOf<SuccessorsOf<TName>>,
  readonly ConsumptionEvent[]
>;

/**
 * One control state's step (Lamport's ⟨s, α, t⟩): the action α to run in state s, and the pure
 * transition from its result (and the time it completed) to t.
 */
export interface StepOf<TName extends StateName, TOutcome> {
  readonly action: Action<Result<TOutcome>>;
  readonly transition: (result: Result<TOutcome>, now: number) => Transition<TName>;
}

/** The consumption machine acts in its actions (WAIT sleeps): a transition never waits. */
export const go = <S extends ConsumptionState>(
  state: S,
  events: readonly ConsumptionEvent[] = []
): Step<S, readonly ConsumptionEvent[]> => ({ state, event: events, wait: 0 });

/*
 * Typed events emitted by the transitions (Lamport's augmented state), for logging and tests.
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
