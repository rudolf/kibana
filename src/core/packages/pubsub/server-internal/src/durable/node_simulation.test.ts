/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { run, type Step } from '@kbn/core-base-server-internal';
import { loggerMock } from '@kbn/logging-mocks';
import { runCleanup } from './cleanup';
import { PAGE_SIZE } from './constants';
import { submitPositions } from './consumption/actions/commit';
import {
  deliver,
  deliverLimits,
  type DeliveryHandler,
  type KeySpec,
} from './consumption/actions/deliver';
import { initialRecord, planCommit, readableIds } from './consumption/consumer';
import { assertInvariants } from './consumption/invariants';
import { withFacts, type ConsumptionIO } from './consumption/io';
import { consumptionMachine } from './consumption/machine';
import type { ConsumerRecord, ConsumptionEvent, ConsumptionState } from './consumption/state';
import { C, config, N, timings } from './consumption/test_helpers';
import { settlements } from './invoke';
import { scheduler } from './scheduler_test_helpers';
import { append, scriptedStore } from './scripted_store.mock';
import { WakeSignal } from './wake_signal';

const WALL = Date.parse('2026-01-10T00:00:00Z');
const DAY = 24 * 3600_000;
const RETENTION = 7 * DAY;

/**
 * A whole node on virtual time: the real consumption machine, DELIVER, wake signal, rules and
 * retention cleanup, with ES scripted in memory (log, cursors, fence, checkpoint, injected search
 * failures).
 */
const simulate = ({ maxConcurrentHandlers = 5 } = {}) => {
  const time = scheduler();
  const trace: string[] = [];
  const { store, client } = scriptedStore((write) => {
    if (write.type === 'cursor') trace.push(`write ${write.id}@${write.seqNo}`);
  });
  // The cluster-scope key has a cursor; the node-scope key starts at the same position, in memory.
  store.cursors.set(C, 4);
  const es = Object.assign(store, {
    failSearches: 0,
    onSearch: undefined as (() => Promise<void> | void) | undefined,
  });
  const fence = () => es.fences.get(es.uuid) ?? -1;
  let owned: ReadonlySet<string> = new Set([C]);
  const handlers = new Map<string, DeliveryHandler>();
  const stop = new AbortController();
  const abandon = new AbortController();
  const wake = new WakeSignal();
  const abandoned = settlements(() => wake.wake());
  const logger = loggerMock.create();
  logger.error.mockImplementation((message) => void trace.push(`log ${String(message)}`));

  const spec = (key: string, scope: 'cluster' | 'node'): KeySpec => ({
    key,
    scope,
    topic: 'orders',
    consumer: key,
    handler: (event, context) => handlers.get(key)?.(event, context),
    onHistoryLost: async () => void trace.push(`hook ${key}`),
  });
  const specs = new Map([
    [C, spec(C, 'cluster')],
    [N, spec(N, 'node')],
  ]);
  const guard = withFacts(stop.signal, () => 0.5);
  const io: ConsumptionIO = {
    wait: (pause, idle) =>
      guard(async () => {
        await time.sleep(pause, stop.signal);
        if (idle > 0) await wake.wait(idle, time.sleep, stop.signal);
        return { type: 'woken' } as const;
      }),
    read: (keys) =>
      guard(async () => {
        const settled = abandoned.settled(keys.keys());
        const at = time.now();
        const ids = readableIds(keys, config, owned, settled, at);
        const facts = { type: 'read', admitted: owned, settled, at } as const;
        if (ids.length === 0) return facts;
        const cursors = new Map(
          ids
            .filter((id) => config.keys.get(id)?.cluster)
            .map((id) => [
              id,
              { type: 'cursor' as const, index_uuid: 'u1', seq_no: es.cursors.get(id) ?? -1 },
            ])
        );
        const { checkpoint, uuid: indexUuid } = es;
        return { ...facts, reads: { checkpoint, indexUuid, cursors } };
      }),
    search: ({ checkpoint, indexUuid }, groups) =>
      guard(async () => {
        if (es.failSearches > 0) {
          es.failSearches -= 1;
          throw new Error('search failed');
        }
        await es.onSearch?.();
        if (es.uuid !== indexUuid) return { type: 'index_replaced' } as const;
        const items = groups.map(({ from }) => ({
          ok: true as const,
          events: es.events
            .filter(({ seqNo }) => seqNo > from && seqNo <= checkpoint)
            .slice(0, PAGE_SIZE),
        }));
        return { type: 'searched', items, retentionFence: fence() } as const;
      }),
    deliver: (work) =>
      guard(async () => ({
        type: 'delivered' as const,
        ...(await deliver(
          {
            logger,
            specs,
            maxConcurrentHandlers,
            ...deliverLimits(timings),
            now: time.now,
            sleep: time.sleep,
            admitted: (id) => id === N || owned.has(id),
            stop: stop.signal,
            abandon: abandon.signal,
            onHung: abandoned.track,
          },
          work
        )),
      })),
    commit: (keys, final) =>
      guard(async () => {
        // The real planning and write path, against the scripted store.
        const candidates = planCommit(keys, config, time.now(), final);
        const writes = await submitPositions(client, candidates);
        for (const { id, position, outcome } of writes) {
          if (outcome === 'updated') trace.push(`commit ${id}@${position} at ${time.now()}`);
        }
        return { type: 'committed', writes, duration: 0 } as const;
      }),
  };

  const keys = new Map([
    [C, initialRecord(0)],
    [N, initialRecord(0, { indexUuid: 'u1', position: 4 })],
  ]);
  const steps: Array<Step<ConsumptionState, readonly ConsumptionEvent[] | { type: 'initial' }>> =
    [];
  const done = (async () => {
    let previous: ConsumptionState | undefined;
    for await (const step of run(consumptionMachine(io, config, keys), time)) {
      // Inv, and Inv ∧ Next ⇒ Inv′, on every step the real machine takes.
      assertInvariants(config, step.state, previous);
      previous = step.state;
      steps.push(step);
    }
  })();
  const latest = () => steps[steps.length - 1].state;
  return {
    time,
    trace,
    es,
    handlers,
    logger,
    steps,
    key: (id: string): ConsumerRecord | undefined => latest().consumers.get(id),
    phase: () => latest().controlState,
    setOwned: (ids: string[]) => (owned = new Set(ids)),
    /** Publishes `count` events accepted `age` ms ago. */
    publish: (count = 1, age = 0) => {
      append(es, count, new Date(WALL + time.now() - age).toISOString());
      wake.wake();
    },
    /** One pass of the real retention cleanup against the same store. */
    cleanup: () =>
      runCleanup({
        client,
        logger,
        clock: { monotonic: time.now, wall: () => WALL + time.now(), random: () => 0.5 },
        retention: RETENTION,
        budget: timings.cleanupBudget,
      }),
    wake: () => wake.wake(),
    stop: async () => {
      stop.abort();
      void time.sleep(timings.shutdownGrace).then(() => abandon.abort());
      await time.run(done);
    },
  };
};

