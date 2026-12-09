/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Sleep } from '@kbn/core-base-server-internal';
import { errorMessage } from '../constants';
import { ensureStorage, indexMissing, readCheckpoint, retryableOutcome } from '../indices';
import { ensureCursor } from '../state_store';
import type { StartupActions } from './next';
import type { CreateCursorsOutcome, EnsureStorageOutcome } from './state';

export interface StartupDeps {
  readonly client: ElasticsearchClient;
  readonly serverless: boolean;
  /**
   * Every cluster-scope key. Their cursors are created by whichever node starts first, also one
   * that runs none of them: it may publish before a node that does has started, and those
   * events must not be skipped.
   */
  readonly clusterKeys: readonly string[];
  readonly random: () => number;
  readonly sleep: Sleep;
  /** How long incomplete storage is polled before it is reported. */
  readonly storageGrace: number;
}

const runEnsureStorage = async (
  { client, serverless, storageGrace, sleep }: StartupDeps,
  signal?: AbortSignal
): Promise<EnsureStorageOutcome> => {
  const storage = await ensureStorage({ client, serverless, grace: storageGrace, sleep, signal });
  if (storage.type === 'ready') return { type: 'ready', indexUuid: storage.uuid };
  return storage;
};

const runCreateCursors = async (
  { client, clusterKeys }: StartupDeps,
  indexUuid: string
): Promise<CreateCursorsOutcome> => {
  try {
    const checkpoint = await readCheckpoint(client);
    for (const key of clusterKeys) {
      await ensureCursor(client, { key, uuid: indexUuid, seqNo: checkpoint });
    }
    return { type: 'ready', start: { indexUuid, checkpoint } };
  } catch (error) {
    if (indexMissing(error)) {
      return { type: 'unusable', reason: errorMessage(error) };
    }
    return retryableOutcome(error);
  }
};

/** The startup machine's two idempotent actions: ensure storage, then ensure cluster cursors. */
export const startupActions = (deps: StartupDeps): StartupActions => ({
  ensureStorage: () => async (signal) => ({
    outcome: await runEnsureStorage(deps, signal),
    sample: deps.random(),
  }),
  createCursors: (indexUuid) => async () => ({
    outcome: await runCreateCursors(deps, indexUuid),
    sample: deps.random(),
  }),
});
