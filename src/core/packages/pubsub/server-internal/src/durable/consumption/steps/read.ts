/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { afterRead, foldConsumers } from '../consumer';
import type { ConsumptionIO, ReadOutcome } from '../io';
import {
  go,
  transitionTo,
  type ConsumptionConfig,
  type Cycle,
  type Group,
  type StepOf,
} from '../state';

export const Name = 'READ' as const;

export interface State extends Cycle {
  readonly controlState: typeof Name;
}

/** Consumers that start from the same position share one sub-search, whatever their topics. */
export const groupByStart = (
  behind: ReadonlyArray<{ readonly id: string; readonly topic: string; readonly position: number }>
): Group[] => {
  const groups = new Map<number, Array<{ id: string; topic: string }>>();
  for (const { id, topic, position } of behind) {
    groups.set(position, [...(groups.get(position) ?? []), { id, topic }]);
  }
  return [...groups].map(([from, keys]) => ({ from, keys }));
};

/**
 * In READ (`DurableLog.tla`: READStart … READFold), sample admission, the checkpoint, the events
 * index UUID and the cursors, and validate every consumer against them (`afterRead`). Consumers
 * behind the checkpoint go to SEARCH; with none, COMMIT stores what is due.
 */
export const step = (
  state: State,
  io: ConsumptionIO,
  config: ConsumptionConfig
): StepOf<typeof Name, ReadOutcome> => ({
  action: () => io.read(state.consumers),
  transition: (result, now) => {
    const { errors } = state;
    if (result.stopping) {
      return go(transitionTo({ consumers: state.consumers }, 'FINAL_COMMIT', {}));
    }
    if (result.type === 'retryable') {
      const failure = result.error;
      return go(
        transitionTo({ consumers: state.consumers, errors }, 'COMMIT', { more: false, failure })
      );
    }

    const { admitted, settled, at } = result;
    const reads = result.type === 'read' ? result.reads : undefined;
    // §13: storage loss is not retried; every consumer stops.
    const storageLost = result.type === 'storage_lost' ? result.reason : undefined;
    const { consumers, events, behind } = foldConsumers(state.consumers, config, (record, info) =>
      afterRead(
        record,
        info,
        {
          admitted: admitted.has(info.id),
          settled: settled.has(info.id),
          at,
          now,
          reads,
          storageLost,
        },
        config.timings
      )
    );
    const groups = groupByStart(behind);
    if (reads && groups.length > 0) {
      return go(transitionTo({ consumers, errors }, 'SEARCH', { reads, groups }), events);
    }
    return go(transitionTo({ consumers, errors }, 'COMMIT', { more: false }), events);
  },
});
