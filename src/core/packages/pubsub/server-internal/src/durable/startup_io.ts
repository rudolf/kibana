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
import { ensureStorage, readCheckpoint, retryableOutcome } from './indices';
import type { StartupIO } from './startup';
import { ensureCursor } from './state_store';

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

/**
 * The startup machine's two idempotent actions. Each reports a transient Elasticsearch failure
 * as `retryable` and throws anything else.
 */
export const startupIO = ({
  client,
  serverless,
  clusterKeys,
  random,
  sleep,
  storageGrace,
}: StartupDeps): StartupIO => ({
  ensureStorage: async (signal) => {
    const storage = await ensureStorage({ client, serverless, grace: storageGrace, sleep, signal });
    const sample = random();
    switch (storage.type) {
      case 'ready':
        return { type: 'storage_ready', indexUuid: storage.uuid, sample };
      case 'unusable':
        return { type: 'storage_unusable', reason: storage.reason, sample };
      case 'retryable':
        return { ...storage, sample };
    }
  },
  createCursors: async (indexUuid) => {
    try {
      const checkpoint = await readCheckpoint(client);
      for (const key of clusterKeys) {
        await ensureCursor(client, { key, uuid: indexUuid, seqNo: checkpoint });
      }
      return { type: 'cursors_ready', start: { indexUuid, checkpoint }, sample: random() };
    } catch (error) {
      return { ...retryableOutcome(error), sample: random() };
    }
  },
});
