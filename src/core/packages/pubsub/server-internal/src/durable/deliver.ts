/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Sleep } from '@kbn/core-base-server-internal';
import type { Logger } from '@kbn/logging';
import type {
  PubSubEvent,
  PubSubHandlerContext,
  PubSubHistoryLostHandler,
  PubSubScope,
} from '@kbn/core-pubsub-server';
import { DRAIN_BUDGET, type TimingKnobs } from './constants';
import type { StoredEvent } from './event_store';
import { invokeWithTimeout } from './invoke';
import type { Failure, Outcome, Work } from './loop_model';

export type DeliveryHandler = (
  event: PubSubEvent<unknown>,
  context: PubSubHandlerContext
) => unknown;

/** A durable-topic subscription on this node. */
export interface KeySpec {
  /** `<consumer>:<topic>` (cluster scope) or `<consumer>:<topic>:<kibana.uuid>` (node scope); the cursor id suffix. */
  readonly key: string;
  readonly scope: PubSubScope;
  /** Node scope: this node's `kibana.uuid`, stored on the cursor. */
  readonly node?: string;
  readonly topic: string;
  readonly consumer: string;
  readonly handler: DeliveryHandler;
  readonly onHistoryLost?: PubSubHistoryLostHandler;
}

export interface DeliverDeps {
  readonly logger: Logger;
  readonly specs: ReadonlyMap<string, KeySpec>;
  readonly maxConcurrentHandlers: number;
  readonly handlerTimeout: number;
  /** No invocation starts later than this into DELIVER. */
  readonly deadline: number;
  readonly now: () => number;
  readonly sleep: Sleep;
  /**
   * Whether this node is admitted for the key now (`Handoff.tla`: Admitted, at Invoke). It
   * gates every new invocation; what an invocation earned is kept whatever happens after.
   */
  readonly admitted: (id: string) => boolean;
  /** Shutdown: no invocation starts; handlers' signals abort, their completions still count. */
  readonly stop: AbortSignal;
  /** End of the shutdown grace: running invocations are abandoned like timed-out ones. */
  readonly abandon: AbortSignal;
  /** Receives an abandoned invocation's settlement; its key stays HUNG until then. */
  readonly onHung: (id: string, settled: Promise<void>) => void;
}

const toEvent = (stored: StoredEvent): PubSubEvent<unknown> =>
  Object.freeze({
    id: stored.id,
    topic: stored.topic,
    publisher: stored.publisher,
    acceptedAt: stored.acceptedAt,
    data: JSON.parse(stored.serializedData),
  });

const invoke = async (
  deps: DeliverDeps,
  id: string,
  what: string,
  fn: (signal: AbortSignal) => unknown
): Promise<Failure | undefined> => {
  const { handlerTimeout: timeout, sleep, stop, abandon } = deps;
  const result = await invokeWithTimeout(fn, { timeout, sleep, stop, abandon });
  if (result.ok) return undefined;
  if (result.settled) deps.onHung(id, result.settled);
  return { what, error: result.error, timedOut: result.settled !== undefined };
};

/** One key's events, in order, until the first failure, the deadline, or the end of admission. */
const deliverEvents = async (
  deps: DeliverDeps,
  spec: KeySpec,
  { id, events, attempt: first, scannedTo }: Extract<Work, { kind: 'events' }>,
  canStart: () => boolean
): Promise<Outcome> => {
  let handled: number | undefined;
  let attempt = first;
  const earned = (failure?: Failure): Outcome => {
    if (handled === undefined)
      return failure ? { type: 'failed', id, failure } : { type: 'none', id };
    return { type: 'handled', id, position: handled, drained: false, failure };
  };
  for (const stored of events) {
    if (!canStart() || !deps.admitted(id)) return earned();
    const failure = await invoke(deps, id, `handling event "${stored.id}"`, (signal) =>
      spec.handler(toEvent(stored), { signal, attempt })
    );
    if (failure) return earned(failure);
    handled = stored.seqNo;
    attempt = 1;
  }
  return { type: 'handled', id, position: scannedTo, drained: true };
};

/**
 * Reports a history loss: `onHistoryLost`, then the error log. The fence becomes the key's
 * commit candidate; COMMIT writes it right after, so the order is hook, log, submit, apply, ack.
 */
const reportLost = async (
  deps: DeliverDeps,
  spec: KeySpec,
  { id, lost }: Extract<Work, { kind: 'lost' }>,
  canStart: () => boolean
): Promise<Outcome> => {
  if (!canStart() || !deps.admitted(id)) return { type: 'none', id };
  const hook = spec.onHistoryLost;
  if (hook) {
    const failure = await invoke(deps, id, 'its history-lost hook', (signal) =>
      hook(lost, { signal })
    );
    if (failure) return { type: 'failed', id, failure };
  }
  deps.logger.error(
    `Pubsub consumer "${spec.consumer}" (scope: ${spec.scope}) on topic "${spec.topic}" lost ` +
      `events ${lost.fromSeqNo}..${lost.toSeqNo} to retention and continues after them.`
  );
  return { type: 'reportedLost', id, recoveryTarget: lost.toSeqNo };
};

/**
 * DELIVER's limits for the timings. A step lasts at most `deadline + handlerTimeout`: an
 * invocation may start just before the deadline and run until its timeout.
 */
export const deliverLimits = ({
  handlerTimeout,
}: TimingKnobs): Pick<DeliverDeps, 'deadline' | 'handlerTimeout'> => ({
  deadline: DRAIN_BUDGET,
  handlerTimeout,
});

/**
 * DELIVER (§14, option A): up to `maxConcurrentHandlers` keys in parallel, each key's events in
 * order, waiting for all. No invocation starts after the deadline or once stopping. A timed-out
 * invocation frees its worker at once; its key fails as HUNG until the invocation settles.
 * DELIVER writes nothing to Elasticsearch: positions are COMMIT's.
 *
 * The join wait (`timingsFor`) covers the longest DELIVER and the cursor write after it: that
 * is how long a node that lost a key may still be working on it. Anything that lets this step
 * run longer (a retry, a second wait) must be added to the join wait as well.
 */
export const deliver = async (
  deps: DeliverDeps,
  work: readonly Work[]
): Promise<{ outcomes: Outcome[]; duration: number; slowest?: string }> => {
  const started = deps.now();
  const canStart = () => !deps.stop.aborted && deps.now() - started < deps.deadline;
  const queue = [...work];
  const outcomes: Outcome[] = [];
  let slowest: { id: string; duration: number } | undefined;
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const from = deps.now();
      const spec = deps.specs.get(item.id);
      if (!spec) continue;
      outcomes.push(
        item.kind === 'events'
          ? await deliverEvents(deps, spec, item, canStart)
          : await reportLost(deps, spec, item, canStart)
      );
      const duration = deps.now() - from;
      if (!slowest || duration > slowest.duration) slowest = { id: item.id, duration };
    }
  };
  const workers = Math.min(deps.maxConcurrentHandlers, work.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return { outcomes, duration: deps.now() - started, slowest: slowest?.id };
};
