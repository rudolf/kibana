/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { backoffDelay, PAGE_SIZE, type DurableTimings } from './constants';
import type {
  CommitCandidate,
  CursorWrite,
  Group,
  KeyInfo,
  KeyRecord,
  KeyStatus,
  Keys,
  LoopConfig,
  Outcome,
  Reads,
  SearchItem,
  Work,
} from './loop_model';
import type { CursorDoc } from './state_store';

/** Pure rules of the consumption machine, each table-tested on its own. */

/** A key's record at startup; node scope is given the `scan` position it starts at. */
export const initialRecord = (now: number, scan?: KeyRecord['scan']): KeyRecord => ({
  scan,
  knownSavedPosition: -1,
  knownSavedAt: now,
  admittedAtRead: false,
  attempts: 0,
  lastProgressAt: now,
  status: { type: 'READY' },
});

/** A HUNG key whose invocation settled waits out the rest of its backoff. */
export const settle = (record: KeyRecord, settled: boolean): KeyRecord =>
  record.status.type === 'HUNG' && settled
    ? { ...record, status: { type: 'BACKOFF', until: record.status.until } }
    : record;

/**
 * Whether a key may read at `at` (`Handoff.tla`: Admitted, at READ): admitted (node scope
 * always, cluster scope by membership), not stopped or hung, and past any backoff.
 */
export const admitRead = (
  info: KeyInfo,
  { status }: KeyRecord,
  admitted: ReadonlySet<string>,
  at: number
): boolean =>
  (!info.cluster || admitted.has(info.id)) &&
  (status.type === 'READY' ||
    status.type === 'AHEAD' ||
    (status.type === 'BACKOFF' && status.until <= at));

/** The keys READ reads cursors for; the model applies the same rule to the same facts. */
export const readableIds = (
  keys: Keys,
  config: LoopConfig,
  admitted: ReadonlySet<string>,
  settled: ReadonlySet<string>,
  at: number
): string[] =>
  [...keys].flatMap(([id, record]) => {
    const info = config.keys.get(id);
    return info && admitRead(info, settle(record, settled.has(id)), admitted, at) ? [id] : [];
  });

/**
 * The position READ validates. Cluster scope: the cursor document. Node scope has none: its
 * scan position, in memory, stands in for it (and is lost with the process).
 */
export const savedPosition = (
  { id, cluster }: KeyInfo,
  { scan }: KeyRecord,
  cursors: Reads['cursors']
): CursorDoc | undefined => {
  if (cluster) return cursors.get(id);
  return scan && { type: 'cursor', index_uuid: scan.indexUuid, seq_no: scan.position };
};

export type Validation =
  | { readonly type: 'stop'; readonly reason: string }
  | { readonly type: 'ahead'; readonly since: number }
  | { readonly type: 'read'; readonly position: number };

/** §5.3/§13 for one key (`DurableLog.tla`: READFold): read from `position`, ahead, or stop. */
export const validate = (
  { scan, status }: KeyRecord,
  cursor: CursorDoc | undefined,
  { indexUuid, checkpoint }: Reads,
  now: number,
  timings: DurableTimings
): Validation => {
  if (!cursor) return { type: 'stop', reason: 'its position is missing from the state index' };
  if (cursor.index_uuid !== indexUuid) {
    return {
      type: 'stop',
      reason: `its position belongs to events index ${cursor.index_uuid}, not the current ${indexUuid}`,
    };
  }
  // Trust the scan position only within this events index and at or below the checkpoint.
  const scanned = scan?.indexUuid === indexUuid && scan.position <= checkpoint;
  const position = Math.max(cursor.seq_no, scanned ? scan.position : -1);
  if (position <= checkpoint) return { type: 'read', position };
  // A primary failover can briefly report a lower checkpoint; longer means lost writes.
  const since = status.type === 'AHEAD' ? status.since : now;
  return now - since < timings.failoverGrace
    ? { type: 'ahead', since }
    : { type: 'stop', reason: `its position ${position} is above the checkpoint ${checkpoint}` };
};

/** Groups keys behind the checkpoint by start position: one sub-search each. */
export const groupByStart = (
  behind: ReadonlyArray<{ readonly id: string; readonly topic: string; readonly position: number }>
): Group[] => {
  const groups = new Map<number, Array<{ id: string; topic: string }>>();
  for (const { id, topic, position } of behind) {
    groups.set(position, [...(groups.get(position) ?? []), { id, topic }]);
  }
  return [...groups].map(([from, keys]) => ({ from, keys }));
};

export interface Pages {
  readonly work: readonly Work[];
  /** Keys with nothing in their page: they move to the page end without work. */
  readonly scanned: ReadonlyMap<string, number>;
  /** More may be readable at once (a full page, a discarded page). */
  readonly more: boolean;
  readonly failure?: string;
}

/**
 * Turns sub-search pages into work (`DurableLog.tla`: SEARCHFold). The post-search bracket
 * discards every page if the events index UUID changed. Otherwise, per group starting at `from`,
 * `retentionFence <= from` means the page is complete; `retentionFence > from` reports history
 * loss `from+1..retentionFence` and discards the page so the key continues from `retentionFence`
 * on the next search.
 *
 * Cleanup raises the fence before deleting, so any deletion that could affect the search is
 * visible in the fence read after it; later deletions do not matter.
 */
