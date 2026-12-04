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
import { StorageLost } from './indices';

/**
 * Script sources are constants (cached by ES, stable across versions); inputs are params.
 * Cursor and fence writes only raise `seq_no` within one log; nothing moves backwards. Every
 * write sets `require_alias`, so a lost index is never auto-created.
 */
const ADVANCE_CURSOR = `
if (ctx._source.index_uuid != params.index_uuid || params.seq_no <= ctx._source.seq_no) {
  ctx.op = 'noop';
  return;
}
ctx._source.seq_no = params.seq_no;
if (params.touched_at != null) {
  ctx._source.touched_at = params.touched_at;
}`;

const RAISE_FENCE = `
if (params.seq_no <= ctx._source.seq_no) {
  ctx.op = 'noop';
  return;
}
ctx._source.seq_no = params.seq_no;`;

const RETRY_ON_CONFLICT = 3;

export const cursorId = (key: string): string => `cursor:${key}`;
export const fenceId = (uuid: string): string => `fence:${uuid}`;
export const nodeId = (kibanaUuid: string): string => `node:${kibanaUuid}`;

export interface CursorDoc {
  readonly type: 'cursor';
  /** Node scope only: the owning `kibana.uuid`. */
  readonly node?: string;
  readonly index_uuid: string;
  readonly seq_no: number;
  readonly touched_at?: string;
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
  /** Node scope only: wall clock written with the position. */
  readonly touchedAt?: string;
}

/**
 * One idempotent write per cursor at startup: creates it at `seqNo` if absent, otherwise keeps its
 * position. A node-scope cursor is touched by the same write, so its version changes and a racing
 * cleanup delete fails (§13); there is no moment between creating and touching.
 */
export const ensureCursor = async (
  client: ElasticsearchClient,
  { key, uuid, seqNo, node, touchedAt }: CursorPosition
): Promise<void> => {
  const upsert: CursorDoc = {
    type: 'cursor',
    index_uuid: uuid,
    seq_no: seqNo,
    ...(node ? { node, touched_at: touchedAt } : {}),
  };
  await client.update({
    index: STATE_INDEX,
    id: cursorId(key),
    require_alias: true,
    retry_on_conflict: RETRY_ON_CONFLICT,
    // An empty `doc` leaves an existing cluster-scope cursor untouched (a noop).
    doc: node ? { touched_at: touchedAt } : {},
    upsert,
  });
};

/**
 * Writes `touched_at` on this node's node-scope cursors (periodically, regardless of progress).
 * The version changes, so a cleaner that read the old one fails its conditional delete. Rejects
 * if any cursor could not be touched (a missing one was collected or lost).
 */
export const touchCursors = async (
  client: ElasticsearchClient,
  keys: readonly string[],
  now: string
): Promise<void> => {
  if (keys.length === 0) return;
  const response = await client.bulk({
    require_alias: true,
    operations: keys.flatMap((key) => [
      { update: { _index: STATE_INDEX, _id: cursorId(key), retry_on_conflict: RETRY_ON_CONFLICT } },
      { doc: { touched_at: now } },
    ]),
  });
  const failed = response.items.flatMap(({ update }, i) =>
    update?.error ? [`"${keys[i]}" (${update.error.reason ?? update.error.type})`] : []
  );
  if (failed.length > 0) {
    throw new Error(`could not touch ${failed.join(', ')}`);
  }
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
      const message = `Reading "${ids[i]}" failed: ${doc.error.reason}`;
      throw doc.error.type === 'index_not_found_exception'
        ? new StorageLost(message)
        : new Error(message);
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

/** What one cursor write did; `noop`: the cursor was at or above the position, or in another generation. */
export type AdvanceOutcome =
  | { readonly outcome: 'updated' | 'noop' }
  | { readonly outcome: 'failed'; readonly error: string };

/**
 * Raises cursors (a maximum, within the cursor's generation), one bulk item each. Resolves
 * with each item's outcome, in order: a bulk is not one write.
 */
export const advanceCursors = async (
  client: ElasticsearchClient,
  positions: readonly CursorPosition[]
): Promise<AdvanceOutcome[]> => {
  if (positions.length === 0) {
    return [];
  }
  const operations = positions.flatMap(({ key, uuid, seqNo, touchedAt }) => [
    { update: { _index: STATE_INDEX, _id: cursorId(key), retry_on_conflict: RETRY_ON_CONFLICT } },
    {
      script: {
        source: ADVANCE_CURSOR,
        params: { index_uuid: uuid, seq_no: seqNo, touched_at: touchedAt ?? null },
      },
    },
  ]);
  const response = await client.bulk({ operations, require_alias: true });
  return positions.map((_, i): AdvanceOutcome => {
    const item = response.items[i]?.update;
    if (!item) return { outcome: 'failed', error: 'missing response' };
    if (item.error) return { outcome: 'failed', error: item.error.reason ?? item.error.type };
    return { outcome: item.result === 'noop' ? 'noop' : 'updated' };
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
    require_alias: true,
    retry_on_conflict: RETRY_ON_CONFLICT,
    script: { source: RAISE_FENCE, params: { seq_no: seqNo } },
    upsert,
  });
};
