/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { errorMessage } from '../../constants';
import { indexMissing, readCheckpoint, readEventsIndex } from '../../indices';
import { readCursors } from '../../state_store';
import { readableIds } from '../consumer';
import type { Consumers, ConsumptionConfig, ReadOutcome } from '../state';

export interface ReadActionDeps {
  readonly client: ElasticsearchClient;
  readonly config: ConsumptionConfig;
  readonly now: () => number;
  /** Cluster-scope keys this node is admitted for now (membership's `owns`). */
  readonly admitted: () => ReadonlySet<string>;
  /** HUNG keys whose invocation has settled. */
  readonly settled: () => ReadonlySet<string>;
}

/**
 * READ (`DurableLog.tla`: READStart, READCheckpoint, READIdentity, READState): samples admission
 * and settlement facts, then reads the checkpoint, the events index UUID, and cluster-scope
 * cursors (no fence read). Classifies missing storage as `storage_lost` and transient errors as
 * `retryable`.
 */
export const readAction = async (
  { client, config, now, admitted: getAdmitted, settled: getSettled }: ReadActionDeps,
  consumers: Consumers
): Promise<ReadOutcome> => {
  const admitted = getAdmitted();
  const settled = getSettled();
  const at = now();
  const ids = readableIds(consumers, config, admitted, settled, at);
  if (ids.length === 0) {
    return { type: 'read', admitted, settled, at };
  }
  try {
    // Always a fresh checkpoint, sampled first: the long-poll is only a wake signal.
    const checkpoint = await readCheckpoint(client);
    const { uuid: indexUuid } = await readEventsIndex(client);
    // Only cluster scope has cursors; the fence is read once, after SEARCH.
    const saved = ids.filter((id) => config.keys.get(id)?.cluster);
    const cursors = await readCursors(client, saved);
    return { type: 'read', admitted, settled, at, reads: { checkpoint, indexUuid, cursors } };
  } catch (error) {
    // A missing index or an alias that is not one log is not retried: every key stops (§13).
    if (indexMissing(error)) {
      return { type: 'storage_lost', reason: errorMessage(error) };
    }
    return { type: 'retryable', error: errorMessage(error) };
  }
};
