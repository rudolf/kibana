/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import type { DurableTimings } from './constants';
import type { StoredEvent } from './event_store';
import type { CursorDoc } from './state_store';

/**
 * Data of the node's consumption machine (§14): one plain record per key, each phase's payload,
 * and the actions' results. Pure rules live in `loop_rules.ts`, the model in `loop_machine.ts`.
 */
export type KeyStatus =
  | { readonly type: 'READY' }
  /** The cursor is above the checkpoint (a primary failover), since `since`. */
  | { readonly type: 'AHEAD'; readonly since: number }
  /** Retry the head after `until`. */
  | { readonly type: 'BACKOFF'; readonly until: number }
  /** A timed-out invocation has not settled since `since`; then BACKOFF until `until`. */
  | { readonly type: 'HUNG'; readonly since: number; readonly until: number }
  | { readonly type: 'STOPPED'; readonly reason: string };

export interface KeyRecord {
  /** Handled or scanned through, in memory, in log `uuid`; dropped while the node does not run the key. */
  readonly scan?: { readonly uuid: string; readonly position: number };
  /** Cursor value last read or stored, and when this node last stored it. */
  readonly persisted: number;
  readonly persistedAt: number;
  /** Events were handled past `persisted`: cluster scope stores them at the next COMMIT. */
  readonly unsaved: boolean;
  /** Consecutive failures at the head. */
  readonly attempts: number;
  readonly lastProgressAt: number;
  readonly warnedAt?: number;
  readonly status: KeyStatus;
}
export type Keys = ReadonlyMap<string, KeyRecord>;

/** What never changes about a key. */
export interface KeyInfo {
  readonly id: string;
  readonly topic: string;
  /** Cluster scope: runs only while owned, stored right after delivery. Node scope: always, lazily. */
  readonly cluster: boolean;
}

export interface LoopConfig {
  readonly keys: ReadonlyMap<string, KeyInfo>;
  readonly timings: DurableTimings;
}

export type Work =
  | {
      readonly kind: 'events';
      readonly id: string;
      readonly uuid: string;
      readonly events: readonly [StoredEvent, ...StoredEvent[]];
      /** Attempt of the head event (1 on its first try). */
      readonly attempt: number;
      /** Position reached once every event is handled (the checkpoint, for a short page). */
      readonly scannedTo: number;
    }
  | {
      readonly kind: 'lost';
      readonly id: string;
      readonly uuid: string;
      readonly lost: PubSubHistoryLost;
    };

/** Keys sharing a start position share one sub-search, whatever their topics. */
export interface Group {
  readonly from: number;
  readonly keys: ReadonlyArray<{ readonly id: string; readonly topic: string }>;
}

export interface Reads {
  readonly checkpoint: number;
  readonly uuid: string;
  readonly cursors: ReadonlyMap<string, CursorDoc>;
  readonly fence: number;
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

/** One key's DELIVER outcome; a key that started nothing (deadline, ownership) has only `id`. */
export interface Outcome {
  readonly id: string;
  /** Last event handled. */
  readonly delivered?: number;
  /** Every event of the work was handled. */
  readonly completed?: boolean;
  /** History loss handled: the cursor was moved to this fence. */
  readonly recoveredTo?: number;
  readonly failure?: Failure;
}

interface Base {
  readonly keys: Keys;
  /** Consecutive failed cycles, for backpressure. */
  readonly errors: number;
}
export type LoopState =
  /** Sleep `pause`, then wait up to `idle` for a wake (none when more work is known). */
  | (Base & { readonly phase: 'WAIT'; readonly pause: number; readonly idle: number })
  | (Base & { readonly phase: 'READ' })
  | (Base & {
      readonly phase: 'SEARCH';
      readonly reads: Reads;
      readonly groups: readonly Group[];
      /** Work already known from READ (history loss). */
      readonly work: readonly Work[];
    })
  | (Base & {
      readonly phase: 'DELIVER';
      readonly work: readonly Work[];
      readonly more: boolean;
      /** A sub-search failed: back off after this cycle. */
      readonly failure?: string;
    })
  | (Base & {
      readonly phase: 'COMMIT';
      /** More work is known: skip waiting for a wake. */
      readonly more: boolean;
      /** The cycle failed with this error: back off after committing. */
      readonly failure?: string;
      /** Shutdown: store every advance, then DONE. */
      readonly final: boolean;
    })
  | (Base & { readonly phase: 'DONE' });

/** Facts every action result carries. */
interface Facts {
  /** The node is shutting down. */
  readonly stopping: boolean;
  /** A random sample in [0, 1) for backoff jitter, drawn at the action boundary. */
  readonly sample: number;
}
/** What an action found; the guard adds the facts. */
export type LoopOutput =
  | { readonly type: 'woken' }
  | {
      readonly type: 'read';
      /** Cluster-scope keys this node owns now. */
      readonly owned: ReadonlySet<string>;
      /** HUNG keys whose invocation has settled. */
      readonly settled: ReadonlySet<string>;
      /** Monotonic time readability was decided at. */
      readonly at: number;
      /** Absent when no key could read. */
      readonly reads?: Reads;
    }
  | {
      readonly type: 'searched';
      readonly items: readonly SearchItem[];
      /** Bracket: log identity and fence after the search. */
      readonly afterUuid: string;
      readonly fence: number;
    }
  | {
      readonly type: 'delivered';
      readonly outcomes: readonly Outcome[];
      readonly duration: number;
      readonly slowest?: string;
    }
  | {
      readonly type: 'committed';
      readonly stored: ReadonlyArray<{ readonly id: string; readonly seqNo: number }>;
      /** Ownership the commit used; advances of other cluster-scope keys are dropped. */
      readonly owned: ReadonlySet<string>;
    }
  | { readonly type: 'failed'; readonly error: string };
export type LoopResult = Facts & LoopOutput;

export interface KeyFailure extends Failure {
  readonly id: string;
  readonly attempt: number;
  readonly delay: number;
}

/** What a step reports, for logging. */
export interface LoopEvent {
  readonly failure?: { readonly error: string; readonly delay: number };
  readonly stopped?: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
  readonly failed?: readonly KeyFailure[];
  /** Keys failing or hung without progress for the warning interval. */
  readonly stuck?: readonly string[];
  readonly delivered?: { readonly duration: number; readonly slowest?: string };
}
