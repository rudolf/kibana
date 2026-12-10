/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { loggerMock } from '@kbn/logging-mocks';
import { expiredPrefix, runCleanup, type CleanupStop } from './cleanup';
import { CLEANUP_PAGE_SIZE, EVENTS_CONCRETE_INDEX, type Clock } from './constants';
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
          _index: EVENTS_CONCRETE_INDEX,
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
    ['before the UUID re-check', 'recheck'],
  ])(
    'deletes nothing of a replacement events index when the log is replaced %s',
    async (_, replacedBefore) => {
      const scripted = setup('oo');
      const { client, store } = scripted;
      // The replacement events index reuses the fixed concrete name with matching id, seq_no and term.
      let replaced = false;
      let getSettingsCalls = 0;
      store.fault = (__, api) => {
        if (api === 'indices.getSettings') getSettingsCalls += 1;
        const hit =
          replacedBefore === 'recheck'
            ? api === 'indices.getSettings' && getSettingsCalls === 2
            : api === replacedBefore;
        if (hit && !replaced) replaceLog(store, 2, OLD);
        replaced ||= hit;
        return undefined;
      };
      await expect(run(scripted)).resolves.toEqual({ deleted: 0, stopped: 'log_replaced' });
      expect(remaining(store)).toEqual([0, 1]);
      expect(store.writes.filter(({ type }) => type === 'delete')).toEqual([]);
      // Every request after the events index was read went to the fixed concrete index.
      const targets = [
        ...client.fleet.globalCheckpoints.mock.calls.map(([{ index }]) => index),
        ...client.fleet.search.mock.calls.map(([args]) => args?.index),
        ...client.bulk.mock.calls.flatMap(([{ operations = [] }]) =>
          operations.map((line) => (line as { delete: { _index: string } }).delete._index)
        ),
      ];
      expect(new Set(targets)).toEqual(new Set([EVENTS_CONCRETE_INDEX]));
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `"${EVENTS_CONCRETE_INDEX}" (u1) it was cleaning is gone or was replaced`
        )
      );
      // The next pass reads the new UUID and fences it before deleting.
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

  it('logs when the events index was replaced while the deletes were applied', async () => {
    const scripted = setup('ooo');
    const { store } = scripted;
    let replaced = false;
    store.fault = (_, api) => {
      // The accepted §13 race: replaced after the UUID re-check, as the bulk delete is sent.
      if (api === 'bulk' && !replaced) {
        replaced = true;
        replaceLog(store, 3, OLD);
      }
      return undefined;
    };
    const result = await run(scripted);
    expect(result.stopped).toBe('log_replaced');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('was replaced while 3 deletes were applied')
    );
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
        // Initial UUID, then per page: checkpoint, search, fence, UUID re-check, deletes, and the
        // UUID read after the deletes.
        expect(calls).toBe(13);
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

    it('never deletes from a replacement index when replaced at any call up to the UUID re-check', async () => {
      const calls = await callsOfACleanRun();
      for (let replacedAt = 1; replacedAt <= calls; replacedAt++) {
        const scripted = setup(AGES);
        const { store } = scripted;
        let skippedBulkWindow = false;
        store.fault = (call, api) => {
          if (call !== replacedAt) return undefined;
          // Replacement between CleanRecheck and bulk delete is the accepted §13 disaster race.
          if (api === 'bulk') {
            skippedBulkWindow = true;
            return undefined;
          }
          replaceLog(store, CLEANUP_PAGE_SIZE + 4, OLD);
          return undefined;
        };
        await run(scripted);
        if (skippedBulkWindow) continue;
        expect(unfencedDeletes(store.writes)).toEqual([]);
        if (replacedAt > 1) {
          // Caught by CleanRecheck: nothing of the new index is fenced or deleted.
          expect(store.fences.has('u2')).toBe(false);
          expect(store.events).toHaveLength(CLEANUP_PAGE_SIZE + 4);
        }
      }
    });
  });
});
