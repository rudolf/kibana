/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { NonTerminalState, StateName } from './state';
import * as COMMIT from './steps/commit';
import * as DELIVER from './steps/deliver';
import * as FINAL_COMMIT from './steps/final_commit';
import * as READ from './steps/read';
import * as SEARCH from './steps/search';
import * as WAIT from './steps/wait';

/**
 * The consumption machine's graph: every legal transition. Each step's `transition` is typed to
 * its row, so a transition outside it does not compile; `satisfies` makes every control state
 * a row. A failed cycle goes through COMMIT (to store what is due) to a WAIT that backs off.
 */
export const SUCCESSORS = {
  WAIT: ['READ', 'COMMIT', 'FINAL_COMMIT'],
  READ: ['SEARCH', 'COMMIT', 'FINAL_COMMIT'],
  SEARCH: ['DELIVER', 'COMMIT', 'FINAL_COMMIT'],
  DELIVER: ['COMMIT', 'FINAL_COMMIT'],
  COMMIT: ['WAIT', 'FINAL_COMMIT'],
  FINAL_COMMIT: ['DONE'],
  DONE: [],
} as const satisfies Record<StateName, readonly StateName[]>;

export type SuccessorsOf<TName extends StateName> = (typeof SUCCESSORS)[TName][number];

/** The step of every non-terminal control state. */
export const STEPS = {
  WAIT: WAIT.step,
  READ: READ.step,
  SEARCH: SEARCH.step,
  DELIVER: DELIVER.step,
  COMMIT: COMMIT.step,
  FINAL_COMMIT: FINAL_COMMIT.step,
} as const satisfies Record<NonTerminalState['controlState'], unknown>;
