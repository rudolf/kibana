/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type {
  IndicesIndexSettings,
  MappingTypeMapping,
} from '@elastic/elasticsearch/lib/api/types';
import { EVENTS_INDEX, STATE_INDEX } from './constants';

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

/** HTTP status of an Elasticsearch client error, if any. */
export const statusCode = (error: unknown): number | undefined =>
  (error as { meta?: { statusCode?: number } } | undefined)?.meta?.statusCode;

const errorType = (error: unknown): string | undefined =>
  (error as { meta?: { body?: { error?: { type?: string } } } } | undefined)?.meta?.body?.error
    ?.type;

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

type StorageState = 'alias' | 'missing' | 'invalid';

const storageState = async (client: ElasticsearchClient, alias: string): Promise<StorageState> => {
  if (await client.indices.existsAlias({ name: alias })) return 'alias';
  return (await client.indices.exists({ index: alias })) ? 'invalid' : 'missing';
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

/**
 * Startup steps 1–3: create both indices and aliases on first use (neither exists); any other
 * partial state is a disaster for an operator, so durable pub/sub is disabled on this node.
 * Also checks the events index has one shard.
 */
export const ensureIndices = async (
  client: ElasticsearchClient,
  serverless: boolean
): Promise<LogInfo> => {
  let events = await storageState(client, EVENTS_INDEX);
  let state = await storageState(client, STATE_INDEX);
  if (events === 'missing' && state === 'missing') {
    await createWithAlias(client, STATE_INDEX, STATE_MAPPINGS, serverless);
    await createWithAlias(client, EVENTS_INDEX, EVENTS_MAPPINGS, serverless);
    events = await storageState(client, EVENTS_INDEX);
    state = await storageState(client, STATE_INDEX);
  }
  if (events !== 'alias' || state !== 'alias') {
    throw new Error(
      `Pubsub storage is incomplete (events: ${events}, state: ${state}). Restore both ` +
        `"${EVENTS_INDEX}" and "${STATE_INDEX}" or delete both; durable pub/sub is disabled on this node.`
    );
  }
  const info = await requireLogInfo(client);
  if (info.shards !== 1) {
    throw new Error(`Index "${EVENTS_INDEX}" has ${info.shards} shards; exactly 1 is required.`);
  }
  return info;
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