export const planPages = (
  groups: readonly Group[],
  { indexUuid, checkpoint }: Reads,
  items: readonly SearchItem[],
  indexUuidAfter: string | undefined,
  retentionFence: number,
  attemptOf: (id: string) => number
): Pages => {
  const work: Work[] = [];
  const scanned = new Map<string, number>();
  if (indexUuidAfter !== indexUuid) return { work, scanned, more: true };
  let more = false;
  let failure: string | undefined;
  groups.forEach((group, i) => {
    const item = items[i];
    if (!item?.ok) {
      failure ??= `event search failed: ${item ? item.error : 'missing response'}`;
      return;
    }
    if (retentionFence > group.from) {
      const lost = {
        reason: 'retention',
        fromSeqNo: group.from + 1,
        toSeqNo: retentionFence,
      } as const;
      for (const { id } of group.keys) {
        work.push({ kind: 'lost', id, indexUuid, lost });
      }
      return;
    }
    const { events } = item;
    // The page covers `(from, scannedTo]` for every topic in the group.
    const short = events.length < PAGE_SIZE;
    const scannedTo = short ? checkpoint : events[events.length - 1].seqNo;
    more ||= !short;
    for (const { id, topic } of group.keys) {
      const [head, ...rest] = events.filter((event) => event.topic === topic);
      if (head) {
        const attempt = attemptOf(id);
        work.push({ kind: 'events', id, indexUuid, events: [head, ...rest], scannedTo, attempt });
      } else {
        scanned.set(id, scannedTo);
      }
    }
  });
  return { work, scanned, more, failure };
};

const earn = (
  record: KeyRecord,
  position: number,
  dirty: 'handled' | 'reportedLost',
  now: number
): KeyRecord => ({
  ...record,
  scan: record.scan && position > record.scan.position ? { ...record.scan, position } : record.scan,
  // A reported loss still unsaved keeps its claim to the next COMMIT.
  dirty: record.dirty === 'reportedLost' ? 'reportedLost' : dirty,
  attempts: 0,
  lastProgressAt: now,
});

/**
 * Folds one DELIVER outcome into its key's record (`DurableLog.tla`: DELIVERFold); `delay` is
 * set on failure. What was handled or reported lost raises the scan position and marks it dirty.
 */
export const fold = (
  before: KeyRecord,
  outcome: Outcome,
  now: number,
  sample: number,
  timings: DurableTimings
): { readonly record: KeyRecord; readonly delay?: number } => {
  if (outcome.type === 'none') return { record: before };
  if (outcome.type === 'reportedLost') {
    return { record: earn(before, outcome.recoveryTarget, 'reportedLost', now) };
  }
  const record =
    outcome.type === 'handled' ? earn(before, outcome.position, 'handled', now) : before;
  if (!outcome.failure) return { record };
  const attempts = record.attempts + 1;
  const delay = backoffDelay(sample, attempts, timings.retryBase, timings.retryCap);
  const status: KeyStatus = outcome.failure.timedOut
    ? { type: 'HUNG', since: now, until: now + delay }
    : { type: 'BACKOFF', until: now + delay };
  return { record: { ...record, attempts, status }, delay };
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
  keys: Keys,
  config: LoopConfig,
  now: number,
  final: boolean
): CommitCandidate[] =>
  [...keys].flatMap(([id, { scan, knownSavedPosition, knownSavedAt, dirty, status }]) => {
    const info = config.keys.get(id);
    if (!info?.cluster || !scan || scan.position <= knownSavedPosition) return [];
    if (status.type === 'STOPPED' || status.type === 'AHEAD') return [];
    const due =
      final || dirty !== undefined || now - knownSavedAt >= config.timings.lazyPersistInterval;
    const { indexUuid, position } = scan;
    return due ? [{ id, indexUuid, position }] : [];
  });

/**
 * Folds one acknowledged cursor write into its key's record (`DurableLog.tla`: CursorAck). A
 * failed write changes nothing: the candidate stays for the next COMMIT.
 */
export const acknowledge = (record: KeyRecord, write: CursorWrite, now: number): KeyRecord => {
  if (write.outcome === 'failed') return record;
  const knownSavedPosition = Math.max(record.knownSavedPosition, write.position);
  const knownSavedAt = write.outcome === 'updated' ? now : record.knownSavedAt;
  const covered = !record.scan || record.scan.position <= write.position;
  return { ...record, knownSavedPosition, knownSavedAt, dirty: covered ? undefined : record.dirty };
};

/** Failing or hung without progress for the warning interval (again after each interval). */
export const isStuck = (record: KeyRecord, now: number, timings: DurableTimings): boolean => {
  const stuck = record.attempts > 0 || record.status.type === 'HUNG';
  const since = Math.max(record.lastProgressAt, record.warnedAt ?? -Infinity);
  return stuck && now - since > timings.noProgressWarning;
};

/** How long WAIT may idle: until the next backoff expires, at most the fallback interval. */
export const idleFor = (keys: Keys, now: number, fallback: number): number =>
  [...keys.values()].reduce(
    (min, { status }) =>
      status.type === 'BACKOFF' ? Math.min(min, Math.max(0, status.until - now)) : min,
    fallback
  );
