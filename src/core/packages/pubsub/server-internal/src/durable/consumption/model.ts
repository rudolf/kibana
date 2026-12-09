/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { errorMessage, PAGE_SIZE, type DurableTimings } from '../constants';
import { retryLater } from '../retry';
import {
  clearPendingWork,
  consumerAfter,
  groupByStart,
  idleFor,
  planCommit,
  stopAllConsumers,
  unfinished,
  workFrom,
} from './consumer';
import { next, type ConsumptionActions } from './next';
import type {
  CommitOutcome,
  ConsumerRecord,
  Consumers,
  ConsumptionConfig,
  ConsumptionEvent,
  ConsumptionResult,
  ConsumptionState,
  DeliverOutcome,
  ReadOutcome,
  SearchOutcome,
  SearchState,
} from './state';

/**
 * The node's consumption machine (§14): WAIT → READ → SEARCH → DELIVER → COMMIT → WAIT, the
 * phases of `DurableLog.tla`. One branch per control state; per-consumer transitions live in
 * `consumerAfter`. On shutdown (`stopping`), the machine moves to FINAL_COMMIT, stores every
 * candidate, reports anything left unsaved, and ends in DONE.
 */
export type ConsumptionStep = Step<ConsumptionState, readonly ConsumptionEvent[]>;

const go = (
  state: ConsumptionState,
  events: readonly ConsumptionEvent[] = []
): ConsumptionStep => ({ state, event: events, wait: 0 });

const toFinalCommit = (
  consumers: Consumers,
  events: readonly ConsumptionEvent[] = []
): ConsumptionStep => go({ controlState: 'FINAL_COMMIT', consumers }, events);

const retryCycle = (
  { consumers, errors }: { readonly consumers: Consumers; readonly errors: number },
  error: string,
  sample: number,
  timings: DurableTimings,
  priorEvents: readonly ConsumptionEvent[] = []
): ConsumptionStep => {
  const { state: retried, delay } = retryLater({ errors }, sample, {
    base: timings.backpressureBase,
    cap: timings.backpressureCap,
  });
  return go({ controlState: 'WAIT', consumers, errors: retried.errors, pause: delay, idle: 0 }, [
    ...priorEvents,
    { type: 'cycleFailed', error, delay },
  ]);
};

/** READFold: validate every consumer against the read samples. */
const applyRead = (
  before: Consumers,
  config: ConsumptionConfig,
  res: Extract<ReadOutcome, { type: 'read' }>,
  now: number
) => {
  const consumers = new Map<string, ConsumerRecord>();
  const behind: Array<{ id: string; topic: string; position: number }> = [];
  const events: ConsumptionEvent[] = [];
  for (const [id, record] of before) {
    const info = config.keys.get(id);
    if (!info) continue;
    const step = consumerAfter(
      record,
      info,
      {
        after: 'READ',
        admitted: res.admitted.has(id),
        settled: res.settled.has(id),
        at: res.at,
        now,
        reads: res.reads,
      },
      config.timings
    );
    consumers.set(id, step.record);
    events.push(...step.events);
    if (step.behind !== undefined) {
      behind.push({ id, topic: info.topic, position: step.behind });
    }
  }
  return { consumers, behind, events };
};

/** SEARCHFold: fold each group's page and the post-search retention fence into its consumers. */
const applySearch = (
  state: SearchState,
  config: ConsumptionConfig,
  res: Extract<SearchOutcome, { type: 'searched' }>
) => {
  const consumers = new Map(state.consumers);
  const { indexUuid, checkpoint } = state.reads;
  let more = false;
  let searchFailure: string | undefined;
  state.groups.forEach((group, i) => {
    const item = res.items[i];
    if (!item?.ok) {
      searchFailure ??= `event search failed: ${item ? item.error : 'missing response'}`;
      return;
    }
    if (res.retentionFence <= group.from && item.events.length >= PAGE_SIZE) {
      more = true;
    }
    for (const { id } of group.keys) {
      const record = consumers.get(id);
      const info = config.keys.get(id);
      if (!record || !info) continue;
      const step = consumerAfter(
        record,
        info,
        {
          after: 'SEARCH',
          indexUuid,
          checkpoint,
          from: group.from,
          page: item.events,
          fence: res.retentionFence,
        },
        config.timings
      );
      consumers.set(id, step.record);
    }
  });
  return { consumers, more, searchFailure };
};

