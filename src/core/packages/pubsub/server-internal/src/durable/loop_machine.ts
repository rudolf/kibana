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
  ReplaySignal,
  Work,
} from './loop_model';
import {
  acknowledge,
  admitRead,
  fold,
  groupByStart,
  idleFor,
  isStuck,
  planCommit,
  planPages,
  savedPosition,
  settle,
  unfinished,
  validate,
} from './loop_rules';

/**
 * The node's consumption machine (§14): WAIT → READ → SEARCH → DELIVER → COMMIT → WAIT, the
 * phases of `DurableLog.tla`. READ validates saved positions, SEARCH turns pages into work,
 * DELIVER's outcomes are folded per key and COMMIT writes the candidates that are due right
 * after. All waiting happens in the WAIT action. On shutdown (`stopping`), the next step is a
 * final COMMIT of every candidate, then DONE.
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
  }: { failure?: string; more?: boolean; sample: number; now: number },
  event: LoopEvent = {}
): LoopStep => {
  if (failure !== undefined) {
    const delay = backoffDelay(
      sample,
      errors + 1,
      timings.backpressureBase,
      timings.backpressureCap
    );
    const state: LoopState = { phase: 'WAIT', keys, errors: errors + 1, pause: delay, idle: 0 };
    return go(state, { ...event, failure: { error: failure, delay } });
  }
  const pause = timings.minCycleInterval;
  const idle = more ? 0 : Math.max(0, idleFor(keys, now, timings.heartbeatInterval) - pause);
  return go({ phase: 'WAIT', keys, errors: 0, pause, idle }, event);
};

const stop = (record: KeyRecord, reason: string): KeyRecord => ({
  ...record,
  // A stopped key's scan is no longer justified: it is never written.
  scan: undefined,
  dirty: undefined,
  status: { type: 'STOPPED', reason },
});

/** READFold: settle, note admission, validate each readable key against the samples. */
const read = (
  config: LoopConfig,
  state: StateOf<'READ'>,
  { admitted, settled, at, reads, storageLost }: ResultOf<'read'>,
  now: number
): LoopStep => {
  const keys = new Map<string, KeyRecord>();
  const work: Work[] = [];
  const behind: Array<{ id: string; topic: string; position: number }> = [];
  const stopped: Array<{ id: string; reason: string }> = [];
  const stuck: string[] = [];
  const replays: ReplaySignal[] = [];
  for (const [id, before] of state.keys) {
    const info = config.keys.get(id);
    if (!info) continue;
    let record = settle(before, settled.has(id));
    const kept = info.cluster && record.admittedAtRead && admitted.has(id);
    record = { ...record, admittedAtRead: info.cluster && admitted.has(id) };
    if (isStuck(record, now, config.timings)) {
      stuck.push(id);
      record = { ...record, warnedAt: now };
    }
    if (storageLost !== undefined && record.status.type !== 'STOPPED') {
      stopped.push({ id, reason: storageLost });
      record = stop(record, storageLost);
    } else if (reads && admitRead(info, record, admitted, at)) {
      const cursor = savedPosition(info, record, reads.cursors);
      if (info.cluster && cursor?.index_uuid === reads.generation) {
        const { scan } = record;
        // Another node saved past what this node handled or scanned, for a key it kept.
        if (kept && scan?.generation === reads.generation && cursor.seq_no > scan.position) {
          replays.push({ id, signal: 'ahead', position: cursor.seq_no });
        }
        const knownSavedPosition = Math.max(record.knownSavedPosition, cursor.seq_no);
        record = { ...record, knownSavedPosition };
      }
      const checked = validate(id, record, cursor, reads, now, config.timings);
      if (checked.type === 'stop') {
        stopped.push({ id, reason: checked.reason });
        record = stop(record, checked.reason);
      } else if (checked.type === 'ahead') {
        record = { ...record, status: { type: 'AHEAD', since: checked.since } };
      } else {
        // Validation alone clears AHEAD and an expired BACKOFF, whatever SEARCH does next.
        const scan = { generation: reads.generation, position: checked.position };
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
  const event: LoopEvent = { stopped, stuck, replays };
  const groups = groupByStart(behind);
  if (reads && groups.length > 0) {
    return go({ phase: 'SEARCH', keys, errors, reads, groups, work }, event);
  }
  if (work.length > 0) return go({ phase: 'DELIVER', keys, errors, work, more: false }, event);
  return toCommit({ ...state, keys }, {}, event);
};

/** SEARCHFold: the bracket, then pages become work and empty pages scan ahead. */
const searched = (state: StateOf<'SEARCH'>, result: ResultOf<'searched'>): LoopStep => {
  const { groups, reads, errors } = state;
  const attemptOf = (id: string) => (state.keys.get(id)?.attempts ?? 0) + 1;
  const { items, generationAfter, retentionFence } = result;
  const pages = planPages(groups, reads, items, generationAfter, retentionFence, attemptOf);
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

/**
 * DELIVERFold: each key's outcome into its record; then COMMIT, whatever happened. COMMIT
 * follows at once: the join wait covers DELIVER and this one write, nothing in between.
 */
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
    if (!record) continue;
    const next = fold(record, outcome, now, sample, config.timings);
    keys.set(outcome.id, next.record);
    if (next.delay !== undefined && 'failure' in outcome && outcome.failure) {
      const { attempts: attempt } = next.record;
      failed.push({ id: outcome.id, ...outcome.failure, attempt, delay: next.delay });
    }
  }
  // Work cut short (deadline, admission) or a loss reported: read again at once.
  const more = state.more || outcomes.some(unfinished);
  const options = { more, failure: state.failure, final: stopping };
  return toCommit({ ...state, keys }, options, { failed, delivered: { duration, slowest } });
};

/**
 * COMMITFold: every acknowledged write into its key's record. A failed write keeps its
 * candidate and fails the cycle (backoff); at shutdown it is reported as unsaved.
 */
const committed = (
  config: LoopConfig,
  state: StateOf<'COMMIT'>,
  { writes, duration, stopping, sample }: ResultOf<'committed'>,
  now: number
): LoopStep => {
  const keys = new Map(state.keys);
  const replays: ReplaySignal[] = [];
  let failure = state.failure;
  for (const write of writes) {
    const { id, position, outcome, error } = write;
    const record = keys.get(id);
    if (!record) continue;
    keys.set(id, acknowledge(record, write, now));
    // What this node handled or reported lost was saved already: another node did it too. A
    // position that was only scanned says nothing: any node may have stored it.
    if (outcome === 'noop' && record.dirty && config.keys.get(id)?.cluster) {
      replays.push({ id, signal: 'noop', position });
    }
    if (outcome === 'failed') failure ??= `could not store the position of "${id}": ${error}`;
  }
  const next = { ...state, keys };
  const event: LoopEvent = { committed: { duration }, replays };
  if (state.final) {
    const unsaved = planCommit(keys, config, now, true);
    return go({ phase: 'DONE', keys, errors: state.errors }, { ...event, unsaved });
  }
  if (stopping) return toCommit(next, { final: true }, event);
  return toWait(config, next, { failure, more: state.more, sample, now }, event);
};

/** An action failed: commit what is due, then back off; a failed final commit ends the machine. */
const failed = (
  config: LoopConfig,
  state: LoopState,
  { error, stopping, sample }: ResultOf<'failed'>,
  now: number
): LoopStep => {
  if (state.phase !== 'COMMIT') return toCommit(state, { failure: error, final: stopping });
  if (state.final) {
    const event = {
      failure: { error, delay: 0 },
      unsaved: planCommit(state.keys, config, now, true),
    };
    return go({ phase: 'DONE', keys: state.keys, errors: state.errors }, event);
  }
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
