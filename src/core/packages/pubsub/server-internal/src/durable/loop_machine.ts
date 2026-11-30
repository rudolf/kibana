/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { backoffDelay, errorMessage } from './constants';
import type {
  Group,
  KeyFailure,
  KeyRecord,
  Keys,
  LoopConfig,
  LoopEvent,
  LoopResult,
  LoopState,
  Reads,
  Work,
} from './loop_model';
import {
  fold,
  groupByStart,
  idleFor,
  isStuck,
  planPages,
  readable,
  settle,
  validate,
} from './loop_rules';

/**
 * The node's consumption machine (§14): WAIT → READ → SEARCH → DELIVER → COMMIT → WAIT. READ
 * validates cursors, SEARCH turns pages into work, DELIVER's outcomes are folded per key and
 * COMMIT stores what is due right after. All waiting happens in the WAIT action. On shutdown
 * (`stopping`), the next step is a final COMMIT of every advance, then DONE.
 */
type LoopStep = Step<LoopState, LoopEvent>;
type ResultOf<T extends LoopResult['type']> = Extract<LoopResult, { type: T }>;
type StateOf<P extends LoopState['phase']> = Extract<LoopState, { phase: P }>;

const go = (state: LoopState, event: LoopEvent = {}): LoopStep => ({ state, event, wait: 0 });

const toCommit = (
  { keys, errors }: LoopState,
  { more = false, failure, final = false }: { more?: boolean; failure?: string; final?: boolean },
  event: LoopEvent = {}
): LoopStep => go({ phase: 'COMMIT', keys, errors, more, failure, final }, event);

/** Back to WAIT: the minimum interval (or a backoff after a failed cycle), then a wake. */
const toWait = (
  { timings }: LoopConfig,
  { keys, errors }: LoopState,
  {
    failure,
    more = false,
    sample,
    now,
  }: { failure?: string; more?: boolean; sample: number; now: number }
): LoopStep => {
  if (failure !== undefined) {
    const delay = backoffDelay(
      sample,
      errors + 1,
      timings.backpressureBase,
      timings.backpressureCap
    );
    const state: LoopState = { phase: 'WAIT', keys, errors: errors + 1, pause: delay, idle: 0 };
    return go(state, { failure: { error: failure, delay } });
  }
  const pause = timings.minCycleInterval;
  const idle = more ? 0 : Math.max(0, idleFor(keys, now, timings.heartbeatInterval) - pause);
  return go({ phase: 'WAIT', keys, errors: 0, pause, idle });
};

const read = (
  config: LoopConfig,
  state: StateOf<'READ'>,
  { owned, settled, at, reads }: ResultOf<'read'>,
  now: number
): LoopStep => {
  const keys = new Map<string, KeyRecord>();
  const work: Work[] = [];
  const behind: Array<{ id: string; topic: string; position: number }> = [];
  const stopped: Array<{ id: string; reason: string }> = [];
  const stuck: string[] = [];
  for (const [id, before] of state.keys) {
    const info = config.keys.get(id);
    if (!info) continue;
    let record = settle(before, settled.has(id));
    // Persist only what you run: drop the advance of a key no longer owned, whatever its status.
    if (info.cluster && !owned.has(id)) record = { ...record, scan: undefined, unsaved: false };
    if (isStuck(record, now, config.timings)) {
      stuck.push(id);
      record = { ...record, warnedAt: now };
    }
    if (reads && readable(info, record, owned, at)) {
      const cursor = reads.cursors.get(id);
      if (cursor?.index_uuid === reads.uuid) {
        record = { ...record, persisted: Math.max(record.persisted, cursor.seq_no) };
      }
      const checked = validate(id, record, cursor, reads, now, config.timings);
      if (checked.type === 'stop') {
        stopped.push({ id, reason: checked.reason });
        record = { ...record, status: { type: 'STOPPED', reason: checked.reason } };
      } else if (checked.type === 'ahead') {
        record = { ...record, status: { type: 'AHEAD', since: checked.since } };
      } else {
        // Validation alone clears AHEAD and an expired BACKOFF, whatever SEARCH does next.
        const scan = { uuid: reads.uuid, position: checked.position };
        record = { ...record, scan, status: { type: 'READY' } };
        if (checked.type === 'lost') work.push(checked.work);
        else if (checked.position < reads.checkpoint) {
          behind.push({ id, topic: info.topic, position: checked.position });
        }
      }
    }
    keys.set(id, record);
  }
  const { errors } = state;
  const event: LoopEvent = { stopped, stuck };
  const groups = groupByStart(behind);
  if (reads && groups.length > 0) {
    return go({ phase: 'SEARCH', keys, errors, reads, groups, work }, event);
  }
  if (work.length > 0) return go({ phase: 'DELIVER', keys, errors, work, more: false }, event);
  return toCommit({ ...state, keys }, {}, event);
};

const searched = (state: StateOf<'SEARCH'>, result: ResultOf<'searched'>): LoopStep => {
  const { groups, reads, errors } = state;
  const attemptOf = (id: string) => (state.keys.get(id)?.attempts ?? 0) + 1;
  const pages = planPages(groups, reads, result.items, result.afterUuid, result.fence, attemptOf);
  const keys = new Map(state.keys);
  for (const [id, position] of pages.scanned) {
    const record = keys.get(id);
    if (record?.scan && position > record.scan.position) {
      keys.set(id, { ...record, scan: { ...record.scan, position } });
    }
  }
  const work = [...state.work, ...pages.work];
  const { more, failure } = pages;
  if (work.length === 0) return toCommit({ ...state, keys }, { more, failure });
  return go({ phase: 'DELIVER', keys, errors, work, more, failure });
};