/** DELIVERFold: fold each consumer's delivery outcome into its record. */
const applyDeliver = (
  before: Consumers,
  config: ConsumptionConfig,
  res: Extract<DeliverOutcome, { type: 'delivered' }>,
  sample: number,
  now: number
) => {
  const consumers = new Map(before);
  const events: ConsumptionEvent[] = [];
  for (const outcome of res.outcomes) {
    const record = consumers.get(outcome.id);
    const info = config.keys.get(outcome.id);
    if (!record || !info) continue;
    const step = consumerAfter(
      record,
      info,
      { after: 'DELIVER', outcome, now, sample },
      config.timings
    );
    consumers.set(outcome.id, step.record);
    events.push(...step.events);
  }
  events.push({ type: 'delivered', duration: res.duration, slowest: res.slowest });
  return { consumers: clearPendingWork(consumers), events };
};

/** COMMITFold: fold each acknowledged cursor write into its consumer's record. */
const applyCommit = (
  before: Consumers,
  config: ConsumptionConfig,
  res: Extract<CommitOutcome, { type: 'committed' }>,
  now: number
) => {
  const consumers = new Map(before);
  const events: ConsumptionEvent[] = [{ type: 'committed', duration: res.duration }];
  let writeFailure: string | undefined;
  for (const write of res.writes) {
    const record = consumers.get(write.id);
    const info = config.keys.get(write.id);
    if (!record || !info) continue;
    const step = consumerAfter(record, info, { after: 'COMMIT', write, now }, config.timings);
    consumers.set(write.id, step.record);
    events.push(...step.events);
    if (write.outcome === 'failed') {
      writeFailure ??= `could not store the position of "${write.id}": ${write.error}`;
    }
  }
  return { consumers, writeFailure, events };
};

