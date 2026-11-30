/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ActionResult, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { backoffDelay, PAGE_SIZE, type DurableTimings } from './constants';
import type { StoredEvent } from './event_store';
import type { KeyInput, KeyState } from './key_machine';
import type { CursorDoc } from './state_store';

/**
 * The node's consumption cycle (§5.2) as a state-action machine:
 * WAIT (for a wake) → READ (persist due positions; checkpoint, log UUID, one mget) →
 * SEARCH (one msearch, a sub-search per start position; bracket re-read) → DISPATCH (inputs to
 * key machines) → WAIT. The model is pure: it validates cursors and turns pages into key inputs.
 */
export interface KeySnapshot {
  readonly id: string;
  readonly topic: string;
  readonly node?: string;
  readonly commitAfterDrain: boolean;
  /** This node runs the key now. */
  readonly runnable: boolean;
  /** IDLE or AHEAD with an empty mailbox: it can take an input. */
  readonly ready: boolean;
  readonly state: KeyState;
}

export interface LedgerEntry {
  /** Last cursor value known to be stored. */
  readonly persisted: number;
  readonly persistedAt: number;
}
export type Ledger = ReadonlyMap<string, LedgerEntry>;

interface GroupKey {
  readonly id: string;
  readonly topic: string;
  readonly position: number;
}
/** Keys sharing a start position share one sub-search, whatever their topics. */
export interface Group {
  readonly from: number;
  readonly keys: readonly GroupKey[];
}

export interface Plan {
  readonly uuid: string;
  readonly checkpoint: number;
  readonly inputs: ReadonlyMap<string, KeyInput>;
  readonly groups: readonly Group[];
  /** Run another cycle right away (full page, fence moved, log changed). */
  readonly again: boolean;
  readonly failure?: string;
}

interface Common {
  readonly errors: number;
  readonly ledger: Ledger;
  readonly warnedAt: ReadonlyMap<string, number>;
}
export type CycleState = Common &
  (
    | { readonly control: 'WAIT' | 'READ' }
    | { readonly control: 'SEARCH' | 'DISPATCH'; readonly plan: Plan }
  );

export interface Reads {
  readonly checkpoint: number;
  readonly uuid: string;
  readonly cursors: ReadonlyMap<string, CursorDoc>;
  readonly fence: number;
}
export type SearchItem =
  | { readonly ok: true; readonly events: readonly StoredEvent[] }
  | { readonly ok: false; readonly error: string };

export type CycleResult =
  | { readonly type: 'woken' }
  | {
      readonly type: 'read';
      readonly snapshot: readonly KeySnapshot[];
      readonly persisted: readonly { readonly id: string; readonly seqNo: number }[];
      /** Absent when no key could read. */
      readonly reads?: Reads;
    }
  | {
      readonly type: 'searched';
      readonly items: readonly SearchItem[];
      readonly afterUuid: string;
      readonly fence: number;
    }
  | { readonly type: 'dispatched' };

export interface CycleEvent {
  readonly type: 'cycle';
  readonly failure?: { readonly error: string; readonly delay: number };
  /** Keys failing or hung without progress for the warning interval. */
  readonly stuck: readonly string[];
}

export interface CycleConfig {
  readonly seed: string;
  readonly timings: DurableTimings;
  /** Monotonic start time; a key's lazy-persist interval starts here. */
  readonly startedAt: number;
}

export interface CycleActions {
  readonly wait: () => Promise<CycleResult>;
  readonly read: (ledger: Ledger) => Promise<CycleResult>;
  readonly search: (plan: Plan) => Promise<CycleResult>;
  readonly dispatch: (plan: Plan) => Promise<CycleResult>;
}

const entry = (ledger: Ledger, id: string, config: CycleConfig): LedgerEntry =>
  ledger.get(id) ?? { persisted: -1, persistedAt: config.startedAt };

/** Positions to store: only keys this node runs; eagerly after delivery (cluster), else lazily. */
export const duePositions = (
  snapshot: readonly KeySnapshot[],
  ledger: Ledger,
  now: number,
  config: CycleConfig,
  force = false
) =>
  snapshot.flatMap(({ id, node, commitAfterDrain, runnable, state }) => {
    const { persisted, persistedAt } = entry(ledger, id, config);
    const due =
      force ||
      (commitAfterDrain && state.lastProgressAt > persistedAt) ||
      now - persistedAt >= config.timings.lazyPersistInterval;
    return runnable && state.uuid !== undefined && state.position > persisted && due
      ? [{ id, node, uuid: state.uuid, seqNo: state.position }]
      : [];
  });

