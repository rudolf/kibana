/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { DEFAULT_TIMINGS } from './constants';
import type { StoredEvent } from './event_store';
import type { KeyRecord, LoopConfig, Reads } from './loop_model';
import { initialRecord } from './loop_rules';
import type { CursorDoc } from './state_store';

/** Fixtures shared by the consumption machine's tests. */
export const timings = DEFAULT_TIMINGS;
/** A cluster-scope key and a node-scope key on topic `orders`. */
export const C = 'p.c:orders';
export const N = 'p.n:orders';
export const config: LoopConfig = {
  keys: new Map([
    [C, { id: C, topic: 'orders', cluster: true }],
    [N, { id: N, topic: 'orders', cluster: false }],
  ]),
  timings,
};
export const OWNED: ReadonlySet<string> = new Set([C]);
export const NONE: ReadonlySet<string> = new Set();

export const record = (overrides: Partial<KeyRecord> = {}): KeyRecord => ({
  ...initialRecord(0),
  ...overrides,
});
export const scanAt = (position: number, generation = 'u1') => ({ generation, position });

export const event = (seqNo: number, topic = 'orders'): StoredEvent => ({
  seqNo,
  topic,
  publisher: 'p',
  id: `e${seqNo}`,
  acceptedAt: '2026-01-01T00:00:00Z',
  serializedData: `{"n":${seqNo}}`,
});
export const cursor = (seqNo: number, uuid = 'u1'): CursorDoc => ({
  type: 'cursor',
  index_uuid: uuid,
  seq_no: seqNo,
});
export const reads = (overrides: Partial<Reads> = {}): Reads => ({
  checkpoint: 10,
  generation: 'u1',
  // Only the cluster-scope key has a cursor.
  cursors: new Map([[C, cursor(4)]]),
  retentionFence: -1,
  ...overrides,
});
