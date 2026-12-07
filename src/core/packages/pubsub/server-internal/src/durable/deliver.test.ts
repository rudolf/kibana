/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { loggerMock } from '@kbn/logging-mocks';
import {
  COMMIT_MARGIN,
  DEFAULT_KNOBS,
  HANDOFF_SLACK,
  REFRESH_BUDGET,
  timingsFor,
  type TimingKnobs,
} from './constants';
import {
  deliver,
  deliverLimits,
  type DeliverDeps,
  type DeliveryHandler,
  type KeySpec,
} from './deliver';
import type { Work } from './loop_model';
import { event } from './loop_test_helpers';
import { scheduler, type Scheduler } from './scheduler_test_helpers';

const TIMEOUT = 5_000;
const DEADLINE = 1_500;

const spec = (key: string, handler: DeliveryHandler, extra: Partial<KeySpec> = {}): KeySpec => ({
  key,
  scope: 'cluster',
  topic: 'orders',
  consumer: key,
  handler,
  ...extra,
});

const events = (id: string, seqNos: number[], attempt = 1): Work => ({
  kind: 'events',
  id,
  generation: 'u1',
  events: [event(seqNos[0]), ...seqNos.slice(1).map((n) => event(n))],
  scannedTo: 10,
  attempt,
});

const setup = (specs: KeySpec[], overrides: Partial<DeliverDeps> = {}) => {
  const time: Scheduler = scheduler();
  const stop = new AbortController();
  const abandon = new AbortController();
  const hung: string[] = [];
  const deps: DeliverDeps = {
    logger: loggerMock.create(),
    specs: new Map(specs.map((s) => [s.key, s])),
    maxConcurrentHandlers: 5,
    handlerTimeout: TIMEOUT,
    deadline: DEADLINE,
    now: time.now,
    sleep: time.sleep,
    admitted: () => true,
    stop: stop.signal,
    abandon: abandon.signal,
    onHung: (id) => hung.push(id),
    ...overrides,
  };
  return { time, stop, abandon, hung, deps };
};

/** A handler taking `ms` of virtual time per event, recording what it saw. */
const slow =
  (time: Scheduler, ms: number, seen: string[]): DeliveryHandler =>
  async (e, { signal, attempt }) => {
    seen.push(`${e.id}#${attempt}@${time.now()}`);
    await time.sleep(ms, signal);
  };

