/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { STATE_INDEX } from './constants';
import { statusCode } from './indices';

/**
 * Script sources are constants (cached by ES, stable across versions); inputs are params.
 * Every cursor and fence write only raises `seq_no` within one log.
 */
const ADVANCE_CURSOR = `
if (ctx._source.index_uuid != params.index_uuid || params.seq_no <= ctx._source.seq_no) {
  ctx.op = 'noop';
  return;
}
ctx._source.seq_no = params.seq_no;
if (ctx._source.retry != null && params.seq_no >= ctx._source.retry.head_seq_no) {
  ctx._source.retry = null;
}`;

const RECORD_RETRY = `
if (ctx._source.index_uuid != params.index_uuid || ctx._source.seq_no != params.seq_no) {
  ctx.op = 'noop';
  return;
}
ctx._source.retry = params.retry;`;

const REPLACE_LOG = `
if (ctx._source.index_uuid != params.old_uuid) {
  ctx.op = 'noop';
  return;
}
ctx._source.index_uuid = params.new_uuid;
ctx._source.seq_no = -1;
ctx._source.retry = null;`;

const REWIND_CURSOR = `
if (ctx._source.index_uuid != params.index_uuid || ctx._source.seq_no != params.expected) {
  ctx.op = 'noop';
  return;
}
ctx._source.seq_no = params.seq_no;
ctx._source.retry = null;`;

const RAISE_FENCE = `
if (params.seq_no <= ctx._source.seq_no) {
  ctx.op = 'noop';
  return;
}
ctx._source.seq_no = params.seq_no;`;

const RETRY_ON_CONFLICT = 3;

export const cursorId = (key: string): string => `cursor:${key}`;
export const fenceId = (uuid: string): string => `fence:${uuid}`;
export const nodeId = (instanceId: string): string => `node:${instanceId}`;

export interface CursorDoc {
  readonly type: 'cursor';
  /** Node scope only: the owning `kibana.uuid`. */
  readonly node?: string;
  readonly index_uuid: string;
  readonly seq_no: number;
  readonly retry?: { head_seq_no: number; attempts: number; last_error: string } | null;
}

export interface FenceDoc {
  readonly type: 'fence';
  readonly seq_no: number;
}

/** Position of a cursor in one log. */
export interface CursorPosition {
  readonly key: string;
  /** Node scope only: the owning `kibana.uuid`. */
  readonly node?: string;
  readonly uuid: string;
  readonly seqNo: number;
}

/** Creates a cursor if absent. Resolves `false` if it already existed. */
export const createCursor = async (
  client: ElasticsearchClient,
  { key, uuid, seqNo, node }: CursorPosition
): Promise<boolean> => {
  const document: CursorDoc = {
    type: 'cursor',
    index_uuid: uuid,
    seq_no: seqNo,
    ...(node ? { node } : {}),
  };
  try {
    await client.create({ index: STATE_INDEX, id: cursorId(key), document });
    return true;
  } catch (error) {
    if (statusCode(error) === 409) {
      return false;
    }
    throw error;
  }
};

/**
 * Writes `touched_at` on existing cursors so their `_seq_no` changes: a cleaner that read them
 * before this node's fresh heartbeat then fails its conditional delete (§6 step 6).
 */
export const touchCursors = async (
  client: ElasticsearchClient,
  keys: readonly string[],
  now: string
): Promise<void> => {
  if (keys.length === 0) return;
  await client.bulk({
    operations: keys.flatMap((key) => [
      { update: { _index: STATE_INDEX, _id: cursorId(key), retry_on_conflict: RETRY_ON_CONFLICT } },
      { doc: { touched_at: now } },
    ]),
  });
};

