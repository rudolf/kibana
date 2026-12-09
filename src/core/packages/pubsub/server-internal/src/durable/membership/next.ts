/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action } from '@kbn/core-base-server-internal';
import type { MembershipControlState, MembershipResult, MembershipState } from './state';

export interface MembershipActions {
  readonly viewRead: Action<MembershipResult>;
  /** `hasView`: a view has been read, so the heartbeat may advertise keys. */
  readonly heartbeat: (hasView: boolean) => Action<MembershipResult>;
}

type ActionMap = {
  readonly [K in MembershipControlState]: (
    state: Extract<MembershipState, { controlState: K }>
  ) => Action<MembershipResult>;
};

export const nextActionMap = (actions: MembershipActions): ActionMap => ({
  VIEW: () => actions.viewRead,
  HEARTBEAT: ({ viewReadAt }) => actions.heartbeat(viewReadAt !== undefined),
});

export const next = (actions: MembershipActions) => {
  const map = nextActionMap(actions);
  return (state: MembershipState): Action<MembershipResult> => {
    const pick = map[state.controlState] as (state: MembershipState) => Action<MembershipResult>;
    return pick(state);
  };
};
