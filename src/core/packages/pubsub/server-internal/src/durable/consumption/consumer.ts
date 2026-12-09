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
  ConsumerStatus,
  Consumers,
  ConsumptionConfig,
  ConsumptionEvent,
  CursorWrite,
  Failure,
  Group,
  Outcome,
  Reads,
  Work,
} from './state';

/**
 * One consumer's lifecycle in one table (`consumerAfter`), plus the batch helpers that group
 * consumers across phases (`groupByStart`, `planCommit`, `readableIds`, `idleFor`).
 */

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

const stopRecord = (record: ConsumerRecord, reason: string): ConsumerRecord => ({
  ...record,
  // A stopped key's scan is no longer justified: it is never written.
  scan: undefined,
  dirty: undefined,
  status: { type: 'STOPPED', reason },
});

const settleHung = (record: ConsumerRecord, settled: boolean): ConsumerRecord =>
  record.status.type === 'HUNG' && settled
    ? { ...record, status: { type: 'BACKOFF', until: record.status.until } }
    : record;

/**
 * Whether a consumer may read at `at` (`Handoff.tla`: Admitted, at READ): admitted (node scope
 * always, cluster scope by membership), not stopped or hung, and past any backoff.
 */
const canRead = (
  info: ConsumerInfo,
  { status }: ConsumerRecord,
  admitted: boolean,
  at: number
): boolean =>
  (!info.cluster || admitted) &&
  (status.type === 'READY' ||
    status.type === 'AHEAD' ||
    (status.type === 'BACKOFF' && status.until <= at));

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

const earn = (
  record: ConsumerRecord,
  position: number,
  dirty: 'handled' | 'reportedLost',
  now: number
): ConsumerRecord => ({
  ...record,
  scan: record.scan && position > record.scan.position ? { ...record.scan, position } : record.scan,
  // A reported loss still unsaved keeps its claim to the next COMMIT.
  dirty: record.dirty === 'reportedLost' ? 'reportedLost' : dirty,
  attempts: 0,
  lastProgressAt: now,
});

const failDelivery = (
  record: ConsumerRecord,
  id: string,
  failure: Failure,
  now: number,
  sample: number,
  timings: DurableTimings
): ConsumerStep => {
  const attempts = record.attempts + 1;
  const delay = backoffDelay(sample, attempts, timings.retryBase, timings.retryCap);
  const status: ConsumerStatus = failure.timedOut
    ? { type: 'HUNG', since: now, until: now + delay }
    : { type: 'BACKOFF', until: now + delay };
  return {
    record: { ...record, attempts, status },
    events: [{ type: 'consumerFailed', failure: { id, ...failure, attempt: attempts, delay } }],
  };
};

export type ConsumerInput =
  | {
      readonly after: 'READ';
      readonly admitted: boolean;
      readonly settled: boolean;
      readonly at: number;
      readonly now: number;
      readonly reads?: Reads;
    }
  | {
      readonly after: 'SEARCH';
      readonly indexUuid: string;
      readonly checkpoint: number;
      readonly from: number;
      readonly page: readonly StoredEvent[];
      readonly fence: number;
    }
  | {
      readonly after: 'DELIVER';
      readonly outcome: Outcome;
      readonly now: number;
      readonly sample: number;
    }
  | {
      readonly after: 'COMMIT';
      readonly write: CursorWrite;
      readonly now: number;
    };

export interface ConsumerStep {
  readonly record: ConsumerRecord;
  readonly events: readonly ConsumptionEvent[];
  /** Set after READ when this consumer is behind the checkpoint and needs SEARCH. */
  readonly behind?: number;
}

/**
 * Transitions one consumer across each phase of `DurableLog.tla`:
 * - after READ:    missing / wrong index → STOPPED; saved > checkpoint → AHEAD (then STOPPED past
 *                  failoverGrace); BACKOFF not passed / HUNG / STOPPED → unchanged; else READY.
 * - after SEARCH:  fence > start → LOSING; events on page → DELIVERING; no events → READY scanned.
 * - after DELIVER: handled → READY earned (dirty); reportedLost → READY earned fence (dirty);
 *                  failed → BACKOFF; timed out → HUNG (settled later → BACKOFF); none → READY.
 * - after COMMIT:  updated | noop → saved = n (noop of earned → replay signal); failed → keep dirty.
 */