/** Realtime read of cursors and one fence. Missing docs are absent from the maps. */
export const readState = async (
  client: ElasticsearchClient,
  keys: readonly string[],
  uuid: string
): Promise<{ cursors: Map<string, CursorDoc>; fence: number }> => {
  const ids = [fenceId(uuid), ...keys.map(cursorId)];
  const response = await client.mget<CursorDoc | FenceDoc>({ index: STATE_INDEX, ids });
  const cursors = new Map<string, CursorDoc>();
  let fence = -1;
  response.docs.forEach((doc, i) => {
    if ('error' in doc) {
      throw new Error(`Reading "${ids[i]}" failed: ${doc.error.reason}`);
    }
    if (!doc.found || !doc._source) {
      return;
    }
    if (i === 0) {
      fence = doc._source.seq_no;
    } else {
      cursors.set(keys[i - 1], doc._source as CursorDoc);
    }
  });
  return { cursors, fence };
};

/** Realtime read of `fence:<uuid>`; −1 if missing. */
export const readFence = async (client: ElasticsearchClient, uuid: string): Promise<number> => {
  const doc = await client.get<FenceDoc>(
    { index: STATE_INDEX, id: fenceId(uuid) },
    { ignore: [404] }
  );
  return doc.found && doc._source ? doc._source.seq_no : -1;
};

/** Raises cursors (monotonic, same log only). Resolves with the keys whose update failed. */
export const advanceCursors = async (
  client: ElasticsearchClient,
  positions: readonly CursorPosition[]
): Promise<string[]> => {
  if (positions.length === 0) {
    return [];
  }
  const operations = positions.flatMap(({ key, uuid, seqNo }) => [
    { update: { _index: STATE_INDEX, _id: cursorId(key), retry_on_conflict: RETRY_ON_CONFLICT } },
    { script: { source: ADVANCE_CURSOR, params: { index_uuid: uuid, seq_no: seqNo } } },
  ]);
  const response = await client.bulk({ operations });
  return response.items.flatMap((item, i) => (item.update?.error ? [positions[i].key] : []));
};

/** Diagnostics only: records the failing head, written only if the cursor did not move. */
export const recordRetry = async (
  client: ElasticsearchClient,
  { key, uuid, seqNo }: CursorPosition,
  headSeqNo: number,
  attempts: number,
  lastError: string
): Promise<void> => {
  await client.update({
    index: STATE_INDEX,
    id: cursorId(key),
    retry_on_conflict: RETRY_ON_CONFLICT,
    script: {
      source: RECORD_RETRY,
      params: {
        index_uuid: uuid,
        seq_no: seqNo,
        retry: { head_seq_no: headSeqNo, attempts, last_error: lastError.slice(0, 1000) },
      },
    },
  });
};

/** Moves a cursor of a replaced log to the start of the new one. */
export const replaceCursorLog = async (
  client: ElasticsearchClient,
  key: string,
  oldUuid: string,
  newUuid: string
): Promise<void> => {
  await client.update({
    index: STATE_INDEX,
    id: cursorId(key),
    retry_on_conflict: RETRY_ON_CONFLICT,
    script: { source: REPLACE_LOG, params: { old_uuid: oldUuid, new_uuid: newUuid } },
  });
};

/**
 * Moves a cursor back to the checkpoint after the log lost acknowledged writes (the only backward
 * move; seq_nos above the checkpoint will be reused by new events). Compare-and-set on `expected`.
 */
export const rewindCursor = async (
  client: ElasticsearchClient,
  { key, uuid, seqNo }: CursorPosition,
  expected: number
): Promise<void> => {
  await client.update({
    index: STATE_INDEX,
    id: cursorId(key),
    retry_on_conflict: RETRY_ON_CONFLICT,
    script: { source: REWIND_CURSOR, params: { index_uuid: uuid, seq_no: seqNo, expected } },
  });
};

/** Raises `fence:<uuid>`: events of that log at or below may be deleted. */
export const raiseFence = async (
  client: ElasticsearchClient,
  uuid: string,
  seqNo: number
): Promise<void> => {
  const upsert: FenceDoc = { type: 'fence', seq_no: seqNo };
  await client.update({
    index: STATE_INDEX,
    id: fenceId(uuid),
    retry_on_conflict: RETRY_ON_CONFLICT,
    script: { source: RAISE_FENCE, params: { seq_no: seqNo } },
    upsert,
  });
};
