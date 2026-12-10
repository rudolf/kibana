/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { planCommit } from '../consumer';
import type { CommitOutcome, ConsumptionIO } from '../io';
import {
  go,
  transitionTo,
  type Consumers,
  type ConsumptionConfig,
  type ConsumptionEvent,
  type StepOf,
} from '../state';
import { foldWrites } from './commit';

export const Name = 'FINAL_COMMIT' as const;

/** Shutdown: store every candidate, report anything left unsaved, then DONE. */
export interface State {
  readonly controlState: typeof Name;
  readonly consumers: Consumers;
}

/** In FINAL_COMMIT, write every candidate, then DONE, reporting the positions not saved. */
export const step = (
  state: State,
  io: ConsumptionIO,
  config: ConsumptionConfig
): StepOf<typeof Name, CommitOutcome> => ({
  action: () => io.commit(state.consumers, true),
  transition: (result, now) => {
    const unsaved = (consumers: Consumers): ConsumptionEvent[] =>
      planCommit(consumers, config, now, true).map((candidate) => ({
        type: 'unsavedAtShutdown',
        candidate,
      }));
    if (result.type === 'retryable') {
      const failed = { type: 'cycleFailed', error: result.error, delay: 0 } as const;
      return go(transitionTo({ consumers: state.consumers }, 'DONE', {}), [
        failed,
        ...unsaved(state.consumers),
      ]);
    }
    const { consumers, events } = foldWrites(state.consumers, config, result, now);
    return go(transitionTo({ consumers }, 'DONE', {}), [...events, ...unsaved(consumers)]);
  },
});
