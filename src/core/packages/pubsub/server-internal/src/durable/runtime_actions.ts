/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Action } from '@kbn/core-base-server-internal';
import { EVENTS_INDEX } from './constants';
import { readCheckpoint } from './cycle_actions';
import { ensureIndices } from './indices';
import type { KeySpec } from './key_actions';
import type { StartupActions } from './startup_machine';
import { createCursor, touchCursors } from './state_store';

export interface StartupDeps {
  readonly client: ElasticsearchClient;
  readonly serverless: boolean;
  /** Every cluster-scope subscription (cursors are created on every node). */
  readonly clusterKeys: readonly string[];
  /** This node's node-scope keys. */
  readonly nodeKeys: readonly KeySpec[];
  readonly wall: () => number;
}

export const startupActions = ({
  client,
  serverless,
  clusterKeys,
  nodeKeys,
  wall,
}: StartupDeps): StartupActions => ({
  ensureStorage: async () => (await ensureIndices(client, serverless)).uuid,
  createCursors: (uuid) => async () => {
    const seqNo = await readCheckpoint(client);
    const touchedAt = new Date(wall()).toISOString();
    for (const key of clusterKeys) {
      await createCursor(client, { key, uuid, seqNo });
    }
    for (const { key, node } of nodeKeys) {
      await createCursor(client, { key, node, uuid, seqNo, touchedAt });
    }
  },
  // Before consuming: an existing cursor's version changes, so a racing cleanup delete fails.
  touchCursors: touchNodeCursors(client, nodeKeys, wall),
});

/** Refreshes `touched_at` on this node's node-scope cursors, independent of progress. */
export const touchNodeCursors =
  (client: ElasticsearchClient, nodeKeys: readonly KeySpec[], wall: () => number): Action<void> =>
  () =>
    touchCursors(
      client,
      nodeKeys.map(({ key }) => key),
      new Date(wall()).toISOString()
    );

/** Waits for the events checkpoint to move past `known` (or reads it when unknown). */
export const pollCheckpoint =
  (client: ElasticsearchClient, timeout: number) =>
  (known: number | undefined): Action<number> =>
  async (signal) => {
    const response = await client.fleet.globalCheckpoints(
      {
        index: EVENTS_INDEX,
        wait_for_advance: known !== undefined,
        checkpoints: known !== undefined ? [known] : [],
        timeout: `${timeout}ms`,
      },
      { signal, requestTimeout: timeout + 10_000 }
    );
    return response.global_checkpoints[0];
  };
