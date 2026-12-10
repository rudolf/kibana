/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ConsumptionIO, WaitOutcome } from '../io';
import { go, transitionTo, type Cycle, type StepOf } from '../state';

export const Name = 'WAIT' as const;

/** Sleep `pause`, then wait up to `idle` for a wake (none when more work is known). */
export interface State extends Cycle {
  readonly controlState: typeof Name;
  readonly pause: number;
  readonly idle: number;
}

/** In WAIT, sleep and wait for a wake; then READ, or FINAL_COMMIT once the node is stopping. */
export const step = (state: State, io: ConsumptionIO): StepOf<typeof Name, WaitOutcome> => ({
  action: () => io.wait(state.pause, state.idle),
  transition: (result) => {
    const { consumers, errors } = state;
    if (result.stopping) {
      return go(transitionTo({ consumers }, 'FINAL_COMMIT', {}));
    }
    if (result.type === 'retryable') {
      return go(
        transitionTo({ consumers, errors }, 'COMMIT', { more: false, failure: result.error })
      );
    }
    return go(transitionTo({ consumers, errors }, 'READ', {}));
  },
});
