/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { errors as EsErrors } from '@elastic/elasticsearch';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { isRetryableEsClientError } from '@kbn/core-elasticsearch-server-utils';
import type { Sleep } from '@kbn/core-base-server-internal';
import type {
  IndicesIndexSettings,
  MappingTypeMapping,
} from '@elastic/elasticsearch/lib/api/types';
import { errorMessage, EVENTS_INDEX, STATE_INDEX } from './constants';

const keyword = { type: 'keyword' } as const;

const EVENTS_MAPPINGS: MappingTypeMapping = {
  dynamic: 'strict',
  properties: {
    topic: keyword,
    publisher: keyword,
    event_id: keyword,
    accepted_at: { type: 'date' },
    // Not `keyword`: a 256 KiB payload exceeds the keyword term limits.
    data_json: { type: 'text', index: false },
    data_hash: { type: 'keyword', index: false, doc_values: false },
  },
};

const STATE_MAPPINGS: MappingTypeMapping = {
  dynamic: 'strict',
  properties: {
    type: keyword,
    index_uuid: keyword,
    seq_no: { type: 'long' },
    /** Node-scope cursors: the owning `kibana.uuid`. */
    node: keyword,
    /** Node-scope cursors: wall clock of the last persist or touch; cleanup collects stale ones. */
    touched_at: { type: 'date' },
    keys: keyword,
    last_seen: { type: 'date' },
    kibana_version: keyword,
  },
};

/** The events index identity. A different `uuid` is a different log. */
export interface LogInfo {
  readonly uuid: string;
  readonly shards: number;
}

/** The events or state index is gone: a disaster for an operator (§13), not a transient failure. */
export class StorageLost extends Error {}

/** HTTP status of an Elasticsearch client error, if any. */
export const statusCode = (error: unknown): number | undefined =>
  (error as { meta?: { statusCode?: number } } | undefined)?.meta?.statusCode;

const errorType = (error: unknown): string | undefined =>
  (error as { meta?: { body?: { error?: { type?: string } } } } | undefined)?.meta?.body?.error
    ?.type;

/** Whether a request failed because its index (or alias) does not exist. */
export const indexMissing = (error: unknown): boolean =>
  error instanceof StorageLost ||
  (statusCode(error) === 404 && errorType(error) === 'index_not_found_exception');

const settings = (serverless: boolean): IndicesIndexSettings =>
  serverless
    ? { hidden: true }
    : { hidden: true, number_of_shards: 1, auto_expand_replicas: '0-1', refresh_interval: '1s' };

/** Concrete index behind an alias. */
const concreteIndex = (alias: string): string => `${alias}-1`;

/** Creates the concrete index together with its alias (atomic); tolerates a concurrent creator. */
const createWithAlias = async (
  client: ElasticsearchClient,
  alias: string,
  mappings: MappingTypeMapping,
  serverless: boolean
): Promise<void> => {
  try {
    await client.indices.create({
      index: concreteIndex(alias),
      aliases: { [alias]: { is_hidden: true } },
      mappings,
      settings: settings(serverless),
    });
  } catch (error) {
    if (errorType(error) !== 'resource_already_exists_exception') {
      throw error;
    }
  }
};

/** What one of the two names resolves to: our alias, nothing, or something that is not an alias. */
export type StorageState = 'alias' | 'missing' | 'invalid';

const storageState = async (client: ElasticsearchClient, alias: string): Promise<StorageState> => {
  if (await client.indices.existsAlias({ name: alias })) return 'alias';
  return (await client.indices.exists({ index: alias })) ? 'invalid' : 'missing';
};

/**
 * §13: storage is created only on first use, when neither index exists. One without the other
 * is lost storage (or a peer between its two creates), never something to repair by creating.
 */
export const classifyStorage = (
  events: StorageState,
  state: StorageState
): 'ready' | 'create' | 'incomplete' => {
  if (events === 'alias' && state === 'alias') return 'ready';
  if (events === 'missing' && state === 'missing') return 'create';
  return 'incomplete';
};

/** Reads the events index UUID and shard count; `undefined` if the index does not exist. */
export const readLogInfo = async (client: ElasticsearchClient): Promise<LogInfo | undefined> => {
  try {
    const response = await client.indices.getSettings({
      index: EVENTS_INDEX,
      name: ['index.uuid', 'index.number_of_shards'],
      flat_settings: true,
    });
    const entries = Object.values(response);
    if (entries.length !== 1) {
      throw new Error(`"${EVENTS_INDEX}" must resolve to exactly one index.`);
    }
    const flat = (entries[0].settings ?? {}) as Record<string, unknown>;
    return { uuid: String(flat['index.uuid']), shards: Number(flat['index.number_of_shards']) };
  } catch (error) {
    if (statusCode(error) === 404) {
      return undefined;
    }
    throw error;
  }
};

