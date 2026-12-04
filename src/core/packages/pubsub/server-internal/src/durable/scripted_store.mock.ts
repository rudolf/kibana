/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { EVENTS_INDEX } from './constants';
import type { StoredEvent } from './event_store';

/** A durable effect on the scripted store, in the order it happened. */
export type StoreWrite =
  | { readonly type: 'fence'; readonly uuid: string; readonly seqNo: number }
  /** An event deleted from the log `uuid`. */
  | { readonly type: 'delete'; readonly uuid: string; readonly seqNo: number; readonly id: string }
  | { readonly type: 'cursor'; readonly id: string; readonly seqNo: number };

/** What to do with a client call: fail it before or after its effect, or let it through. */
export type Fault = 'before' | 'after' | 'reject' | undefined;

export interface ScriptedStore {
  /** The current generation of the log: its `uuid`, and its concrete index name. */
  uuid: string;
  index: string;
  primaryTerm: number;
  checkpoint: number;
  events: StoredEvent[];
  readonly fences: Map<string, number>;
  readonly cursors: Map<string, number>;
  readonly writes: StoreWrite[];
  /** Client calls so far. */
  calls: number;
  /**
   * Consulted on every client call, numbered from 1: `before` and `after` throw around the
   * call's effect (a crash, or an ambiguous write), `reject` makes every item of a bulk fail.
   */
  fault: (call: number, api: string) => Fault;
}

/**
 * The part of Elasticsearch that cleanup and cursor writes touch, in memory: one events log with
 * its identity and checkpoint, fences, cursors, and a record of every write.
 */