export const consumerAfter = (
  before: ConsumerRecord,
  info: ConsumerInfo,
  input: ConsumerInput,
  timings: DurableTimings
): ConsumerStep => {
  if (input.after === 'READ') {
    const { admitted, settled, at, now, reads } = input;
    const events: ConsumptionEvent[] = [];

    let record = settleHung(before, settled);
    const kept = info.cluster && record.admittedAtRead && admitted;
    record = { ...record, admittedAtRead: info.cluster && admitted };

    if (isStuck(record, now, timings)) {
      events.push({ type: 'consumerStuck', id: info.id });
      record = { ...record, warnedAt: now };
    }
    if (!reads || !canRead(info, record, admitted, at)) {
      return { record, events };
    }

    const cursor = savedCursor(info, record, reads.cursors);
    if (!cursor) {
      const reason = 'its position is missing from the state index';
      events.push({ type: 'consumerStopped', id: info.id, reason });
      return { record: stopRecord(record, reason), events };
    }
    if (cursor.index_uuid !== reads.indexUuid) {
      const reason = `its position belongs to events index ${cursor.index_uuid}, not the current ${reads.indexUuid}`;
      events.push({ type: 'consumerStopped', id: info.id, reason });
      return { record: stopRecord(record, reason), events };
    }

    if (info.cluster) {
      const { scan } = record;
      // Another node saved past what this node handled or scanned, for a key it kept.
      if (kept && scan?.indexUuid === reads.indexUuid && cursor.seq_no > scan.position) {
        events.push({
          type: 'replayDetected',
          replay: { id: info.id, signal: 'ahead', position: cursor.seq_no },
        });
      }
      record = {
        ...record,
        knownSavedPosition: Math.max(record.knownSavedPosition, cursor.seq_no),
      };
    }

    // Trust the scan position only within this events index and at or below the checkpoint.
    const { scan } = record;
    const scanned = scan?.indexUuid === reads.indexUuid && scan.position <= reads.checkpoint;
    const position = Math.max(cursor.seq_no, scanned ? scan.position : -1);

    if (position > reads.checkpoint) {
      // A primary failover can briefly report a lower checkpoint; longer means lost writes.
      const since = record.status.type === 'AHEAD' ? record.status.since : now;
      if (now - since < timings.failoverGrace) {
        return { record: { ...record, status: { type: 'AHEAD', since } }, events };
      }
      const reason = `its position ${position} is above the checkpoint ${reads.checkpoint}`;
      events.push({ type: 'consumerStopped', id: info.id, reason });
      return { record: stopRecord(record, reason), events };
    }

    // Validation alone clears AHEAD and an expired BACKOFF, whatever SEARCH does next.
    const ready: ConsumerRecord = {
      ...record,
      scan: { indexUuid: reads.indexUuid, position },
      status: { type: 'READY' },
    };
    return {
      record: ready,
      events,
      behind: position < reads.checkpoint ? position : undefined,
    };
  }

  if (input.after === 'SEARCH') {
    const { indexUuid, checkpoint, from, page, fence } = input;
    if (fence > from) {
      const lost = { reason: 'retention', fromSeqNo: from + 1, toSeqNo: fence } as const;
      return { record: { ...before, status: { type: 'LOSING', indexUuid, lost } }, events: [] };
    }
    // The page covers `(from, scannedTo]` for every topic in the group.
    const short = page.length < PAGE_SIZE;
    const scannedTo = short ? checkpoint : page[page.length - 1].seqNo;
    const [head, ...rest] = page.filter((event) => event.topic === info.topic);
    if (head) {
      return {
        record: {
          ...before,
          status: {
            type: 'DELIVERING',
            indexUuid,
            events: [head, ...rest],
            scannedTo,
            attempt: before.attempts + 1,
          },
        },
        events: [],
      };
    }
    const scan =
      before.scan && scannedTo > before.scan.position
        ? { ...before.scan, position: scannedTo }
        : before.scan;
    return { record: { ...before, scan, status: { type: 'READY' } }, events: [] };
  }

  if (input.after === 'DELIVER') {
    const { outcome, now, sample } = input;
    if (outcome.type === 'none') {
      return { record: { ...before, status: { type: 'READY' } }, events: [] };
    }
    if (outcome.type === 'reportedLost') {
      return {
        record: {
          ...earn(before, outcome.recoveryTarget, 'reportedLost', now),
          status: { type: 'READY' },
        },
        events: [],
      };
    }
    if (outcome.type === 'handled') {
      const earned = earn(before, outcome.position, 'handled', now);
      if (!outcome.failure) {
        return { record: { ...earned, status: { type: 'READY' } }, events: [] };
      }
      return failDelivery(earned, info.id, outcome.failure, now, sample, timings);
    }
    return failDelivery(before, info.id, outcome.failure, now, sample, timings);
  }

  // after COMMIT
  const { write, now } = input;
  if (write.outcome === 'failed') {
    return { record: before, events: [] };
  }
  const knownSavedPosition = Math.max(before.knownSavedPosition, write.position);
  const knownSavedAt = write.outcome === 'updated' ? now : before.knownSavedAt;
  const covered = !before.scan || before.scan.position <= write.position;
  const record: ConsumerRecord = {
    ...before,
    knownSavedPosition,
    knownSavedAt,
    dirty: covered ? undefined : before.dirty,
  };
  // What this node handled or reported lost was saved already: another node did it too. A
  // position that was only scanned says nothing: any node may have stored it.
  const events: ConsumptionEvent[] =
    write.outcome === 'noop' && before.dirty && info.cluster
      ? [
          {
            type: 'replayDetected',
            replay: { id: info.id, signal: 'noop', position: write.position },
          },
        ]
      : [];
  return { record, events };
};