type Validation =
  | { readonly type: 'input'; readonly input: KeyInput }
  | { readonly type: 'read'; readonly position: number };

/** §5.3/§13 for one key: read from `position`, or an input (lost, ahead, stop). */
export const validate = (
  key: KeySnapshot,
  cursor: CursorDoc | undefined,
  { uuid, fence, checkpoint }: Reads,
  now: number,
  timings: DurableTimings
): Validation => {
  const stop = (reason: string): Validation => ({ type: 'input', input: { type: 'stop', reason } });
  if (!cursor) return stop('its position is missing from the state index');
  if (cursor.index_uuid !== uuid) {
    return stop(
      `its position belongs to events index ${cursor.index_uuid}, not the current ${uuid}`
    );
  }
  // Trust an in-memory scan only within this log and below the checkpoint.
  const { state } = key;
  const inMemory = state.uuid === uuid && state.position <= checkpoint ? state.position : -1;
  const position = Math.max(cursor.seq_no, inMemory);
  if (position < fence) {
    const lost = { reason: 'retention', fromSeqNo: position + 1, toSeqNo: fence } as const;
    return { type: 'input', input: { type: 'lost', uuid, position, lost } };
  }
  if (position <= checkpoint) return { type: 'read', position };
  // A primary failover can briefly report a lower checkpoint; longer means lost writes.
  const since = state.control.type === 'AHEAD' ? state.control.since : now;
  return now - since < timings.failoverGrace
    ? { type: 'input', input: { type: 'ahead', since } }
    : stop(`its position ${position} is above the events checkpoint ${checkpoint}`);
};

const stuckKeys = (
  snapshot: readonly KeySnapshot[],
  state: CycleState,
  now: number,
  timings: DurableTimings
) =>
  snapshot.filter(({ id, state: key }) => {
    const stuck = key.attempts > 0 || key.control.type === 'HUNG';
    const since = Math.max(key.lastProgressAt, state.warnedAt.get(id) ?? -Infinity);
    return stuck && now - since > timings.noProgressWarning;
  });

const waitStep = (
  config: CycleConfig,
  common: Common,
  stuck: readonly string[],
  failure?: string
): Step<CycleState, CycleEvent> => {
  if (failure === undefined) {
    return {
      state: { ...common, control: 'WAIT', errors: 0 },
      event: { type: 'cycle', stuck },
      wait: config.timings.minCycleInterval,
    };
  }
  const errors = common.errors + 1;
  const { backpressureBase, backpressureCap } = config.timings;
  const delay = backoffDelay(`${config.seed}\ncycle`, errors, backpressureBase, backpressureCap);
  return {
    state: { ...common, control: 'WAIT', errors },
    event: { type: 'cycle', stuck, failure: { error: failure, delay } },
    wait: delay,
  };
};

const planRead = (
  config: CycleConfig,
  state: CycleState,
  result: Extract<CycleResult, { type: 'read' }>,
  now: number
): Step<CycleState, CycleEvent> => {
  const ledger = new Map(state.ledger);
  result.persisted.forEach(({ id, seqNo }) =>
    ledger.set(id, { persisted: seqNo, persistedAt: now })
  );
  const stuck = stuckKeys(result.snapshot, state, now, config.timings);
  const warnedAt = new Map(state.warnedAt);
  stuck.forEach(({ id }) => warnedAt.set(id, now));
  const common: Common = { errors: state.errors, ledger, warnedAt };

  const inputs = new Map<string, KeyInput>();
  for (const { id, runnable, ready, state: key } of result.snapshot) {
    // Drop the in-memory position of a key this node no longer runs.
    if (!runnable && ready && key.uuid !== undefined) inputs.set(id, { type: 'release' });
  }
  const { reads } = result;
  const groups = new Map<number, GroupKey[]>();
  if (reads) {
    for (const key of result.snapshot.filter(({ runnable, ready }) => runnable && ready)) {
      const cursor = reads.cursors.get(key.id);
      if (cursor?.index_uuid === reads.uuid) {
        ledger.set(key.id, { ...entry(ledger, key.id, config), persisted: cursor.seq_no });
      }
      const checked = validate(key, cursor, reads, now, config.timings);
      if (checked.type === 'input') {
        inputs.set(key.id, checked.input);
      } else if (checked.position >= reads.checkpoint) {
        const { uuid, position, control } = key.state;
        if (uuid !== reads.uuid || position !== checked.position || control.type !== 'IDLE') {
          inputs.set(key.id, { type: 'scanned', uuid: reads.uuid, position: checked.position });
        }
      } else {
        const group = groups.get(checked.position) ?? [];
        group.push({ id: key.id, topic: key.topic, position: checked.position });
        groups.set(checked.position, group);
      }
    }
  }
  const plan: Plan = {
    uuid: reads?.uuid ?? '',
    checkpoint: reads?.checkpoint ?? -1,
    inputs,
    groups: [...groups].map(([from, keys]) => ({ from, keys })),
    again: false,
  };
  const ids = stuck.map(({ id }) => id);
  if (plan.groups.length > 0) {
    return {
      state: { ...common, control: 'SEARCH', plan },
      event: { type: 'cycle', stuck: ids },
      wait: 0,
    };
  }
  return {
    state: { ...common, control: 'DISPATCH', plan },
    event: { type: 'cycle', stuck: ids },
    wait: 0,
  };
};