export const scriptedStore = (onWrite: (write: StoreWrite) => void = () => {}) => {
  const store: ScriptedStore = {
    uuid: 'u1',
    index: `${EVENTS_INDEX}-g1`,
    primaryTerm: 1,
    checkpoint: -1,
    events: [],
    fences: new Map(),
    cursors: new Map(),
    writes: [],
    calls: 0,
    fault: () => undefined,
  };
  const record = (write: StoreWrite) => {
    store.writes.push(write);
    onWrite(write);
  };
  const call =
    <A, R>(api: string, effect: (args: A, fault: Fault) => R) =>
    async (args: A): Promise<R> => {
      const fault = store.fault(++store.calls, api);
      if (fault === 'before') throw new Error(`injected failure before ${api}`);
      const response = effect(args, fault);
      if (fault === 'after') throw new Error(`injected failure after ${api}`);
      return response;
    };

  const client = elasticsearchClientMock.createElasticsearchClient();
  client.indices.getSettings.mockImplementation(
    call('indices.getSettings', () => ({
      [store.index]: {
        settings: { 'index.uuid': store.uuid, 'index.number_of_shards': '1' },
      },
    })) as never
  );
  const missing = { type: 'index_not_found_exception', reason: 'no such index' };
  /** A request reaches the current generation by the alias or by its own concrete name only. */
  const resolve = ({ index }: { index: string }): void => {
    if (index === EVENTS_INDEX || index === store.index) return;
    throw Object.assign(new Error(missing.reason), {
      meta: { statusCode: 404, body: { error: missing } },
    });
  };
  client.fleet.globalCheckpoints.mockImplementation(
    call('fleet.globalCheckpoints', (args: { index: string }) => {
      resolve(args);
      return { global_checkpoints: [store.checkpoint], timed_out: false };
    }) as never
  );
  client.fleet.search.mockImplementation(
    call('fleet.search', ({ size, index }: { size: number; index: string }) => ({
      resolved: resolve({ index }),
      timed_out: false,
      _shards: { failed: 0 },
      hits: {
        hits: store.events
          .filter(({ seqNo }) => seqNo <= store.checkpoint)
          .slice(0, size)
          .map(({ id, seqNo, acceptedAt }) => ({
            _id: id,
            _seq_no: seqNo,
            _primary_term: store.primaryTerm,
            _source: { accepted_at: acceptedAt },
          })),
      },
    })) as never
  );
  // The only single-document update is the fence script.
  client.update.mockImplementation(
    call('update', ({ id, script }: { id: string; script: { params: { seq_no: number } } }) => {
      const uuid = id.slice('fence:'.length);
      const seqNo = Math.max(store.fences.get(uuid) ?? -1, script.params.seq_no);
      store.fences.set(uuid, seqNo);
      record({ type: 'fence', uuid, seqNo });
      return { result: 'updated' };
    }) as never
  );

  interface BulkLine {
    delete?: { _index: string; _id: string; if_seq_no: number; if_primary_term: number };
    update?: { _id: string };
    script?: { params: { seq_no: number } };
  }
  client.bulk.mockImplementation(
    call('bulk', ({ operations }: { operations: BulkLine[] }, fault) => {
      const items: object[] = [];
      operations.forEach((line, i) => {
        if (line.delete) {
          const { _index, _id: id, if_seq_no: seqNo, if_primary_term: term } = line.delete;
          const found = store.events.find((event) => event.id === id);
          if (_index !== EVENTS_INDEX && _index !== store.index) {
            items.push({ delete: { status: 404, error: missing } });
          } else if (fault === 'reject') {
            const error = { type: 'es_rejected_execution_exception', reason: 'rejected' };
            items.push({ delete: { status: 429, error } });
          } else if (!found) {
            items.push({ delete: { status: 404, result: 'not_found' } });
          } else if (found.seqNo !== seqNo || store.primaryTerm !== term) {
            const error = { type: 'version_conflict_engine_exception', reason: 'conflict' };
            items.push({ delete: { status: 409, error } });
          } else {
            store.events = store.events.filter((event) => event !== found);
            record({ type: 'delete', uuid: store.uuid, seqNo, id });
            items.push({ delete: { status: 200, result: 'deleted' } });
          }
        } else if (line.update) {
          const id = line.update._id.slice('cursor:'.length);
          const seqNo = operations[i + 1].script?.params.seq_no ?? -1;
          if (fault === 'reject') {
            const error = { type: 'es_rejected_execution_exception', reason: 'rejected' };
            items.push({ update: { status: 429, error } });
          } else if (seqNo > (store.cursors.get(id) ?? -1)) {
            store.cursors.set(id, seqNo);
            record({ type: 'cursor', id, seqNo });
            items.push({ update: { status: 200, result: 'updated' } });
          } else {
            items.push({ update: { status: 200, result: 'noop' } });
          }
        }
      });
      return { items };
    }) as never
  );
  return { store, client };
};

/**
 * Replaces the log with a new generation holding `count` events. They reuse the ids, sequence
 * numbers and primary term of the old generation's first events: only the index tells them apart.
 */
export const replaceLog = (store: ScriptedStore, count: number, acceptedAt: string): void => {
  const generation = Number(store.uuid.slice(1)) + 1;
  store.uuid = `u${generation}`;
  store.index = `${EVENTS_INDEX}-g${generation}`;
  store.events = [];
  store.checkpoint = -1;
  append(store, count, acceptedAt);
};

/** Appends `count` events accepted at `acceptedAt` to the log and advances the checkpoint. */
export const append = (
  store: ScriptedStore,
  count: number,
  acceptedAt: string,
  topic = 'orders'
): void => {
  for (let i = 0; i < count; i++) {
    const seqNo = ++store.checkpoint;
    const id = `e${seqNo}`;
    store.events.push({ seqNo, topic, publisher: 'p', id, acceptedAt, serializedData: '{}' });
  }
};

/** Deletes not covered by an earlier fence at or above them for the same log. */
export const unfencedDeletes = (writes: readonly StoreWrite[]): StoreWrite[] => {
  const fences = new Map<string, number>();
  return writes.filter((write) => {
    if (write.type === 'fence') {
      fences.set(write.uuid, Math.max(fences.get(write.uuid) ?? -1, write.seqNo));
    }
    return write.type === 'delete' && (fences.get(write.uuid) ?? -1) < write.seqNo;
  });
};