const delivered = (
  config: LoopConfig,
  state: StateOf<'DELIVER'>,
  { outcomes, duration, slowest, sample, stopping }: ResultOf<'delivered'>,
  now: number
): LoopStep => {
  const keys = new Map(state.keys);
  const failed: KeyFailure[] = [];
  for (const outcome of outcomes) {
    const record = keys.get(outcome.id);
    const work = state.work.find(({ id }) => id === outcome.id);
    if (!record || !work) continue;
    const next = fold(record, work, outcome, now, sample, config.timings);
    keys.set(outcome.id, next.record);
    if (outcome.failure && next.delay !== undefined) {
      const { attempts: attempt } = next.record;
      failed.push({ id: outcome.id, ...outcome.failure, attempt, delay: next.delay });
    }
  }
  // Work cut short by the deadline or a lost ownership: read again at once.
  const unfinished = outcomes.some(
    ({ completed, failure, recoveredTo }) => !completed && !failure && recoveredTo === undefined
  );
  const options = { more: state.more || unfinished, failure: state.failure, final: stopping };
  return toCommit({ ...state, keys }, options, { failed, delivered: { duration, slowest } });
};

const committed = (
  config: LoopConfig,
  state: StateOf<'COMMIT'>,
  { stored, owned, stopping, sample }: ResultOf<'committed'>,
  now: number
): LoopStep => {
  const keys = new Map(state.keys);
  for (const { id, seqNo } of stored) {
    const record = keys.get(id);
    if (!record) continue;
    const persisted = Math.max(record.persisted, seqNo);
    keys.set(id, { ...record, persisted, persistedAt: now, unsaved: false });
  }
  for (const [id, record] of keys) {
    if (config.keys.get(id)?.cluster && !owned.has(id) && record.scan) {
      keys.set(id, { ...record, scan: undefined, unsaved: false });
    }
  }
  const next = { ...state, keys };
  if (state.final) return go({ phase: 'DONE', keys, errors: state.errors });
  if (stopping) return toCommit(next, { final: true });
  return toWait(config, next, { failure: state.failure, more: state.more, sample, now });
};

/** An action failed: commit what is due, then back off; a failed final commit ends the machine. */
const failed = (
  config: LoopConfig,
  state: LoopState,
  { error, stopping, sample }: ResultOf<'failed'>,
  now: number
): LoopStep => {
  if (state.phase !== 'COMMIT') return toCommit(state, { failure: error, final: stopping });
  const event = { failure: { error, delay: 0 } };
  if (state.final) return go({ phase: 'DONE', keys: state.keys, errors: state.errors }, event);
  return toWait(config, state, { failure: error, sample, now });
};

export const loopModel = (
  config: LoopConfig,
  state: LoopState,
  result: LoopResult,
  now: number
): LoopStep => {
  if (result.type === 'failed') return failed(config, state, result, now);
  const final = result.stopping;
  switch (state.phase) {
    case 'WAIT':
      if (result.type !== 'woken') break;
      if (final) return toCommit(state, { final });
      return go({ phase: 'READ', keys: state.keys, errors: state.errors });
    case 'READ':
      if (result.type !== 'read') break;
      return final ? toCommit(state, { final }) : read(config, state, result, now);
    case 'SEARCH':
      if (result.type !== 'searched') break;
      return final ? toCommit(state, { final }) : searched(state, result);
    case 'DELIVER':
      if (result.type !== 'delivered') break;
      return delivered(config, state, result, now);
    case 'COMMIT':
      if (result.type !== 'committed') break;
      return committed(config, state, result, now);
    case 'DONE':
      return go(state);
  }
  throw new Error(`unexpected ${result.type} result in ${state.phase}`);
};

export interface LoopActions {
  readonly wait: (pause: number, idle: number) => Action<LoopResult>;
  readonly read: (keys: Keys) => Action<LoopResult>;
  readonly search: (reads: Reads, groups: readonly Group[]) => Action<LoopResult>;
  readonly deliver: (work: readonly Work[]) => Action<LoopResult>;
  readonly commit: (keys: Keys, final: boolean) => Action<LoopResult>;
}

export const loopMachine = (
  actions: LoopActions,
  config: LoopConfig,
  initialKeys: Keys
): StateActionMachine<LoopState, LoopResult, LoopEvent> => ({
  initialState: { phase: 'READ', keys: initialKeys, errors: 0 },
  next: (state) => {
    switch (state.phase) {
      case 'WAIT':
        return actions.wait(state.pause, state.idle);
      case 'READ':
        return actions.read(state.keys);
      case 'SEARCH':
        return actions.search(state.reads, state.groups);
      case 'DELIVER':
        return actions.deliver(state.work);
      case 'COMMIT':
        return actions.commit(state.keys, state.final);
      case 'DONE':
        return null;
    }
  },
  model: (state, result) => {
    // Actions report their own failures; a rejection here is a bug in an action.
    const value: LoopResult = result.ok
      ? result.value
      : { type: 'failed', error: result.error.message, stopping: false, sample: 0.5 };
    try {
      return loopModel(config, state, value, result.completedAt);
    } catch (error) {
      // A bug must not end the machine silently: report it, then wait and read again.
      const { keys, errors } = state;
      const failure = { error: `pubsub loop model failed: ${errorMessage(error)}`, delay: 0 };
      if (value.stopping) return go({ phase: 'DONE', keys, errors }, { failure });
      const delay = config.timings.backpressureCap;
      return go(
        { phase: 'WAIT', keys, errors: errors + 1, pause: delay, idle: 0 },
        {
          failure: { ...failure, delay },
        }
      );
    }
  },
});
