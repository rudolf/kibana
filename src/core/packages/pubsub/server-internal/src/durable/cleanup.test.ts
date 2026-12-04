/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { loggerMock } from '@kbn/logging-mocks';
import { collectAbandonedCursors, expiredPrefix, runCleanup, type CleanupStop } from './cleanup';
import { CLEANUP_PAGE_SIZE, type Clock } from './constants';
import {
  append,
  replaceLog,
  scriptedStore,
  unfencedDeletes,
  type Fault,
  type ScriptedStore,
} from './scripted_store.mock';

const NOW = Date.parse('2026-01-10T00:00:00Z');
const DAY = 24 * 3600_000;
const RETENTION = 7 * DAY;
const clock: Clock = { monotonic: () => 0, wall: () => NOW, random: () => 0.5 };
const iso = (ms: number) => new Date(ms).toISOString();
const OLD = iso(NOW - 8 * DAY);
const YOUNG = iso(NOW);

describe('expiredPrefix', () => {
  const hits = (...acceptedAt: Array<string | undefined>) =>
    acceptedAt.map((at, i) => ({
      _seq_no: i,
      _source: at === undefined ? undefined : { accepted_at: at },
    }));
  it.each<[string, Array<string | undefined>, number]>([
    ['no events', [], 0],
    ['every event is expired', [OLD, OLD, OLD], 3],
    ['no event is expired', [YOUNG, YOUNG], 0],
    ['it ends at the first young event, though older ones follow', [OLD, OLD, YOUNG, OLD], 2],
    ['a young head hides an expired event behind it', [YOUNG, OLD], 0],
    ['an event accepted exactly `retention` ago is kept', [OLD, iso(NOW - RETENTION), OLD], 1],
    ['one a millisecond older is expired', [iso(NOW - RETENTION - 1)], 1],
    ['a future-dated event counts as accepted now', [OLD, iso(NOW + 30 * DAY), OLD], 1],
    ['a future-dated head is not deleted', [iso(NOW + 30 * DAY), OLD], 0],
    ['an unparsable date ends the prefix', [OLD, 'not a date', OLD], 1],
    ['a missing source ends the prefix', [OLD, undefined, OLD], 1],
  ])('%s', (_, acceptedAt, length) => {
    const all = hits(...acceptedAt);
    expect(expiredPrefix(all, NOW, RETENTION)).toEqual(all.slice(0, length));
  });
});

