/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { PAGE_SIZE } from '../../constants';
import { afterSearch, foldConsumers, type SearchInput } from '../consumer';
import type { ConsumptionIO, SearchOutcome } from '../io';
import {
  go,
  transitionTo,
  type ConsumptionConfig,
  type Cycle,
  type Group,
  type Reads,
  type StepOf,
} from '../state';

export const Name = 'SEARCH' as const;

export interface State extends Cycle {
  readonly controlState: typeof Name;
  readonly reads: Reads;
  readonly groups: readonly Group[];
}

/**
 * In SEARCH (`DurableLog.tla`: SEARCHPages … SEARCHFold), fetch one page per group, then the
 * events index UUID and the retention fence. Each consumer's page becomes its work
 * (`afterSearch`): DELIVER if there is any, else COMMIT. A failed sub-search fails the cycle,
 * after the work the others found.
 */
export const step = (
  state: State,
  io: ConsumptionIO,
  config: ConsumptionConfig
): StepOf<typeof Name, SearchOutcome> => ({
  action: () => io.search(state.reads, state.groups),
  transition: (result) => {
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
    if (result.type === 'index_replaced') {
      // The pages are not justified: drop them, and READ again after the minimum pause.
      return go(transitionTo({ consumers: state.consumers, errors }, 'COMMIT', { more: true }));
    }

    const { indexUuid, checkpoint } = state.reads;
    const fence = result.retentionFence;
    const pages = new Map<string, SearchInput>();
    let more = false;
    let failure: string | undefined;
    state.groups.forEach(({ from, keys }, i) => {
      const item = result.items[i];
      if (!item?.ok) {
        failure ??= `event search failed: ${item ? item.error : 'missing response'}`;
        return;
      }
      // A full page: there is more to read at once.
      if (fence <= from && item.events.length >= PAGE_SIZE) more = true;
      for (const { id } of keys) {
        pages.set(id, { indexUuid, checkpoint, from, page: item.events, fence });
      }
    });
    const { consumers, work } = foldConsumers(state.consumers, config, (record, info) => {
      const page = pages.get(info.id);
      return page && afterSearch(record, info, page);
    });
    if (work.length > 0) {
      return go(transitionTo({ consumers, errors }, 'DELIVER', { work, more, failure }));
    }
    return go(transitionTo({ consumers, errors }, 'COMMIT', { more, failure }));
  },
});
