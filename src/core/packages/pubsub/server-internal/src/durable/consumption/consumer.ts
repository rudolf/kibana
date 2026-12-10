/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { backoffDelay, PAGE_SIZE, type DurableTimings } from '../constants';
import type { StoredEvent } from '../event_store';
import type { CursorDoc } from '../state_store';
import type {
  CommitCandidate,
  ConsumerInfo,
  ConsumerRecord,
  Consumers,
  ConsumptionConfig,
  ConsumptionEvent,
  CursorWrite,
  Failure,
  Outcome,
  Reads,
  StatusName,
  StatusOf,
  Work,
} from './state';

/**
 * One consumer's lifecycle: its statuses (`STATUS_SUCCESSORS`) and what each phase of a cycle
 * does to it (`afterRead`, `afterSearch`, `afterDeliver`, `afterCommit`). Every status change
 * goes through these four functions, applied to every consumer by `foldConsumers`.
 *
 * ```
 * after READ    storage lost                                  → STOPPED
 *               HUNG and its invocation settled               → BACKOFF (then as BACKOFF)
 *               not admitted / BACKOFF not passed / HUNG      → unchanged
 *               saved position missing / of another index     → STOPPED
 *               saved > checkpoint                            → AHEAD; past failoverGrace → STOPPED
 *               otherwise                                     → READY, search from max(saved, scan)
 * after SEARCH  fence > start                                 → work: report start+1..fence lost
 *               events on the page                            → work: the events
 *               no events                                     → scanned through the page end
 * after DELIVER handled / reported lost                       → READY, earned (dirty)
 *               failed                                        → BACKOFF; timed out → HUNG
 *               nothing invoked                               → unchanged
 * after COMMIT  updated | noop                                → saved (noop of earned → replay signal)
 *               failed                                        → unchanged: the candidate stays
 * ```
 */

/** Every status a consumer may move to from each status, in one call of an `after*` function. */
export const STATUS_SUCCESSORS = {
  READY: ['READY', 'AHEAD', 'BACKOFF', 'HUNG', 'STOPPED'],
  AHEAD: ['AHEAD', 'READY', 'STOPPED'],
  BACKOFF: ['BACKOFF', 'READY', 'AHEAD', 'STOPPED'],
  // A settled HUNG becomes BACKOFF at READ, and is then validated as a BACKOFF.
  HUNG: ['HUNG', 'BACKOFF', 'STOPPED'],
  STOPPED: ['STOPPED'],
} as const satisfies Record<StatusName, readonly StatusName[]>;

export type StatusSuccessorsOf<T extends StatusName> = (typeof STATUS_SUCCESSORS)[T][number];

type RecordIn<T extends StatusName> = ConsumerRecord & { readonly status: StatusOf<T> };

const isIn = <T extends StatusName>(
  record: ConsumerRecord,
  ...types: readonly T[]
): record is RecordIn<T> => (types as readonly StatusName[]).includes(record.status.type);

/** Moves a consumer to `status`, which must be in its status's row of `STATUS_SUCCESSORS`. */
const to = <T extends StatusName>(
  record: RecordIn<T>,
  status: StatusOf<StatusSuccessorsOf<T>>,
  changes: Partial<Omit<ConsumerRecord, 'status'>> = {}
): ConsumerRecord => ({ ...record, ...changes, status });

/** What one phase did to one consumer. */
export interface ConsumerStep {
  readonly record: ConsumerRecord;
  readonly events?: readonly ConsumptionEvent[];
  /** After READ: the consumer is behind the checkpoint, and SEARCH reads from here. */
  readonly searchFrom?: number;
  /** After SEARCH: what DELIVER does for this consumer. */
  readonly work?: Work;
}

/** A consumer's record at startup; node scope is given the `scan` position it starts at. */
export const initialRecord = (now: number, scan?: ConsumerRecord['scan']): ConsumerRecord => ({
  scan,
  knownSavedPosition: -1,
  knownSavedAt: now,
  admittedAtRead: false,
  attempts: 0,
  lastProgressAt: now,
  status: { type: 'READY' },
});

/**
 * Whether a consumer may read at `at` (`Handoff.tla`: Admitted, at READ): admitted (node scope
 * always, cluster scope by membership), not stopped, past any backoff, and not hung unless its
 * invocation has settled.
 */
