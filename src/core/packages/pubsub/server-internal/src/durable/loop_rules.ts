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

export const initialRecord = (now: number): KeyRecord => ({
  persisted: -1,
  persistedAt: now,
  unsaved: false,
  attempts: 0,
  lastProgressAt: now,
  status: { type: 'READY' },
});

/** Whether this node runs the key: node scope always, cluster scope while owned. */
export const runs = (info: KeyInfo, owned: ReadonlySet<string>): boolean =>
  !info.cluster || owned.has(info.id);

/** A HUNG key whose invocation settled waits out the rest of its backoff. */
export const settle = (record: KeyRecord, settled: boolean): KeyRecord =>
  record.status.type === 'HUNG' && settled
    ? { ...record, status: { type: 'BACKOFF', until: record.status.until } }
    : record;

/** Whether a key reads at `at`: running, not stopped or hung, and past any backoff. */
export const readable = (
  info: KeyInfo,
  { status }: KeyRecord,
  owned: ReadonlySet<string>,
  at: number
): boolean =>
  runs(info, owned) &&
  (status.type === 'READY' ||
    status.type === 'AHEAD' ||
    (status.type === 'BACKOFF' && status.until <= at));

/** The keys READ reads cursors for; the model applies the same rule to the same facts. */
export const readableIds = (
  keys: Keys,
  config: LoopConfig,
  owned: ReadonlySet<string>,
  settled: ReadonlySet<string>,
  at: number
): string[] =>
  [...keys].flatMap(([id, record]) => {
    const info = config.keys.get(id);
    return info && readable(info, settle(record, settled.has(id)), owned, at) ? [id] : [];
  });

export type Validation =
  | { readonly type: 'stop'; readonly reason: string }
  | { readonly type: 'lost'; readonly position: number; readonly work: Work }
  | { readonly type: 'ahead'; readonly since: number }
  | { readonly type: 'read'; readonly position: number };

/** §5.3/§13 for one key: read from `position`, or history lost, ahead, or stop. */
export const validate = (
  id: string,
  { scan, status }: KeyRecord,
  cursor: CursorDoc | undefined,
  { uuid, fence, checkpoint }: Reads,
  now: number,
  timings: DurableTimings
): Validation => {
  if (!cursor) return { type: 'stop', reason: 'its position is missing from the state index' };
  if (cursor.index_uuid !== uuid) {
    return {
      type: 'stop',
      reason: `its position belongs to events index ${cursor.index_uuid}, not the current ${uuid}`,
    };
  }
  // Trust an in-memory scan only within this log and below the checkpoint.
  const inMemory = scan?.uuid === uuid && scan.position <= checkpoint ? scan.position : -1;
  const position = Math.max(cursor.seq_no, inMemory);
  if (position < fence) {
    const lost = { reason: 'retention', fromSeqNo: position + 1, toSeqNo: fence } as const;
    return { type: 'lost', position, work: { kind: 'lost', id, uuid, lost } };
  }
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

/** Turns sub-search pages into work; pages are discarded when the log changed or a deletion passed. */
export const planPages = (
  groups: readonly Group[],
  { uuid, checkpoint }: Reads,
  items: readonly SearchItem[],
  afterUuid: string,
  fence: number,
  attemptOf: (id: string) => number
): Pages => {
  const work: Work[] = [];
  const scanned = new Map<string, number>();
  if (afterUuid !== uuid) return { work, scanned, more: true };
  let more = false;
  let failure: string | undefined;
  groups.forEach((group, i) => {
    const item = items[i];
    if (!item?.ok) {
      failure ??= `event search failed: ${item ? item.error : 'missing response'}`;
      return;
    }
    if (fence > group.from) {
      more = true; // the next READ sees the history loss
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
        work.push({ kind: 'events', id, uuid, events: [head, ...rest], scannedTo, attempt });
      } else {
        scanned.set(id, scannedTo);
      }
    }
  });
  return { work, scanned, more, failure };
};

const raise = (record: KeyRecord, position: number | undefined): KeyRecord =>
  record.scan && position !== undefined && position > record.scan.position
    ? { ...record, scan: { ...record.scan, position } }
    : record;

/** Folds one DELIVER outcome into its key's record; `delay` is set on failure. */
export const fold = (
  before: KeyRecord,
  work: Work,
  { delivered, completed, recoveredTo, failure }: Outcome,
  now: number,
  sample: number,
  timings: DurableTimings
): { readonly record: KeyRecord; readonly delay?: number } => {
  let record = raise(before, delivered);
  if (delivered !== undefined) {
    record = { ...record, attempts: 0, lastProgressAt: now, unsaved: true };
  }
  if (completed && work.kind === 'events') record = raise(record, work.scannedTo);
  if (recoveredTo !== undefined) {
    record = raise(record, recoveredTo);
    const persisted = Math.max(record.persisted, recoveredTo);
    record = { ...record, attempts: 0, lastProgressAt: now, persisted, persistedAt: now };
  }
  if (!failure) return { record };
  const attempts = record.attempts + 1;
  const delay = backoffDelay(sample, attempts, timings.retryBase, timings.retryCap);
  const status: KeyStatus = failure.timedOut
    ? { type: 'HUNG', since: now, until: now + delay }
    : { type: 'BACKOFF', until: now + delay };
  return { record: { ...record, attempts, status }, delay };
};

export interface Due {
  readonly id: string;
  readonly uuid: string;
  readonly seqNo: number;
  readonly node: boolean;
}

/**
 * Positions to store: cluster scope as soon as events were handled, scanned advances and node
 * scope lazily, everything when `force`d (shutdown). Ownership plays no part: a position this
 * node earned is stored even if the key has moved on (handoff variant a; the write is a maximum).
 */
export const duePositions = (keys: Keys, config: LoopConfig, now: number, force: boolean): Due[] =>
  [...keys].flatMap(([id, { scan, persisted, persistedAt, unsaved }]) => {
    const info = config.keys.get(id);
    if (!info || !scan || scan.position <= persisted) return [];
    const due =
      force || (info.cluster && unsaved) || now - persistedAt >= config.timings.lazyPersistInterval;
    return due ? [{ id, uuid: scan.uuid, seqNo: scan.position, node: !info.cluster }] : [];
  });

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
