/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Sleep } from '@kbn/core-base-server-internal';
import type { Logger } from '@kbn/logging';
import type {
  PubSubEvent,
  PubSubHandlerContext,
  PubSubHistoryLostHandler,
  PubSubScope,
} from '@kbn/core-pubsub-server';
import { errorMessage } from './constants';
import type { StoredEvent } from './event_store';
import { invokeWithTimeout } from './invoke';
import type { Failure, Outcome, Work } from './loop_model';
import { advanceCursors } from './state_store';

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
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly specs: ReadonlyMap<string, KeySpec>;
  readonly maxConcurrentHandlers: number;
  readonly handlerTimeout: number;
  /** No invocation starts later than this into DELIVER. */
  readonly deadline: number;
  readonly now: () => number;
  readonly sleep: Sleep;
  /** Whether this node runs the key now; checked before every invocation and the recovery write. */
  readonly runs: (id: string) => boolean;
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

/** One key's events, in order, until the first failure, the deadline, or a lost ownership. */
const deliverEvents = async (
  deps: DeliverDeps,
  spec: KeySpec,
  { id, events, attempt: first }: Extract<Work, { kind: 'events' }>,
  canStart: () => boolean
): Promise<Outcome> => {
  let delivered: number | undefined;
  let attempt = first;
  for (const stored of events) {
    if (!canStart() || !deps.runs(id)) return { id, delivered };
    const failure = await invoke(deps, id, `handling event "${stored.id}"`, (signal) =>
      spec.handler(toEvent(stored), { signal, attempt })
    );
    if (failure) return { id, delivered, failure };
    delivered = stored.seqNo;
    attempt = 1;
  }
  return { id, delivered, completed: true };
};

/** `onHistoryLost`, then the error log, then the cursor write (if this node still runs the key). */
const recover = async (
  deps: DeliverDeps,
  spec: KeySpec,
  { id, lost, uuid }: Extract<Work, { kind: 'lost' }>,
  canStart: () => boolean
): Promise<Outcome> => {
  if (!canStart() || !deps.runs(id)) return { id };
  const hook = spec.onHistoryLost;
  if (hook) {
    const failure = await invoke(deps, id, 'its history-lost hook', (signal) =>
      hook(lost, { signal })
    );
    if (failure) return { id, failure };
    if (!deps.runs(id)) return { id };
  }
  deps.logger.error(
    `Pubsub consumer "${spec.consumer}" (scope: ${spec.scope}) on topic "${spec.topic}" lost ` +
      `events ${lost.fromSeqNo}..${lost.toSeqNo} to retention and continues after them.`
  );
  try {
    const failed = await advanceCursors(deps.client, [{ key: id, uuid, seqNo: lost.toSeqNo }]);
    if (failed.length > 0) throw new Error('cursor update failed');
  } catch (error) {
    const failure = {
      what: 'moving past lost history',
      error: errorMessage(error),
      timedOut: false,
    };
    return { id, failure };
  }
  return { id, recoveredTo: lost.toSeqNo };
};

/**
 * DELIVER (§14, option A): up to `maxConcurrentHandlers` keys in parallel, each key's events in
 * order, waiting for all. No invocation starts after the deadline or once stopping. A timed-out
 * invocation frees its worker at once; its key fails as HUNG until the invocation settles.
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
          : await recover(deps, spec, item, canStart)
      );
      const duration = deps.now() - from;
      if (!slowest || duration > slowest.duration) slowest = { id: item.id, duration };
    }
  };
  const workers = Math.min(deps.maxConcurrentHandlers, work.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return { outcomes, duration: deps.now() - started, slowest: slowest?.id };
};