const mayRead = (
  info: ConsumerInfo,
  { status }: ConsumerRecord,
  admitted: boolean,
  settled: boolean,
  at: number
): boolean => {
  if (info.cluster && !admitted) return false;
  switch (status.type) {
    case 'READY':
    case 'AHEAD':
      return true;
    case 'BACKOFF':
      return status.until <= at;
    case 'HUNG':
      return settled && status.until <= at;
    case 'STOPPED':
      return false;
  }
};

/** The consumer ids READ fetches cursors for: the rule `afterRead` applies. */
export const readableIds = (
  consumers: Consumers,
  config: ConsumptionConfig,
  admitted: ReadonlySet<string>,
  settled: ReadonlySet<string>,
  at: number
): string[] =>
  [...consumers].flatMap(([id, record]) => {
    const info = config.keys.get(id);
    return info && mayRead(info, record, admitted.has(id), settled.has(id), at) ? [id] : [];
  });

/** Failing or hung without progress for the warning interval (again after each interval). */
const isStuck = (record: ConsumerRecord, now: number, timings: DurableTimings): boolean => {
  const stuck = record.attempts > 0 || record.status.type === 'HUNG';
  const since = Math.max(record.lastProgressAt, record.warnedAt ?? -Infinity);
  return stuck && now - since > timings.noProgressWarning;
};

/**
 * The position READ validates. Cluster scope: the cursor document. Node scope has none: its
 * scan position, in memory, stands in for it (and is lost with the process).
 */
const savedCursor = (
  { id, cluster }: ConsumerInfo,
  { scan }: ConsumerRecord,
  cursors: Reads['cursors']
): CursorDoc | undefined => {
  if (cluster) return cursors.get(id);
  return scan && { type: 'cursor', index_uuid: scan.indexUuid, seq_no: scan.position };
};

/** A stopped consumer's scan is no longer justified: it is never written. */
const stop = (
  record: RecordIn<Exclude<StatusName, 'STOPPED'>>,
  id: string,
  reason: string,
  events: readonly ConsumptionEvent[]
): ConsumerStep => ({
  record: to(record, { type: 'STOPPED', reason }, { scan: undefined, dirty: undefined }),
  events: [...events, { type: 'consumerStopped', id, reason }],
});

export interface ReadInput {
  readonly admitted: boolean;
  readonly settled: boolean;
  /** When admission was decided. */
  readonly at: number;
  readonly now: number;
  /** What READ sampled; absent when no consumer could read. */
  readonly reads?: Reads;
  /** The pubsub storage is gone (§13): every consumer stops. */
  readonly storageLost?: string;
}