describe('deliver', () => {
  it('delivers each key in order; the head carries its attempt, later events attempt 1', async () => {
    const seen: string[] = [];
    const { time, deps } = setup([
      spec('a', (e, { attempt }) => void seen.push(`${e.id}#${attempt}`)),
    ]);
    const result = await time.run(deliver(deps, [events('a', [5, 7], 3)]));
    expect(seen).toEqual(['e5#3', 'e7#1']);
    // The whole page was handled: the key has earned its end, not just the last event.
    expect(result.outcomes).toEqual([{ type: 'handled', id: 'a', position: 10, drained: true }]);
  });

  it('stops a key at its first failure and reports the handled prefix', async () => {
    const seen: string[] = [];
    const { time, deps } = setup([
      spec('a', (e) => {
        seen.push(e.id);
        if (e.id === 'e7') throw new Error('boom');
      }),
    ]);
    const { outcomes } = await time.run(deliver(deps, [events('a', [5, 7, 8])]));
    expect(outcomes).toEqual([
      {
        type: 'handled',
        id: 'a',
        position: 5,
        drained: false,
        failure: { what: 'handling event "e7"', error: 'boom', timedOut: false },
      },
    ]);
    expect(seen).toEqual(['e5', 'e7']);
  });

  it('starts no handler for a key this node is not admitted for', async () => {
    const handler = jest.fn();
    const { time, deps } = setup([spec('a', handler)], { admitted: () => false });
    const { outcomes } = await time.run(deliver(deps, [events('a', [5])]));
    expect(handler).not.toHaveBeenCalled();
    expect(outcomes).toEqual([{ type: 'none', id: 'a' }]);
  });

  it('keeps what was handled when admission ends between two events', async () => {
    let admitted = true;
    const { time, deps } = setup([spec('a', () => void (admitted = false))], {
      admitted: () => admitted,
    });
    const { outcomes } = await time.run(deliver(deps, [events('a', [5, 6])]));
    expect(outcomes).toEqual([{ type: 'handled', id: 'a', position: 5, drained: false }]);
  });

  it('runs up to maxConcurrentHandlers keys at once', async () => {
    const seen: string[] = [];
    const { time, deps } = setup([], { maxConcurrentHandlers: 2 });
    const specs = ['a', 'b', 'c'].map((k) => spec(k, slow(time, 100, seen)));
    const { outcomes } = await time.run(
      deliver(
        { ...deps, specs: new Map(specs.map((s) => [s.key, s])) },
        ['a', 'b', 'c'].map((k) => events(k, [5]))
      )
    );
    expect(seen).toEqual(['e5#1@0', 'e5#1@0', 'e5#1@100']);
    expect(outcomes).toHaveLength(3);
  });

  it('frees the slot when a handler times out; the key is reported HUNG until it settles', async () => {
    const seen: string[] = [];
    const { time, deps, hung } = setup([], { maxConcurrentHandlers: 1, deadline: 2 * TIMEOUT });
    // Ignores its abort signal and never settles.
    const stuck = spec('a', () => new Promise(() => {}));
    const fine = spec('b', slow(time, 10, seen));
    const run = deliver(
      {
        ...deps,
        specs: new Map([
          ['a', stuck],
          ['b', fine],
        ]),
      },
      [events('a', [5, 6]), events('b', [5])]
    );
    const { outcomes, duration, slowest } = await time.run(run);
    expect(outcomes[0]).toEqual({
      type: 'failed',
      id: 'a',
      failure: {
        what: 'handling event "e5"',
        error: `timed out after ${TIMEOUT}ms`,
        timedOut: true,
      },
    });
    expect(hung).toEqual(['a']);
    // b ran in the slot a's timeout freed.
    expect(outcomes[1]).toEqual({ type: 'handled', id: 'b', position: 10, drained: true });
    expect(seen).toEqual([`e5#1@${TIMEOUT}`]);
    expect(duration).toBe(TIMEOUT + 10);
    expect(slowest).toBe('a');
  });

  it('starts no invocation after the deadline and reports the rest as unfinished', async () => {
    const seen: string[] = [];
    const { time, deps } = setup([]);
    const s = spec('a', slow(time, 1_000, seen));
    const { outcomes } = await time.run(
      deliver({ ...deps, specs: new Map([['a', s]]) }, [events('a', [5, 6, 7])])
    );
    expect(seen).toEqual(['e5#1@0', 'e6#1@1000']);
    expect(outcomes).toEqual([{ type: 'handled', id: 'a', position: 6, drained: false }]);
  });

  const lost: Work = {
    kind: 'lost',
    id: 'a',
    generation: 'u1',
    lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 9 },
  };

  it('reports a history loss: the hook, then the log; a failing hook reports nothing', async () => {
    const order: string[] = [];
    let fail = true;
    const hook = jest.fn(async () => {
      order.push('hook');
      if (fail) throw new Error('not yet');
    });
    const { time, deps } = setup([spec('a', jest.fn(), { onHistoryLost: hook })]);
    (deps.logger.error as jest.Mock).mockImplementation(() => order.push('log'));
    const first = await time.run(deliver(deps, [lost]));
    expect(first.outcomes[0]).toMatchObject({ type: 'failed', failure: { error: 'not yet' } });
    fail = false;
    const second = await time.run(deliver(deps, [lost]));
    // The fence is the candidate COMMIT writes next; DELIVER itself writes nothing.
    expect(second.outcomes[0]).toEqual({ type: 'reportedLost', id: 'a', recoveryTarget: 9 });
    expect(order).toEqual(['hook', 'hook', 'log']);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/lost events 5..9 to retention/)
    );
  });

  it('keeps a reported loss even if admission ended during the hook', async () => {
    let admitted = true;
    const hook = async () => void (admitted = false);
    const { time, deps } = setup([spec('a', jest.fn(), { onHistoryLost: hook })], {
      admitted: () => admitted,
    });
    const { outcomes } = await time.run(deliver(deps, [lost]));
    expect(outcomes).toEqual([{ type: 'reportedLost', id: 'a', recoveryTarget: 9 }]);
  });

  it('reports a loss without a hook by logging it', async () => {
    const { time, deps } = setup([spec('a', jest.fn())]);
    const { outcomes } = await time.run(deliver(deps, [lost]));
    expect(outcomes).toEqual([{ type: 'reportedLost', id: 'a', recoveryTarget: 9 }]);
    expect(deps.logger.error).toHaveBeenCalledTimes(1);
  });

  it('at shutdown starts nothing new but records completions within the grace', async () => {
    const seen: string[] = [];
    const aborted: boolean[] = [];
    const { time, deps, stop } = setup([]);
    const s = spec('a', async (e, { signal }) => {
      seen.push(e.id);
      await time.sleep(200); // finishes despite the abort
      aborted.push(signal.aborted);
    });
    const run = deliver({ ...deps, specs: new Map([['a', s]]) }, [events('a', [5, 6])]);
    await time.advance(100);
    stop.abort();
    const { outcomes } = await time.run(run);
    expect(seen).toEqual(['e5']);
    expect(aborted).toEqual([true]);
    expect(outcomes).toEqual([{ type: 'handled', id: 'a', position: 5, drained: false }]);
  });

  it('abandons invocations still running at the end of the grace', async () => {
    const { time, deps, stop, abandon, hung } = setup([spec('a', () => new Promise(() => {}))]);
    const run = deliver(deps, [events('a', [5])]);
    await time.advance(100);
    stop.abort();
    await time.advance(100);
    abandon.abort();
    const { outcomes } = await time.run(run);
    expect(outcomes).toEqual([
      {
        type: 'failed',
        id: 'a',
        failure: { what: 'handling event "e5"', error: 'abandoned at shutdown', timedOut: true },
      },
    ]);
    expect(hung).toEqual(['a']);
  });
});