export const consumptionModel = (
  config: ConsumptionConfig,
  state: ConsumptionState,
  result: ConsumptionResult,
  now: number
): ConsumptionStep => {
  const { stopping, sample } = result;

  if (state.controlState === 'WAIT') {
    if (stopping) return toFinalCommit(state.consumers);
    if (result.type === 'retryable') return retryCycle(state, result.error, sample, config.timings);
    if (result.type === 'woken') {
      return go({ controlState: 'READ', consumers: state.consumers, errors: state.errors });
    }
  }

  if (state.controlState === 'READ') {
    if (stopping) return toFinalCommit(state.consumers);
    if (result.type === 'retryable') return retryCycle(state, result.error, sample, config.timings);
    if (result.type === 'storage_lost') {
      const { consumers, events } = stopAllConsumers(state.consumers, result.reason);
      return go({ controlState: 'COMMIT', consumers, errors: state.errors, more: false }, events);
    }
    if (result.type === 'read') {
      const { consumers, behind, events } = applyRead(state.consumers, config, result, now);
      const groups = groupByStart(behind);
      if (result.reads && groups.length > 0) {
        return go(
          { controlState: 'SEARCH', consumers, errors: state.errors, reads: result.reads, groups },
          events
        );
      }
      return go({ controlState: 'COMMIT', consumers, errors: state.errors, more: false }, events);
    }
  }

  if (state.controlState === 'SEARCH') {
    if (stopping) return toFinalCommit(state.consumers);
    if (result.type === 'index_replaced') {
      return go({ controlState: 'READ', consumers: state.consumers, errors: state.errors });
    }
    if (result.type === 'retryable') return retryCycle(state, result.error, sample, config.timings);
    if (result.type === 'searched') {
      const { consumers, more, searchFailure } = applySearch(state, config, result);
      const work = workFrom(consumers);
      if (work.length > 0) {
        const events: ConsumptionEvent[] = searchFailure
          ? [{ type: 'cycleFailed', error: searchFailure, delay: 0 }]
          : [];
        return go({ controlState: 'DELIVER', consumers, errors: state.errors, work, more }, events);
      }
      if (searchFailure !== undefined) {
        return retryCycle(state, searchFailure, sample, config.timings);
      }
      return go({ controlState: 'COMMIT', consumers, errors: state.errors, more });
    }
  }

  if (state.controlState === 'DELIVER') {
    if (result.type === 'retryable') {
      const consumers = clearPendingWork(state.consumers);
      return stopping
        ? toFinalCommit(consumers)
        : retryCycle({ consumers, errors: state.errors }, result.error, sample, config.timings);
    }
    if (result.type === 'delivered') {
      // COMMIT follows DELIVER at once: the join wait covers DELIVER and this one write.
      const { consumers, events } = applyDeliver(state.consumers, config, result, sample, now);
      if (stopping) return toFinalCommit(consumers, events);
      const more = state.more || result.outcomes.some(unfinished);
      return go({ controlState: 'COMMIT', consumers, errors: state.errors, more }, events);
    }
  }

  if (state.controlState === 'COMMIT') {
    if (result.type === 'retryable') {
      return stopping
        ? toFinalCommit(state.consumers)
        : retryCycle(state, result.error, sample, config.timings);
    }
    if (result.type === 'committed') {
      const { consumers, writeFailure, events } = applyCommit(state.consumers, config, result, now);
      if (stopping) return toFinalCommit(consumers, events);
      if (writeFailure !== undefined) {
        return retryCycle(
          { consumers, errors: state.errors },
          writeFailure,
          sample,
          config.timings,
          events
        );
      }
      const pause = config.timings.minCycleInterval;
      const idle = state.more
        ? 0
        : Math.max(0, idleFor(consumers, now, config.timings.heartbeatInterval) - pause);
      return go({ controlState: 'WAIT', consumers, errors: 0, pause, idle }, events);
    }
  }

  if (state.controlState === 'FINAL_COMMIT') {
    if (result.type === 'retryable') {
      const unsaved = planCommit(state.consumers, config, now, true);
      return go({ controlState: 'DONE', consumers: state.consumers }, [
        { type: 'cycleFailed', error: result.error, delay: 0 },
        ...unsaved.map((candidate) => ({ type: 'unsavedAtShutdown' as const, candidate })),
      ]);
    }
    if (result.type === 'committed') {
      const { consumers, events } = applyCommit(state.consumers, config, result, now);
      const unsaved = planCommit(consumers, config, now, true);
      return go({ controlState: 'DONE', consumers }, [
        ...events,
        ...unsaved.map((candidate) => ({ type: 'unsavedAtShutdown' as const, candidate })),
      ]);
    }
  }

  if (state.controlState === 'DONE') {
    return go(state);
  }

  throw new Error(`unexpected ${result.type} result in ${state.controlState}`);
};

export const consumptionMachine = (
  actions: ConsumptionActions,
  config: ConsumptionConfig,
  initialConsumers: Consumers
): StateActionMachine<ConsumptionState, ConsumptionResult, readonly ConsumptionEvent[]> => ({
  initialState: { controlState: 'READ', consumers: initialConsumers, errors: 0 },
  next: next(actions),
  model: (state, result) => {
    // Actions report their own failures; a rejection here is a bug in an action.
    const value: ConsumptionResult = result.ok
      ? result.value
      : { type: 'retryable', error: result.error.message, stopping: false, sample: 0.5 };
    try {
      return consumptionModel(config, state, value, result.completedAt);
    } catch (error) {
      // A bug must not end the machine silently: report it, then wait and read again.
      const { consumers } = state;
      const errors = 'errors' in state ? state.errors : 0;
      const message = `pubsub consumption model failed: ${errorMessage(error)}`;
      if (value.stopping) {
        return go({ controlState: 'DONE', consumers }, [
          { type: 'cycleFailed', error: message, delay: 0 },
        ]);
      }
      const delay = config.timings.backpressureCap;
      return go({ controlState: 'WAIT', consumers, errors: errors + 1, pause: delay, idle: 0 }, [
        { type: 'cycleFailed', error: message, delay },
      ]);
    }
  },
});