describe('runCleanup', () => {
  const logger = loggerMock.create();
  beforeEach(() => jest.clearAllMocks());

  /** A log of `ages` (`o`ld or `y`oung), e.g. `ooyo`. */
  const setup = (ages: string) => {
    const scripted = scriptedStore();
    for (const age of ages) append(scripted.store, 1, age === 'o' ? OLD : YOUNG);
    return scripted;
  };
  const run = (
    scripted: ReturnType<typeof setup>,
    options: { clock?: Clock; budget?: number } = {}
  ) =>
    runCleanup({
      client: scripted.client,
      logger,
      clock: options.clock ?? clock,
      retention: RETENTION,
      budget: options.budget ?? 1_000,
    });
  const remaining = ({ events }: ScriptedStore) => events.map(({ seqNo }) => seqNo);

  it('raises the fence over the expired prefix before deleting exactly those versions', async () => {
    const scripted = setup('ooyo');
    const { client, store } = scripted;
    await expect(run(scripted)).resolves.toEqual({ deleted: 2, stopped: 'done' });

    expect(store.writes).toEqual([
      { type: 'fence', uuid: 'u1', seqNo: 1 },
      { type: 'delete', uuid: 'u1', seqNo: 0, id: 'e0' },
      { type: 'delete', uuid: 'u1', seqNo: 1, id: 'e1' },
    ]);
    expect(client.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'fence:u1',
        script: expect.objectContaining({ params: { seq_no: 1 } }),
      })
    );
    expect(client.bulk).toHaveBeenCalledWith({
      operations: [0, 1].map((i) => ({
        delete: {
          _index: '.kibana-pubsub-events-g1',
          _id: `e${i}`,
          if_seq_no: i,
          if_primary_term: 1,
        },
      })),
    });
    expect(remaining(store)).toEqual([2, 3]);
  });

  it.each<[CleanupStop, string, string, number]>([
    ['empty', 'nothing was published', '', 0],
    ['nothing_expired', 'the head is young', 'yo', 0],
    ['done', 'the expired prefix ends within the page', 'oooy', 3],
    ['done', 'every event is expired', 'oo', 2],
  ])('stops as %s when %s', async (stopped, _, ages, deleted) => {
    const scripted = setup(ages);
    await expect(run(scripted)).resolves.toEqual({ deleted, stopped });
    expect(unfencedDeletes(scripted.store.writes)).toEqual([]);
  });

  it('continues with the next page while pages are full', async () => {
    const scripted = setup('o'.repeat(CLEANUP_PAGE_SIZE + 3));
    await expect(run(scripted)).resolves.toEqual({
      deleted: CLEANUP_PAGE_SIZE + 3,
      stopped: 'done',
    });
    expect(scripted.client.fleet.search).toHaveBeenCalledTimes(2);
  });

  it('stops at the time budget between pages', async () => {
    const scripted = setup('o'.repeat(CLEANUP_PAGE_SIZE + 3));
    let now = 0;
    const ticking: Clock = { ...clock, monotonic: () => (now += 400) };
    await expect(run(scripted, { clock: ticking, budget: 500 })).resolves.toEqual({
      deleted: CLEANUP_PAGE_SIZE,
      stopped: 'budget',
    });
  });

  it.each<[string, string]>([
    ['before the checkpoint read', 'fleet.globalCheckpoints'],
    ['before the search', 'fleet.search'],
    ['before the fence is raised', 'update'],
    ['after the fence is raised', 'bulk'],
  ])(
    'deletes nothing of a new generation when the log is replaced %s',
    async (_, replacedBefore) => {
      const scripted = setup('oo');
      const { client, store } = scripted;
      // The new generation's events match the old ones in id, sequence number and primary term.
      let replaced = false;
      store.fault = (__, api) => {
        if (api === replacedBefore && !replaced) replaceLog(store, 2, OLD);
        replaced ||= api === replacedBefore;
        return undefined;
      };
      await expect(run(scripted)).resolves.toEqual({ deleted: 0, stopped: 'log_replaced' });
      expect(remaining(store)).toEqual([0, 1]);
      expect(store.writes.filter(({ type }) => type === 'delete')).toEqual([]);
      // Every request after the generation was read went to its concrete index.
      const targets = [
        ...client.fleet.globalCheckpoints.mock.calls.map(([{ index }]) => index),
        ...client.fleet.search.mock.calls.map(([args]) => args?.index),
        ...client.bulk.mock.calls.flatMap(([{ operations = [] }]) =>
          operations.map((line) => (line as { delete: { _index: string } }).delete._index)
        ),
      ];
      expect(new Set(targets)).toEqual(new Set(['.kibana-pubsub-events-g1']));
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('".kibana-pubsub-events-g1" (u1) it was cleaning is gone')
      );
      // The next pass is bound to the new generation and fences it before deleting.
      store.fault = () => undefined;
      await expect(run(scripted)).resolves.toEqual({ deleted: 2, stopped: 'done' });
      expect(unfencedDeletes(store.writes)).toEqual([]);
    }
  );

  it('stops without searching again when deletes fail, leaving them to the next pass', async () => {
    const scripted = setup('o'.repeat(CLEANUP_PAGE_SIZE + 3));
    const { client, store } = scripted;
    store.fault = (_, api) => (api === 'bulk' ? 'reject' : undefined);
    await expect(run(scripted)).resolves.toEqual({ deleted: 0, stopped: 'deletes_failed' });
    expect(client.fleet.search).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      `Pubsub cleanup could not delete ${CLEANUP_PAGE_SIZE} events: rejected`
    );
    store.fault = () => undefined;
    await expect(run(scripted)).resolves.toEqual({
      deleted: CLEANUP_PAGE_SIZE + 3,
      stopped: 'done',
    });
  });

  it('does not count or report events another cleaner deleted first', async () => {
    const scripted = setup('ooo');
    const { store } = scripted;
    store.fault = (_, api) => {
      if (api === 'bulk') store.events = store.events.filter(({ seqNo }) => seqNo !== 1);
      return undefined;
    };
    await expect(run(scripted)).resolves.toEqual({ deleted: 2, stopped: 'done' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails on a partial search rather than fencing what it saw', async () => {
    const scripted = setup('oo');
    scripted.client.fleet.search.mockResolvedValueOnce({
      timed_out: false,
      _shards: { failed: 1 },
      hits: { hits: [] },
    } as never);
    await expect(run(scripted)).rejects.toThrow('cleanup search failed');
    expect(scripted.store.writes).toEqual([]);
  });

  describe('crash points', () => {
    /** Two full passes of the loop, then a young event that must survive. */
    const AGES = `${'o'.repeat(CLEANUP_PAGE_SIZE + 2)}yo`;
    const SURVIVORS = [CLEANUP_PAGE_SIZE + 2, CLEANUP_PAGE_SIZE + 3];

    const callsOfACleanRun = async () => {
      const scripted = setup(AGES);
      await run(scripted);
      return scripted.store.calls;
    };

    it.each<Fault>(['before', 'after'])(
      'never deletes without an earlier fence, whichever call fails %s its effect',
      async (when) => {
        const calls = await callsOfACleanRun();
        // The generation, then per page: checkpoint, search, fence, deletes.
        expect(calls).toBe(9);
        for (let failing = 1; failing <= calls; failing++) {
          const scripted = setup(AGES);
          const { store } = scripted;
          store.fault = (call) => (call === failing ? when : undefined);
          await expect(run(scripted)).rejects.toThrow('injected failure');
          expect(unfencedDeletes(store.writes)).toEqual([]);
          // Only expired events before the first young one are ever deleted.
          expect(remaining(store)).toEqual(expect.arrayContaining(SURVIVORS));

          // The next pass finishes the job from wherever the failed one stopped.
          store.fault = () => undefined;
          const { stopped } = await run(scripted);
          expect(['done', 'nothing_expired']).toContain(stopped);
          expect(unfencedDeletes(store.writes)).toEqual([]);
          expect(remaining(store)).toEqual(SURVIVORS);
          expect(store.fences.get('u1')).toBe(CLEANUP_PAGE_SIZE + 1);
        }
      }
    );

    it('never deletes from a log it did not fence, whenever the events index is replaced', async () => {
      const calls = await callsOfACleanRun();
      for (let replacedAt = 1; replacedAt <= calls; replacedAt++) {
        const scripted = setup(AGES);
        const { store } = scripted;
        store.fault = (call) => {
          // A new generation holding the same events: same ids, sequence numbers and term.
          if (call === replacedAt) replaceLog(store, CLEANUP_PAGE_SIZE + 4, OLD);
          return undefined;
        };
        await run(scripted);
        expect(unfencedDeletes(store.writes)).toEqual([]);
        if (replacedAt > 1) {
          // Bound to the first generation: nothing of the new one is fenced or deleted.
          expect(store.fences.has('u2')).toBe(false);
          expect(store.events).toHaveLength(CLEANUP_PAGE_SIZE + 4);
        }
      }
    });
  });
});