/**
 * The join wait is long enough only while DELIVER is as short as it assumes. These run the
 * real DELIVER with the limits the runtime gives it and handlers that make it as long as it
 * can get; they fail if a change lets the step outlast what the join wait covers.
 */
describe('the longest DELIVER', () => {
  const never = () => new Promise<void>(() => {});
  const lostWork: Work = {
    kind: 'lost',
    id: 'b',
    generation: 'u1',
    lost: { reason: 'retention', fromSeqNo: 5, toSeqNo: 9 },
  };

  describe.each<[string, TimingKnobs]>([
    ['the default timings', DEFAULT_KNOBS],
    ['a 30s handler timeout', { heartbeatInterval: 10_000, handlerTimeout: 30_000 }],
    ['the timings of the integration tests', { heartbeatInterval: 1_500, handlerTimeout: 1_000 }],
  ])('with %s', (_, knobs) => {
    const timings = timingsFor(knobs);
    const limits = deliverLimits(timings);
    // Events 5, 6, ... of a busy key: each handled within the handler timeout, the last one
    // done just before the deadline, so that one more invocation still starts.
    const last = limits.deadline - 1;
    const count = Math.ceil(last / (limits.handlerTimeout - 1));
    const busy = Array.from({ length: count }, (__, i) => 5 + i);
    const hangs = 5 + count;
    const each = Math.floor(last / count);
    const busyFor = (id: string) => (id === `e${hangs - 1}` ? last - each * (count - 1) : each);
    const untilDeadline =
      (time: Scheduler): DeliveryHandler =>
      ({ id }) =>
        time.sleep(busyFor(id));

    it.each<[string, number, (time: Scheduler) => KeySpec[], Work[]]>([
      [
        'a handler that hangs, started just before the deadline',
        5,
        (time) => [
          spec('a', (e, context) =>
            e.id === `e${hangs}` ? never() : untilDeadline(time)(e, context)
          ),
          spec('b', never),
        ],
        [events('a', [...busy, hangs, hangs + 1]), events('b', [5, 6])],
      ],
      [
        'one worker: a hanging key queued behind one that drains until the deadline',
        1,
        (time) => [spec('a', untilDeadline(time)), spec('b', never), spec('c', never)],
        [events('a', busy), events('b', [5]), events('c', [5])],
      ],
      [
        'a history-lost hook that hangs, started just before the deadline',
        1,
        (time) => [spec('a', untilDeadline(time)), spec('b', jest.fn(), { onHistoryLost: never })],
        [events('a', busy), lostWork],
      ],
    ])('%s', async (__, maxConcurrentHandlers, specs, work) => {
      const { time, deps } = setup([], { ...limits, maxConcurrentHandlers });
      const all = new Map(specs(time).map((s) => [s.key, s]));
      const { duration } = await time.run(deliver({ ...deps, specs: all }, work));

      // The case is as long as DELIVER gets.
      expect(duration).toBe(limits.deadline - 1 + limits.handlerTimeout);
      // From the view that ends its admission, an old owner needs this DELIVER and one cursor
      // write; a joiner waits a view interval, the refresh and the slack on top of that.
      const { joinWait, heartbeatInterval } = timings;
      const covered = joinWait - heartbeatInterval - REFRESH_BUDGET - HANDOFF_SLACK;
      expect(duration + COMMIT_MARGIN).toBeLessThanOrEqual(covered);
    });
  });
});