/** READFold (`DurableLog.tla`) for one consumer: validate its position against the samples. */
export const afterRead = (
  before: ConsumerRecord,
  info: ConsumerInfo,
  { admitted, settled, at, now, reads, storageLost }: ReadInput,
  timings: DurableTimings
): ConsumerStep => {
  const events: ConsumptionEvent[] = [];
  // Bookkeeping, whatever the status: admission at this READ, and the stuck warning.
  const kept = info.cluster && before.admittedAtRead && admitted;
  let record: ConsumerRecord = { ...before, admittedAtRead: info.cluster && admitted };
  if (isStuck(record, now, timings)) {
    events.push({ type: 'consumerStuck', id: info.id });
    record = { ...record, warnedAt: now };
  }

  // STOPPED is final.
  if (!isIn(record, 'READY', 'AHEAD', 'BACKOFF', 'HUNG')) return { record, events };
  if (storageLost !== undefined) return stop(record, info.id, storageLost, events);
  if (isIn(record, 'HUNG') && settled) {
    record = to(record, { type: 'BACKOFF', until: record.status.until });
  }
  if (
    !reads ||
    !isIn(record, 'READY', 'AHEAD', 'BACKOFF') ||
    !mayRead(info, record, admitted, settled, at)
  ) {
    return { record, events };
  }

  const cursor = savedCursor(info, record, reads.cursors);
  if (!cursor) {
    return stop(record, info.id, 'its position is missing from the state index', events);
  }
  if (cursor.index_uuid !== reads.indexUuid) {
    const reason = `its position belongs to events index ${cursor.index_uuid}, not the current ${reads.indexUuid}`;
    return stop(record, info.id, reason, events);
  }

  const { scan } = record;
  // Another node saved past what this node handled or scanned, for a key it kept.
  if (kept && scan?.indexUuid === reads.indexUuid && cursor.seq_no > scan.position) {
    const replay = { id: info.id, signal: 'ahead', position: cursor.seq_no } as const;
    events.push({ type: 'replayDetected', replay });
  }
  const read = info.cluster
    ? { ...record, knownSavedPosition: Math.max(record.knownSavedPosition, cursor.seq_no) }
    : record;

  // Trust the scan position only within this events index and at or below the checkpoint.
  const scanned = scan?.indexUuid === reads.indexUuid && scan.position <= reads.checkpoint;
  const position = Math.max(cursor.seq_no, scanned ? scan.position : -1);

  if (position > reads.checkpoint) {
    // A primary failover can briefly report a lower checkpoint; longer means lost writes.
    const since = read.status.type === 'AHEAD' ? read.status.since : now;
    if (now - since >= timings.failoverGrace) {
      const reason = `its position ${position} is above the checkpoint ${reads.checkpoint}`;
      return stop(read, info.id, reason, events);
    }
    return { record: to(read, { type: 'AHEAD', since }), events };
  }

  // Validation alone clears AHEAD and an expired BACKOFF, whatever SEARCH does next.
  const ready = to(read, { type: 'READY' }, { scan: { indexUuid: reads.indexUuid, position } });
  const behind = position < reads.checkpoint;
  return { record: ready, events, searchFrom: behind ? position : undefined };
};

export interface SearchInput {
  readonly indexUuid: string;
  readonly checkpoint: number;
  /** Where this consumer's group searched from. */
  readonly from: number;
  readonly page: readonly StoredEvent[];
  /** The retention fence read after the search. */
  readonly fence: number;
}

/** SEARCHFold for one consumer: its page becomes work, or moves its scan to the page end. */
export const afterSearch = (
  record: ConsumerRecord,
  { id, topic }: ConsumerInfo,
  { indexUuid, checkpoint, from, page, fence }: SearchInput
): ConsumerStep => {
  if (fence > from) {
    // Cleanup raised the fence past where this consumer stands: the events are gone.
    const lost = { reason: 'retention', fromSeqNo: from + 1, toSeqNo: fence } as const;
    return { record, work: { kind: 'lost', id, indexUuid, lost } };
  }
  // The page covers `(from, scannedTo]` for every topic in the group.
  const scannedTo = page.length < PAGE_SIZE ? checkpoint : page[page.length - 1].seqNo;
  const [head, ...rest] = page.filter((event) => event.topic === topic);
  if (head) {
    const attempt = record.attempts + 1;
    return {
      record,
      work: { kind: 'events', id, indexUuid, events: [head, ...rest], scannedTo, attempt },
    };
  }
  const { scan } = record;
  const advanced = scan && scannedTo > scan.position ? { ...scan, position: scannedTo } : scan;
  return { record: { ...record, scan: advanced } };
};

/** What was handled or reported lost: the scan position moves to it and must be saved. */
const earn = (
  record: ConsumerRecord,
  position: number,
  dirty: 'handled' | 'reportedLost',
  now: number
): Partial<ConsumerRecord> => ({
  scan: record.scan && position > record.scan.position ? { ...record.scan, position } : record.scan,
  // A reported loss still unsaved keeps its claim to the next COMMIT.
  dirty: record.dirty === 'reportedLost' ? 'reportedLost' : dirty,
  attempts: 0,
  lastProgressAt: now,
});

function assertReady(record: ConsumerRecord): asserts record is RecordIn<'READY'> {
  if (record.status.type !== 'READY') {
    throw new Error(`work for a consumer in ${record.status.type}`);
  }
}