/** Reads the events index identity, throwing if the index is missing. */
export const requireLogInfo = async (client: ElasticsearchClient): Promise<LogInfo> => {
  const info = await readLogInfo(client);
  if (!info) {
    throw new Error(`Index "${EVENTS_INDEX}" does not exist.`);
  }
  return info;
};

export type StorageOutcome =
  | { readonly type: 'ready'; readonly uuid: string }
  /** Lost or foreign storage: an operator restores both indices or deletes both. */
  | {
      readonly type: 'storage_incomplete';
      readonly events: StorageState;
      readonly state: StorageState;
    }
  | { readonly type: 'wrong_shard_count'; readonly shards: number }
  /** A transient Elasticsearch failure, or indices that are not yet readable: try again. */
  | { readonly type: 'retryable'; readonly error: string };

/** A transient Elasticsearch failure as an outcome; anything else is rethrown, never retried. */
export const retryableOutcome = (error: unknown): { type: 'retryable'; error: string } => {
  if (isRetryableEsClientError(error as EsErrors.ElasticsearchClientError)) {
    return { type: 'retryable', error: errorMessage(error) };
  }
  throw error;
};

const POLL_INTERVAL = 1_000;
const READY_TIMEOUT = '10s';

/**
 * Whether both indices have an active primary, waiting up to `READY_TIMEOUT` for it. Health status
 * cannot tell: a just-created index is yellow, not red, while its primary is still unassigned.
 */
const waitUntilReadable = async (client: ElasticsearchClient): Promise<boolean> => {
  const healths = await Promise.all(
    [EVENTS_INDEX, STATE_INDEX].map((index) =>
      client.cluster.health(
        { index, wait_for_active_shards: 1, timeout: READY_TIMEOUT },
        // A timeout answers 408 with a body; it is an outcome here, not an error.
        { ignore: [408] }
      )
    )
  );
  return healths.every(({ timed_out: timedOut }) => !timedOut);
};

export interface EnsureStorageOptions {
  readonly client: ElasticsearchClient;
  readonly serverless: boolean;
  /** How long an incomplete state is polled before it is reported. */
  readonly grace: number;
  readonly sleep: Sleep;
  readonly signal?: AbortSignal;
}

/**
 * Startup steps 1–3 as one idempotent action, safe to repeat and to run on several nodes at once:
 * creates both indices and aliases on first use (a concurrent creator is success), waits for an
 * incomplete state to settle (a peer may be between its two creates) and for both indices to be
 * readable, then checks the events index has one shard. Never creates one index without the other.
 */
export const ensureStorage = async ({
  client,
  serverless,
  grace,
  sleep,
  signal,
}: EnsureStorageOptions): Promise<StorageOutcome> => {
  try {
    let created = false;
    let waited = 0;
    for (;;) {
      const events = await storageState(client, EVENTS_INDEX);
      const state = await storageState(client, STATE_INDEX);
      const storage = classifyStorage(events, state);
      if (storage === 'ready') break;
      if (storage === 'create' && !created) {
        await createWithAlias(client, STATE_INDEX, STATE_MAPPINGS, serverless);
        await createWithAlias(client, EVENTS_INDEX, EVENTS_MAPPINGS, serverless);
        created = true;
        continue;
      }
      if (waited >= grace || signal?.aborted) {
        return { type: 'storage_incomplete', events, state };
      }
      await sleep(POLL_INTERVAL, signal);
      waited += POLL_INTERVAL;
    }
    if (!(await waitUntilReadable(client))) {
      return { type: 'retryable', error: `pubsub indices are not readable after ${READY_TIMEOUT}` };
    }
    const { uuid, shards } = await requireLogInfo(client);
    return shards === 1 ? { type: 'ready', uuid } : { type: 'wrong_shard_count', shards };
  } catch (error) {
    return retryableOutcome(error);
  }
};

/**
 * Reads the events index global checkpoint (−1 when empty). With `after`, a long-poll that
 * resolves once the checkpoint moves past it or the timeout passes.
 */
export const readCheckpoint = async (
  client: ElasticsearchClient,
  poll?: { readonly after: number; readonly timeout: number; readonly signal: AbortSignal }
): Promise<number> => {
  const response = poll
    ? await client.fleet.globalCheckpoints(
        {
          index: EVENTS_INDEX,
          wait_for_advance: true,
          checkpoints: [poll.after],
          timeout: `${poll.timeout}ms`,
        },
        { signal: poll.signal, requestTimeout: poll.timeout + 10_000 }
      )
    : await client.fleet.globalCheckpoints({ index: EVENTS_INDEX, checkpoints: [] });
  return response.global_checkpoints[0];
};