describe('collectAbandonedCursors', () => {
  it('deletes node-scope cursors not touched within retention, conditionally on the version read', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.search.mockResolvedValue({
      hits: {
        hits: [
          { _id: 'cursor:p.c:orders:a', _seq_no: 10, _primary_term: 1 },
          { _id: 'cursor:p.c:orders:b', _seq_no: 11, _primary_term: 1 },
        ],
      },
    } as never);
    client.bulk.mockResolvedValue({
      items: [
        { delete: { status: 200, result: 'deleted' } },
        { delete: { status: 409, error: { type: 'conflict' } } },
        { delete: { status: 404, result: 'not_found' } },
      ],
    } as never);

    await expect(
      collectAbandonedCursors({ client, logger: loggerMock.create(), clock, retention: 7 * DAY })
    ).resolves.toBe(1);
    expect(client.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: {
          bool: {
            filter: [
              { term: { type: 'cursor' } },
              { exists: { field: 'node' } },
              { range: { touched_at: { lt: iso(NOW - 7 * DAY) } } },
            ],
          },
        },
      })
    );
    expect(client.bulk).toHaveBeenCalledWith({
      operations: [10, 11].map((seqNo, i) => ({
        delete: {
          _index: '.kibana-pubsub-state',
          _id: `cursor:p.c:orders:${i === 0 ? 'a' : 'b'}`,
          if_seq_no: seqNo,
          if_primary_term: 1,
        },
      })),
    });
  });

  it('does nothing when every node-scope cursor is fresh', async () => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    client.search.mockResolvedValue({ hits: { hits: [] } } as never);
    await expect(
      collectAbandonedCursors({ client, logger: loggerMock.create(), clock, retention: DAY })
    ).resolves.toBe(0);
    expect(client.bulk).not.toHaveBeenCalled();
  });
});
