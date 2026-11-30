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
import { backoffDelay, errorMessage } from './constants';
import { ensureIndices, readCheckpoint } from './indices';
import { createCursor, touchCursors } from './state_store';

export type StartupOutcome =
  | { readonly type: 'ACTIVE' }
  | { readonly type: 'DISABLED'; readonly reason: string };

export interface StartupDeps {
  readonly client: ElasticsearchClient;
  readonly serverless: boolean;
  /** Every cluster-scope key (cursors are created on every node: UI nodes publish too). */
  readonly clusterKeys: readonly string[];
  /** This node's node-scope keys and its `kibana.uuid`. */
  readonly nodeKeys: readonly string[];
  readonly node: string;
  readonly wall: () => number;
  readonly random: () => number;
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly attempts: number;
}

/** Startup (§3, §13): every step is idempotent, so a failed attempt simply starts over. */
const init = async ({ client, serverless, clusterKeys, nodeKeys, node, wall }: StartupDeps) => {
  const { uuid } = await ensureIndices(client, serverless);
  const seqNo = await readCheckpoint(client);
  const touchedAt = new Date(wall()).toISOString();
  for (const key of clusterKeys) {
    await createCursor(client, { key, uuid, seqNo });
  }
  for (const key of nodeKeys) {
    await createCursor(client, { key, node, uuid, seqNo, touchedAt });
  }
  // Before consuming: an existing cursor's version changes, so a racing cleanup delete fails.
  await touchCursors(client, nodeKeys, touchedAt);
};

/** Starts durable pub/sub on this node with bounded retries; never throws. */
export const startup = async (deps: StartupDeps): Promise<StartupOutcome> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await init(deps);
      return { type: 'ACTIVE' };
    } catch (error) {
      if (attempt >= deps.attempts || deps.signal.aborted) {
        return { type: 'DISABLED', reason: errorMessage(error) };
      }
      await deps.sleep(backoffDelay(deps.random(), attempt, 2_000, 30_000) + 1_000, deps.signal);
    }
  }
};