/** DELIVERFold for one consumer: what its invocations earned, or its retry. */
export const afterDeliver = (
  before: ConsumerRecord,
  info: ConsumerInfo,
  outcome: Outcome,
  { now, sample }: { readonly now: number; readonly sample: number },
  timings: DurableTimings
): ConsumerStep => {
  // Only a READY consumer is given work (`afterRead`).
  assertReady(before);
  const fail = (record: RecordIn<'READY'>, failure: Failure): ConsumerStep => {
    const attempts = record.attempts + 1;
    const delay = backoffDelay(sample, attempts, timings.retryBase, timings.retryCap);
    const event = {
      type: 'consumerFailed',
      failure: { id: info.id, ...failure, attempt: attempts, delay },
    } as const;
    const status = failure.timedOut
      ? ({ type: 'HUNG', since: now, until: now + delay } as const)
      : ({ type: 'BACKOFF', until: now + delay } as const);
    return { record: to(record, status, { attempts }), events: [event] };
  };
  switch (outcome.type) {
    case 'none':
      return { record: before };
    case 'reportedLost':
      return {
        record: to(
          before,
          { type: 'READY' },
          earn(before, outcome.recoveryTarget, 'reportedLost', now)
        ),
      };
    case 'handled': {
      const earned = to(before, { type: 'READY' }, earn(before, outcome.position, 'handled', now));
      assertReady(earned);
      return outcome.failure ? fail(earned, outcome.failure) : { record: earned };
    }
    case 'failed':
      return fail(before, outcome.failure);
  }
};

/** CursorAck / COMMITFold for one consumer: what the write it was given saved. */
export const afterCommit = (
  before: ConsumerRecord,
  info: ConsumerInfo,
  write: CursorWrite,
  now: number
): ConsumerStep => {
  if (write.outcome === 'failed') return { record: before };
  const covered = !before.scan || before.scan.position <= write.position;
  const record: ConsumerRecord = {
    ...before,
    knownSavedPosition: Math.max(before.knownSavedPosition, write.position),
    knownSavedAt: write.outcome === 'updated' ? now : before.knownSavedAt,
    dirty: covered ? undefined : before.dirty,
  };
  // What this node handled or reported lost was saved already: another node did it too. A
  // position that was only scanned says nothing: any node may have stored it.
  if (write.outcome === 'noop' && before.dirty && info.cluster) {
    const replay = { id: info.id, signal: 'noop', position: write.position } as const;
    return { record, events: [{ type: 'replayDetected', replay }] };
  }
  return { record };
};

/**
 * Applies one phase to every consumer, in order: the one loop over consumers. `after` returns
 * `undefined` for a consumer the phase did not touch.
 */
export const foldConsumers = (
  consumers: Consumers,
  config: ConsumptionConfig,
  after: (record: ConsumerRecord, info: ConsumerInfo) => ConsumerStep | undefined
) => {
  const next = new Map<string, ConsumerRecord>();
  const events: ConsumptionEvent[] = [];
  const work: Work[] = [];
  const behind: Array<{ id: string; topic: string; position: number }> = [];
  for (const [id, record] of consumers) {
    const info = config.keys.get(id);
    const step = info && after(record, info);
    next.set(id, step?.record ?? record);
    if (!info || !step) continue;
    events.push(...(step.events ?? []));
    if (step.work) work.push(step.work);
    if (step.searchFrom !== undefined) {
      behind.push({ id, topic: info.topic, position: step.searchFrom });
    }
  }
  return { consumers: next as Consumers, events, work, behind };
};

/**
 * The commit candidates to submit (`DurableLog.tla`: COMMITSubmit), for cluster scope only
 * (node scope saves nothing): at once what was handled or reported lost; scanned advances
 * lazily; everything when `final` (shutdown). Ownership plays no part: a position this node
 * earned is stored even if the key has moved on (handoff variant a; the write is a maximum).
 * A stopped key's scan is no longer justified, and one above the checkpoint waits until that
 * is settled.
 */
export const planCommit = (
  consumers: Consumers,
  config: ConsumptionConfig,
  now: number,
  final: boolean
): CommitCandidate[] =>
  [...consumers].flatMap(([id, { scan, knownSavedPosition, knownSavedAt, dirty, status }]) => {
    const info = config.keys.get(id);
    if (!info?.cluster || !scan || scan.position <= knownSavedPosition) return [];
    if (status.type === 'STOPPED' || status.type === 'AHEAD') return [];
    const due =
      final || dirty !== undefined || now - knownSavedAt >= config.timings.lazyPersistInterval;
    const { indexUuid, position } = scan;
    return due ? [{ id, indexUuid, position }] : [];
  });