/** A handler recording `<key> <event>#<attempt> at <time>`, taking `ms` of virtual time. */
const recording =
  (sim: ReturnType<typeof simulate>, key: string, ms = 0): DeliveryHandler =>
  async (event, { attempt }) => {
    sim.trace.push(`${key} ${event.id}#${attempt} at ${sim.time.now()}`);
    if (ms > 0) await sim.time.sleep(ms);
  };

const handled = (trace: readonly string[], key: string) =>
  trace.filter((line) => line.startsWith(`${key} `));

describe('node simulation', () => {
  /** Starts at checkpoint 4, with the cursor and the node-scope position there. */
  const start = async (options?: { maxConcurrentHandlers?: number }) => {
    const sim = simulate(options);
    sim.es.checkpoint = 4;
    sim.handlers.set(C, recording(sim, C));
    sim.handlers.set(N, recording(sim, N));
    await sim.time.advance(0);
    return sim;
  };

  it('commits a burst for cluster scope right after DELIVER; node scope writes nothing, ever', async () => {
    const sim = await start();
    sim.publish(3);
    await sim.time.advance(timings.minCycleInterval + 100);
    expect(handled(sim.trace, C)).toHaveLength(3);
    expect(handled(sim.trace, N)).toHaveLength(3);
    expect(sim.es.cursors.get(C)).toBe(7);
    // The commit is the step right after DELIVER, at the same virtual time.
    const deliverAt = sim.trace.find((l) => l.startsWith(`${C} e7`))?.split(' at ')[1];
    expect(sim.trace).toContain(`commit ${C}@7 at ${deliverAt}`);
    // The node-scope key moved on in memory only: not lazily, and not at shutdown either.
    expect(sim.key(N)?.scan).toEqual({ indexUuid: 'u1', position: 7 });
    await sim.time.advance(timings.lazyPersistInterval);
    await sim.stop();
    expect([...sim.es.cursors.keys()]).toEqual([C]);
    expect(sim.es.writes.filter(({ type }) => type === 'cursor')).toEqual([
      { type: 'cursor', id: C, seqNo: 7 },
    ]);
  });

  it('starts a node-scope key at the position it is given, not at the head of the log', async () => {
    const sim = simulate();
    // Three events were stored before this node started at checkpoint 4: e2, e3, e4.
    sim.es.checkpoint = 1;
    sim.publish(3);
    sim.handlers.set(N, recording(sim, N));
    sim.publish(1);
    await sim.time.advance(timings.minCycleInterval);
    expect(handled(sim.trace, N).map((l) => l.split(' ')[1])).toEqual(['e5#1']);
    await sim.stop();
  });

  it('retries a failing node-scope head in memory, then moves on', async () => {
    const sim = await start();
    let fail = true;
    sim.handlers.set(N, (event, { attempt }) => {
      sim.trace.push(`${N} ${event.id}#${attempt}`);
      if (event.id === 'e5' && fail) throw new Error('boom');
    });
    sim.publish(2);
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.key(N)).toMatchObject({ status: { type: 'BACKOFF' }, scan: { position: 4 } });
    fail = false;
    await sim.time.advance(timings.retryBase + timings.minCycleInterval);
    expect(handled(sim.trace, N)).toEqual([`${N} e5#1`, `${N} e5#2`, `${N} e6#1`]);
    expect(sim.key(N)).toMatchObject({ status: { type: 'READY' }, scan: { position: 6 } });
    await sim.stop();
  });

  it('a node-scope key behind the fence calls onHistoryLost and continues after it, writing nothing', async () => {
    const sim = await start();
    sim.handlers.delete(C);
    sim.setOwned([]);
    // The node-scope head keeps failing while retention passes its events.
    let fail = true;
    sim.handlers.set(N, (event, { attempt }) => {
      sim.trace.push(`${N} ${event.id}#${attempt}`);
      if (fail) throw new Error('poison');
    });
    sim.publish(2, RETENTION + DAY); // 5, 6: older than retention
    await sim.time.advance(timings.minCycleInterval);
    expect(await sim.cleanup()).toEqual({ deleted: 2, stopped: 'done' });
    sim.publish(1); // 7
    fail = false;
    await sim.time.advance(timings.retryCap);
    const mine = sim.trace.filter((l) => l.includes(N));
    expect(mine).toEqual([
      `${N} e5#1`,
      `hook ${N}`,
      expect.stringMatching(/^log .*lost events 5..6 to retention/),
      `${N} e7#1`,
    ]);
    expect(sim.key(N)?.scan).toEqual({ indexUuid: 'u1', position: 7 });
    await sim.stop();
    expect(sim.es.writes.filter(({ type }) => type === 'cursor')).toEqual([]);
  });

  it('stops a node-scope key when the events index is replaced: its position is of the old index UUID', async () => {
    const sim = await start();
    sim.es.uuid = 'u2';
    sim.publish();
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.key(N)).toMatchObject({ status: { type: 'STOPPED' }, scan: undefined });
    expect(handled(sim.trace, N)).toEqual([]);
    await sim.stop();
  });

  it('frees the slot of a timed-out handler; the key stays HUNG until it settles, then retries the head', async () => {
    const sim = await start({ maxConcurrentHandlers: 1 });
    let release: () => void = () => {};
    sim.handlers.set(C, (event, { attempt }) => {
      sim.trace.push(`${C} ${event.id}#${attempt} at ${sim.time.now()}`);
      if (event.id === 'e5' && attempt === 1)
        return new Promise<void>((resolve) => (release = resolve)); // ignores abort
    });
    sim.publish();
    await sim.time.advance(timings.handlerTimeout + 2 * timings.minCycleInterval);
    expect(sim.key(C)?.status).toMatchObject({ type: 'HUNG' });
    // Option A: N waited for C's timeout (one handlerTimeout of head-of-line delay), not longer.
    expect(handled(sim.trace, N)).toEqual([
      `${N} e5#1 at ${timings.minCycleInterval * 2 + timings.handlerTimeout}`,
    ]);
    sim.publish();
    await sim.time.advance(timings.retryCap);
    expect(handled(sim.trace, C)).toEqual([expect.stringMatching(/e5#1 at 1000$/)]);
    expect(handled(sim.trace, N)).toHaveLength(2);
    release();
    await sim.time.advance(timings.retryCap + timings.minCycleInterval);
    expect(handled(sim.trace, C).slice(1)).toEqual([
      expect.stringMatching(/e5#2/),
      expect.stringMatching(/e6#1/),
    ]);
    expect(sim.es.cursors.get(C)).toBe(6);
    await sim.stop();
  });

  it('consumer already behind: loss is detected after the search, reported, saved, and continues from the fence', async () => {
    const sim = await start();
    sim.publish(2, RETENTION + DAY); // 5, 6: older than retention
    sim.publish(2); // 7, 8
    // Cleanup fences and deletes the expired events before this node has read them.
    expect(await sim.cleanup()).toEqual({ deleted: 2, stopped: 'done' });
    expect(sim.es.fences.get('u1')).toBe(6);
    expect(sim.es.events.map(({ id }) => id)).toEqual(['e7', 'e8']);
    const beforeSteps = sim.steps.length;
    await sim.time.advance(2 * timings.minCycleInterval);
    // READ did not read the fence: the cycle went READ → SEARCH → DELIVER (loss).
    const phases = sim.steps.slice(beforeSteps).map(({ state }) => state.controlState);
    expect(phases.slice(0, 4)).toEqual(['READ', 'SEARCH', 'DELIVER', 'COMMIT']);
    const order = sim.trace.filter((l) => !l.startsWith(`${N} `) && l.includes(C));
    expect(order.slice(0, 3)).toEqual([
      `hook ${C}`,
      expect.stringMatching(/^log .*lost events 5..6 to retention/),
      `write ${C}@6`,
    ]);
    expect(handled(sim.trace, C).map((l) => l.split(' ')[1])).toEqual(['e7#1', 'e8#1']);
    expect(handled(sim.trace, N).map((l) => l.split(' ')[1])).toEqual(['e7#1', 'e8#1']);
    await sim.stop();
  });

  it('cleanup deletes during the search: fence read after the search reports history loss, nothing skipped', async () => {
    const sim = await start();
    sim.publish(2, RETENTION + DAY); // 5, 6: older than retention
    sim.publish(2); // 7, 8: fresh
    // READ completes while fence is still -1; cleanup raises the fence and deletes 5..6 during SEARCH.
    let cleaned = false;
    sim.es.onSearch = async () => {
      if (cleaned) return;
      cleaned = true;
      expect(await sim.cleanup()).toEqual({ deleted: 2, stopped: 'done' });
    };
    await sim.time.advance(2 * timings.minCycleInterval);
    expect(cleaned).toBe(true);
    // Both cluster scope and node scope saw the fence after the search, reported 5..6 lost, and
    // then delivered 7..8 without skipping anything.
    for (const key of [C, N]) {
      const mine = sim.trace.filter((l) => l.includes(key));
      expect(mine[0]).toBe(`hook ${key}`);
      expect(mine[1]).toMatch(/^log .*lost events 5..6 to retention/);
      expect(handled(sim.trace, key).map((l) => l.split(' ')[1])).toEqual(['e7#1', 'e8#1']);
    }
    expect(sim.es.cursors.get(C)).toBe(8);
    expect(sim.key(N)?.scan).toEqual({ indexUuid: 'u1', position: 8 });
    await sim.stop();
  });

  it('at shutdown starts nothing new, keeps completions during the grace, then flushes', async () => {
    const sim = await start();
    sim.handlers.set(C, recording(sim, C, 1_000));
    sim.handlers.set(N, recording(sim, N, 1_000));
    sim.publish(3);
    await sim.time.advance(timings.minCycleInterval + 500); // mid-way through e5
    await sim.stop();
    expect(handled(sim.trace, C)).toHaveLength(1);
    expect(sim.es.cursors.get(C)).toBe(5);
    expect(handled(sim.trace, N)).toHaveLength(1);
    expect(sim.es.cursors.has(N)).toBe(false); // node scope has nothing to flush
    expect(sim.phase()).toBe('DONE');
  });

  it('starts nothing while not owned, keeps what it earned, and resumes from the cursor', async () => {
    const sim = await start();
    let fail = true;
    sim.handlers.set(C, (event, { attempt }) => {
      sim.trace.push(`${C} ${event.id}#${attempt}`);
      if (event.id === 'e6' && fail) throw new Error('boom');
    });
    sim.publish(2); // e5 handled, e6 fails
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.key(C)).toMatchObject({ status: { type: 'BACKOFF' }, scan: { position: 5 } });
    expect(sim.es.cursors.get(C)).toBe(5); // successful prefix committed eagerly
    sim.setOwned([]);
    sim.wake();
    await sim.time.advance(timings.minCycleInterval * 2);
    expect(sim.key(C)?.scan).toMatchObject({ position: 5 });
    expect(handled(sim.trace, C)).toEqual([`${C} e5#1`, `${C} e6#1`]);
    // Another node handles e6 meanwhile.
    sim.es.cursors.set(C, 6);
    fail = false;
    sim.setOwned([C]);
    await sim.time.advance(timings.retryCap);
    expect(handled(sim.trace, C)).toEqual([`${C} e5#1`, `${C} e6#1`]);
    expect(sim.key(C)).toMatchObject({ status: { type: 'READY' }, scan: { position: 6 } });
    await sim.stop();
  });

  it('stores what it handled even if the key moved on meanwhile, and starts nothing new', async () => {
    const sim = await start();
    sim.handlers.set(C, (event, { attempt }) => {
      sim.trace.push(`${C} ${event.id}#${attempt}`);
      sim.setOwned([]); // ownership is lost while e5 is being handled
    });
    sim.publish(2);
    await sim.time.advance(2 * timings.minCycleInterval);
    // e5 was handled once and its position saved; e6 was never invoked here.
    expect(handled(sim.trace, C)).toEqual([`${C} e5#1`]);
    expect(sim.es.cursors.get(C)).toBe(5);
    await sim.stop();
  });

  it('keeps a position whose write failed and stores it at the next COMMIT, handling nothing twice', async () => {
    const sim = await start();
    let rejected = 0;
    sim.es.fault = (_, api) => (api === 'bulk' && rejected++ === 0 ? 'reject' : undefined);
    sim.publish();
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.es.cursors.get(C)).toBe(4);
    expect(sim.key(C)).toMatchObject({ scan: { position: 5 }, dirty: 'handled' });
    // The failed cycle backs off, then COMMIT writes the same candidate.
    await sim.time.advance(timings.backpressureBase + 2 * timings.minCycleInterval);
    expect(sim.es.cursors.get(C)).toBe(5);
    expect(handled(sim.trace, C)).toHaveLength(1);
    await sim.stop();
  });

  it('reports the positions a failing final flush could not store', async () => {
    const sim = await start();
    sim.handlers.set(C, recording(sim, C, 1_000));
    sim.publish();
    await sim.time.advance(timings.minCycleInterval + 500); // mid-way through e5
    sim.es.fault = (_, api) => (api === 'bulk' ? 'reject' : undefined);
    await sim.stop();
    expect(sim.phase()).toBe('DONE');
    expect(sim.steps[sim.steps.length - 1].event).toContainEqual({
      type: 'unsavedAtShutdown',
      candidate: expect.objectContaining({ id: C, position: 5 }),
    });
  });

  it('signals a replay when another node saved past what this node handled', async () => {
    const sim = await start();
    sim.publish();
    await sim.time.advance(timings.minCycleInterval);
    sim.es.cursors.set(C, 9); // another node ran the key too
    sim.publish(5);
    await sim.time.advance(timings.minCycleInterval);
    const signals = sim.steps.flatMap(({ event }) =>
      Array.isArray(event)
        ? event.flatMap((e) => (e.type === 'replayDetected' ? [e.replay] : []))
        : []
    );
    expect(signals).toEqual([{ id: C, signal: 'ahead', position: 9 }]);
    await sim.stop();
  });

  it('clears AHEAD when the cursor is back under the checkpoint, even if the search then fails', async () => {
    const sim = await start();
    sim.es.cursors.set(C, 7); // a failover reports a lower checkpoint (4)
    sim.wake();
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.key(C)?.status).toEqual({ type: 'AHEAD', since: expect.any(Number) });
    sim.es.failSearches = 1;
    sim.publish(4); // checkpoint 8 > 7
    await sim.time.advance(timings.minCycleInterval);
    expect(sim.key(C)?.status).toEqual({ type: 'READY' });
    // A second brief dip long after the first is a new grace period, not a stop.
    await sim.time.advance(timings.failoverGrace * 2);
    sim.es.cursors.set(C, 20);
    sim.wake();
    await sim.time.advance(timings.minCycleInterval * 2);
    expect(sim.key(C)?.status).toMatchObject({ type: 'AHEAD' });
    await sim.stop();
  });
});
