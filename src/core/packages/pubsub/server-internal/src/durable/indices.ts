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
    retry: {
      properties: {
        head_seq_no: { type: 'long' },
        attempts: { type: 'integer' },
        last_error: { type: 'text', index: false },
      },
    },
    /** Node-scope cursors: the owning `kibana.uuid`. */
    node: keyword,
    /** Node-scope cursors: written at start, after the heartbeat, to fence out a racing GC. */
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

const createIndex = async (
  client: ElasticsearchClient,
  index: string,
  mappings: MappingTypeMapping,
  serverless: boolean
): Promise<void> => {
  try {
    await client.indices.create({ index, mappings, settings: settings(serverless) });
  } catch (error) {
    if (errorType(error) !== 'resource_already_exists_exception') {
      throw error;
    }
  }
};

/** Creates the events index (exported for the runbook-style "index replaced" test). */
export const createEventsIndex = (
  client: ElasticsearchClient,
  serverless: boolean
): Promise<void> => createIndex(client, EVENTS_INDEX, EVENTS_MAPPINGS, serverless);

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
 * Startup steps 1–3: ensure the state index, create the events index only if no cursor exists
 * (a missing log with cursors means it was lost), and check it has one shard.
 */
export const ensureIndices = async (
  client: ElasticsearchClient,
  serverless: boolean
): Promise<LogInfo> => {
  await createIndex(client, STATE_INDEX, STATE_MAPPINGS, serverless);
  // Adds fields introduced after the index was created (mappings only grow).
  await client.indices.putMapping({ index: STATE_INDEX, properties: STATE_MAPPINGS.properties });

  let info = await readLogInfo(client);
  if (!info) {
    const cursors = await client.count({
      index: STATE_INDEX,
      query: { term: { type: 'cursor' } },
    });
    if (cursors.count > 0) {
      throw new Error(
        `Index "${EVENTS_INDEX}" is missing but consumer positions exist in "${STATE_INDEX}". ` +
          'Restore both indices or neither; durable pub/sub is disabled on this node.'
      );
    }
    await createEventsIndex(client, serverless);
    info = await requireLogInfo(client);
  }

  if (info.shards !== 1) {
    throw new Error(`Index "${EVENTS_INDEX}" has ${info.shards} shards; exactly 1 is required.`);
  }
  return info;
};