const planPages = (plan: Plan, result: Extract<CycleResult, { type: 'searched' }>): Plan => {
  if (result.afterUuid !== plan.uuid) return { ...plan, groups: [], again: true };
  const inputs = new Map(plan.inputs);
  let again = false;
  let failure: string | undefined;
  plan.groups.forEach((group, i) => {
    const item = result.items[i];
    if (!item || !item.ok) {
      failure ??= item ? item.error : 'missing response';
      return;
    }
    // Bracket: a deletion passed this page's start; the next cycle revalidates.
    if (result.fence > group.from) {
      again = true;
      return;
    }
    const { events } = item;
    // The page covers `(from, scannedTo]` for every topic in the group.
    const short = events.length < PAGE_SIZE;
    const scannedTo = short ? plan.checkpoint : events[events.length - 1].seqNo;
    again ||= !short;
    for (const { id, topic, position } of group.keys) {
      const own = events.filter((event) => event.topic === topic);
      inputs.set(
        id,
        own.length > 0
          ? { type: 'page', uuid: plan.uuid, position, events: own, scannedTo }
          : { type: 'scanned', uuid: plan.uuid, position: Math.max(position, scannedTo) }
      );
    }
  });
  return {
    ...plan,
    inputs,
    groups: [],
    again,
    failure: failure && `event search failed: ${failure}`,
  };
};

export const cycleModel = (
  config: CycleConfig,
  state: CycleState,
  result: ActionResult<CycleResult>
): Step<CycleState, CycleEvent> => {
  const now = result.completedAt;
  const common: Common = { errors: state.errors, ledger: state.ledger, warnedAt: state.warnedAt };
  if (!result.ok) return waitStep(config, common, [], result.error.message);
  const { value } = result;
  switch (value.type) {
    case 'woken':
      return {
        state: { ...common, control: 'READ' },
        event: { type: 'cycle', stuck: [] },
        wait: 0,
      };
    case 'read':
      return planRead(config, state, value, now);
    case 'searched': {
      const plan = planPages((state as { plan: Plan }).plan, value);
      return {
        state: { ...common, control: 'DISPATCH', plan },
        event: { type: 'cycle', stuck: [] },
        wait: 0,
      };
    }
    case 'dispatched':
      return waitStep(config, common, [], (state as { plan?: Plan }).plan?.failure);
  }
};

export const initialCycleState: CycleState = {
  control: 'READ',
  errors: 0,
  ledger: new Map(),
  warnedAt: new Map(),
};

export const cycleMachine = (
  actions: CycleActions,
  config: CycleConfig
): StateActionMachine<CycleState, CycleResult, CycleEvent> => ({
  initialState: initialCycleState,
  next: (state) => {
    switch (state.control) {
      case 'WAIT':
        return actions.wait;
      case 'READ':
        return () => actions.read(state.ledger);
      case 'SEARCH':
        return () => actions.search(state.plan);
      case 'DISPATCH':
        return () => actions.dispatch(state.plan);
    }
  },
  model: (state, result) => cycleModel(config, state, result),
});
