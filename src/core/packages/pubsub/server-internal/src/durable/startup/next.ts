/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action } from '@kbn/core-base-server-internal';
import type { StartupActionState, StartupResult, StartupState } from './state';

export interface StartupActions {
  readonly ensureStorage: () => Action<StartupResult>;
  readonly createCursors: (indexUuid: string) => Action<StartupResult>;
}

type ActionMap = {
  readonly [K in StartupActionState]: (
    state: Extract<StartupState, { controlState: K }>
  ) => Action<StartupResult>;
};

export const nextActionMap = (actions: StartupActions): ActionMap => ({
  ENSURE_STORAGE: () => actions.ensureStorage(),
  CREATE_CURSORS: ({ indexUuid }) => actions.createCursors(indexUuid),
});

export const next = (actions: StartupActions) => {
  const map = nextActionMap(actions);
  return (state: StartupState): Action<StartupResult> | null => {
    if (state.controlState === 'ACTIVE' || state.controlState === 'DISABLED') return null;
    const pick = map[state.controlState] as (state: StartupState) => Action<StartupResult>;
    return pick(state);
  };
};
