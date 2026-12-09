/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action } from '@kbn/core-base-server-internal';
import type {
  Consumers,
  ConsumptionActionState,
  ConsumptionResult,
  ConsumptionState,
  Group,
  Reads,
  Work,
} from './state';

export interface ConsumptionActions {
  readonly wait: (pause: number, idle: number) => Action<ConsumptionResult>;
  readonly read: (consumers: Consumers) => Action<ConsumptionResult>;
  readonly search: (reads: Reads, groups: readonly Group[]) => Action<ConsumptionResult>;
  readonly deliver: (work: readonly Work[]) => Action<ConsumptionResult>;
  readonly commit: (consumers: Consumers, final: boolean) => Action<ConsumptionResult>;
}

type ActionMap = {
  readonly [K in ConsumptionActionState]: (
    state: Extract<ConsumptionState, { controlState: K }>
  ) => Action<ConsumptionResult>;
};

/** One action per non-terminal control state; FINAL_COMMIT flushes every candidate. */
export const nextActionMap = (actions: ConsumptionActions): ActionMap => ({
  WAIT: ({ pause, idle }) => actions.wait(pause, idle),
  READ: ({ consumers }) => actions.read(consumers),
  SEARCH: ({ reads, groups }) => actions.search(reads, groups),
  DELIVER: ({ work }) => actions.deliver(work),
  COMMIT: ({ consumers }) => actions.commit(consumers, false),
  FINAL_COMMIT: ({ consumers }) => actions.commit(consumers, true),
});

/** Picks the single action for `state`, or `null` once the machine reached DONE. */
export const next = (actions: ConsumptionActions) => {
  const map = nextActionMap(actions);
  return (state: ConsumptionState): Action<ConsumptionResult> | null => {
    if (state.controlState === 'DONE') return null;
    const pick = map[state.controlState] as (state: ConsumptionState) => Action<ConsumptionResult>;
    return pick(state);
  };
};
