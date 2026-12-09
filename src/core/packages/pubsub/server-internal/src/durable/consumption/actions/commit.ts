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
import { advanceCursors } from '../../state_store';
import { planCommit } from '../consumer';
import type {
  CommitCandidate,
  CommitOutcome,
  Consumers,
  ConsumptionConfig,
  CursorWrite,
} from '../state';

export interface CommitActionDeps {
  readonly client: ElasticsearchClient;
  readonly config: ConsumptionConfig;
  readonly now: () => number;
}

/**
 * Submits the candidates and resolves with each write as Elasticsearch acknowledged it
 * (`DurableLog.tla`: Submit, CursorApply, CursorAck).
 */
export const submitPositions = async (
  client: ElasticsearchClient,
  candidates: readonly CommitCandidate[]
): Promise<CursorWrite[]> => {
  const positions = candidates.map(({ id, indexUuid, position }) => ({
    key: id,
    uuid: indexUuid,
    seqNo: position,
  }));
  const outcomes = await advanceCursors(client, positions);
  return candidates.map(({ id, position }, i) => ({ id, position, ...outcomes[i] }));
};

/**
 * COMMIT (`DurableLog.tla`: COMMITSubmit, COMMITSkip): writes due cluster-scope candidates in
 * one bulk request and returns each write's acknowledged outcome, or `retryable` if the request
 * failed.
 */
export const commitAction = async (
  { client, config, now }: CommitActionDeps,
  consumers: Consumers,
  final: boolean
): Promise<CommitOutcome> => {
  try {
    const started = now();
    const candidates = planCommit(consumers, config, started, final);
    const writes = candidates.length > 0 ? await submitPositions(client, candidates) : [];
    return { type: 'committed', writes, duration: now() - started };
  } catch (error) {
    return { type: 'retryable', error: errorMessage(error) };
  }
};
