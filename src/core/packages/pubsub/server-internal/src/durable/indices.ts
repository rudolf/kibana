/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { randomBytes } from 'crypto';
import type { errors as EsErrors } from '@elastic/elasticsearch';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { isRetryableEsClientError } from '@kbn/core-elasticsearch-server-utils';
import type { Sleep } from '@kbn/core-base-server-internal';
import type {
  IndicesIndexSettings,
  MappingTypeMapping,
} from '@elastic/elasticsearch/lib/api/types';
import {
  errorMessage,
  EVENTS_INDEX,
  LONG_POLL_MARGIN,
  REFRESH_INTERVAL,
  STATE_INDEX,
} from './constants';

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

/**
 * A generation of the log (`DurableLog.tla`: log): the one index behind the events alias. Its
 * `uuid` names it in cursors and fences; its concrete `index` name is never used again by a
 * later generation, so a request sent to that name cannot reach another generation.
 */
export interface Generation {
  readonly uuid: string;
  readonly index: string;
  readonly shards: number;
}

/**
 * The events or state index is gone, or its alias is not ours: a disaster for an operator
 * (§13), not a transient failure.
 */
export class StorageLost extends Error {}

/** HTTP status of an Elasticsearch client error, if any. */
export const statusCode = (error: unknown): number | undefined =>
  (error as { meta?: { statusCode?: number } } | undefined)?.meta?.statusCode;

const errorBody = (error: unknown): { type?: string; reason?: string } | undefined =>
  (error as { meta?: { body?: { error?: { type?: string; reason?: string } } } } | undefined)?.meta
    ?.body?.error;
const errorType = (error: unknown): string | undefined => errorBody(error)?.type;

/** Whether a request failed because its index (or alias) does not exist. */
export const indexMissing = (error: unknown): boolean =>
  error instanceof StorageLost ||
  (statusCode(error) === 404 && errorType(error) === 'index_not_found_exception');

const settings = (serverless: boolean): IndicesIndexSettings =>
  serverless
    ? { hidden: true }
    : {
        hidden: true,
        number_of_shards: 1,
        auto_expand_replicas: '0-1',
        refresh_interval: `${REFRESH_INTERVAL}ms`,
      };

/** A concrete index name for a new generation: never the name of an earlier one. */
const newIndexName = (alias: string): string => `${alias}-${randomBytes(6).toString('hex')}`;

/**
 * Creates a concrete index together with its alias, in one cluster-state update. The alias
 * names it as its write index, and an alias has at most one: of concurrent creators exactly one
 * succeeds and the others create nothing, which is success here.
 */
const createWithAlias = async (
  client: ElasticsearchClient,
  alias: string,
  mappings: MappingTypeMapping,
  serverless: boolean
): Promise<void> => {
  try {
    await client.indices.create({
      index: newIndexName(alias),
      aliases: { [alias]: { is_hidden: true, is_write_index: true } },
      mappings,
      settings: settings(serverless),
    });
  } catch (error) {
    const lostRace =
      errorType(error) === 'illegal_state_exception' &&
      /more than one write index/.test(errorBody(error)?.reason ?? '');
    if (!lostRace) {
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

/**
 * Reads the current generation behind the events alias. Throws `StorageLost` if there is none,
 * or if the alias resolves to several indices: then there is no single log to read.
 */
export const readGeneration = async (client: ElasticsearchClient): Promise<Generation> => {
  let response;
  try {
    response = await client.indices.getSettings({
      index: EVENTS_INDEX,
      name: ['index.uuid', 'index.number_of_shards'],
      flat_settings: true,
    });
  } catch (error) {
    if (statusCode(error) === 404) {
      throw new StorageLost(`index "${EVENTS_INDEX}" is missing`);
    }
    throw error;
  }
  const entries = Object.entries(response);
  if (entries.length !== 1) {
    const names = entries.map(([index]) => index).join(', ');
    throw new StorageLost(`"${EVENTS_INDEX}" must resolve to exactly one index, not to ${names}`);
  }
  const [[index, { settings: found }]] = entries;
  const flat = (found ?? {}) as Record<string, unknown>;
  return {
    uuid: String(flat['index.uuid']),
    index,
    shards: Number(flat['index.number_of_shards']),
  };
};

export type StorageOutcome =
  | { readonly type: 'ready'; readonly uuid: string }
  /**
   * Lost, foreign or misshapen storage, for an operator to repair: one index without the other,
   * an alias that is not one log, a wrong shard count. Never retried.
   */
  | { readonly type: 'unusable'; readonly reason: string }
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
        return {
          type: 'unusable',
          reason:
            `Pubsub storage is incomplete (events: ${events}, state: ${state}). ` +
            `Restore both "${EVENTS_INDEX}" and "${STATE_INDEX}" or delete both`,
        };
      }
      await sleep(POLL_INTERVAL, signal);
      waited += POLL_INTERVAL;
    }
    if (!(await waitUntilReadable(client))) {
      return { type: 'retryable', error: `pubsub indices are not readable after ${READY_TIMEOUT}` };
    }
    const { uuid, shards } = await readGeneration(client);
    if (shards === 1) return { type: 'ready', uuid };
    const reason = `Index "${EVENTS_INDEX}" has ${shards} shards; exactly 1 is required`;
    return { type: 'unusable', reason };
  } catch (error) {
    if (error instanceof StorageLost) return { type: 'unusable', reason: error.message };
    return retryableOutcome(error);
  }
};

/**
 * Reads the global checkpoint (−1 when empty) of the current generation, or of the generation
 * with the concrete `index` name. With `after`, a long-poll that resolves once the checkpoint
 * moves past it or the timeout passes.
 */
export const readCheckpoint = async (
  client: ElasticsearchClient,
  {
    index = EVENTS_INDEX,
    poll,
  }: {
    readonly index?: string;
    readonly poll?: {
      readonly after: number;
      readonly timeout: number;
      readonly signal: AbortSignal;
    };
  } = {}
): Promise<number> => {
  const response = poll
    ? await client.fleet.globalCheckpoints(
        { index, wait_for_advance: true, checkpoints: [poll.after], timeout: `${poll.timeout}ms` },
        // The request outlasts the poll whatever `elasticsearch.requestTimeout` is set to.
        { signal: poll.signal, requestTimeout: poll.timeout + LONG_POLL_MARGIN }
      )
    : await client.fleet.globalCheckpoints({ index, checkpoints: [] });
  return response.global_checkpoints[0];
};