/*
 * Batch helpers: operate across all consumers on this node.
 */

/** The consumer ids READ fetches cursors for; uses the same rule as `consumerAfter`. */
export const readableIds = (
  consumers: Consumers,
  config: ConsumptionConfig,
  admitted: ReadonlySet<string>,
  settled: ReadonlySet<string>,
  at: number
): string[] =>
  [...consumers].flatMap(([id, record]) => {
    const info = config.keys.get(id);
    return info && canRead(info, settleHung(record, settled.has(id)), admitted.has(id), at)
      ? [id]
      : [];
  });

/** Groups consumers behind the checkpoint by start position: one sub-search each. */
export const groupByStart = (
  behind: ReadonlyArray<{ readonly id: string; readonly topic: string; readonly position: number }>
): Group[] => {
  const groups = new Map<number, Array<{ id: string; topic: string }>>();
  for (const { id, topic, position } of behind) {
    groups.set(position, [...(groups.get(position) ?? []), { id, topic }]);
  }
  return [...groups].map(([from, keys]) => ({ from, keys }));
};

/** Extracts the DELIVER work items from consumers in LOSING or DELIVERING status. */
export const workFrom = (consumers: Consumers): Work[] => {
  const work: Work[] = [];
  for (const [id, { status }] of consumers) {
    if (status.type === 'DELIVERING') {
      const { indexUuid, events, scannedTo, attempt } = status;
      work.push({ kind: 'events', id, indexUuid, events, scannedTo, attempt });
    } else if (status.type === 'LOSING') {
      const { indexUuid, lost } = status;
      work.push({ kind: 'lost', id, indexUuid, lost });
    }
  }
  return work;
};

/** Whether DELIVER left work that the next READ should pick up at once. */
export const unfinished = (outcome: Outcome): boolean =>
  outcome.type === 'none' ||
  outcome.type === 'reportedLost' ||
  (outcome.type === 'handled' && !outcome.drained && !outcome.failure);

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

/** Stops every non-stopped consumer when pubsub storage is lost (§13). */
export const stopAllConsumers = (
  consumers: Consumers,
  reason: string
): { readonly consumers: Consumers; readonly events: readonly ConsumptionEvent[] } => {
  const next = new Map<string, ConsumerRecord>();
  const events: ConsumptionEvent[] = [];
  for (const [id, record] of consumers) {
    if (record.status.type !== 'STOPPED') {
      events.push({ type: 'consumerStopped', id, reason });
      next.set(id, stopRecord(record, reason));
    } else {
      next.set(id, record);
    }
  }
  return { consumers: next, events };
};

/** Resets any in-flight DELIVERING/LOSING consumers back to READY (e.g. if DELIVER fails). */
export const clearPendingWork = (consumers: Consumers): Consumers => {
  const next = new Map<string, ConsumerRecord>();
  for (const [id, record] of consumers) {
    next.set(
      id,
      record.status.type === 'DELIVERING' || record.status.type === 'LOSING'
        ? { ...record, status: { type: 'READY' } }
        : record
    );
  }
  return next;
};

/** How long WAIT may idle: until the next backoff expires, at most the fallback interval. */
export const idleFor = (consumers: Consumers, now: number, fallback: number): number =>
  [...consumers.values()].reduce(
    (min, { status }) =>
      status.type === 'BACKOFF' ? Math.min(min, Math.max(0, status.until - now)) : min,
    fallback
  );
