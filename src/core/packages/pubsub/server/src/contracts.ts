/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Topic } from './topic';

/**
 * Maximum `id.length` of a producer-supplied event id, in UTF-16 code units. Longer ids are
 * rejected. One emoji outside the basic multilingual plane counts as two units, so 129 of them
 * exceed this limit.
 *
 * @public
 */
export const PUBSUB_MAX_ID_LENGTH = 256;

/**
 * The event a producer writes.
 *
 * @public
 */
export interface PubSubEventInit<TData> {
  /**
   * Stable, source-derived id, unique within the topic, at most {@link PUBSUB_MAX_ID_LENGTH}
   * UTF-16 code units. Reuse it when retrying the same delivery so a durable bus can recognise
   * the duplicate. Phase 1 does not deduplicate.
   */
  readonly id: string;
  /**
   * Delivered to each consumer as `JSON.parse(JSON.stringify(data))`, so `undefined` properties are
   * dropped. Use plain objects, arrays, strings, finite numbers, booleans and `null` only; in
   * development mode `publish` rejects anything else (`Date`, `Map`, class instances, `NaN`,
   * `undefined` array items, ...) and names the offending path, since in production it would be
   * delivered mangled.
   */
  readonly data: TData;
}

/**
 * Event accepted by the bus: the producer's event plus the fields the bus sets.
 * `data` is a JSON copy made for each consumer, never the producer's reference, so one handler
 * cannot affect another.
 *
 * @public
 */
export interface PubSubEvent<TData> extends PubSubEventInit<TData> {
  readonly topic: string;
  readonly acceptedAt: string;
  /** Id of the plugin that published the event, set by Core. Part of the durable dedup key. */
  readonly publisher: string;
}

/**
 * Second handler argument.
 *
 * @public
 */
export interface PubSubHandlerContext {
  /** Aborted when the handler times out (durable topics) or Kibana stops. */
  readonly signal: AbortSignal;
  /** 1 on the first delivery of this event to this consumer. Best effort across nodes. */
  readonly attempt: number;
}

/**
 * Handles one event for one consumer. Handlers run with the consumer's own identity; the
 * publisher's request is not forwarded.
 *
 * - Non-durable topics: a rejection is logged and the event is dropped for that consumer.
 * - Durable topics: handlers must be cheap side effects (update a document, schedule a task,
 *   notify a stream); start long work elsewhere and return. A rejection (or a 5s timeout) is
 *   retried at the head of the consumer's log with backoff; later events wait, so an event the
 *   handler can never process stalls it (on every node, for `scope: 'node'`) until retention
 *   passes it. A slow handler delays other consumers on its node by at most the timeout per
 *   delivery round; a failing or hung one blocks only its own consumer. Delivery is at least
 *   once, so handlers must be idempotent and tolerate an older event arriving after a newer one
 *   was handled again.
 *
 * @public
 */
export type PubSubHandler<TData> = (
  event: PubSubEvent<TData>,
  context: PubSubHandlerContext
) => void | Promise<void>;

/**
 * Where each event of a durable topic is handled at least once, in publish order.
 *
 * - `cluster`: once in the cluster, on (usually) one Kibana node with the background tasks role.
 *   The consumer's position is saved, so events published while no such node runs are handled
 *   once one does. A new consumer starts at the newest event.
 * - `node`: once on every Kibana node that has the subscription, UI nodes included, for every
 *   event stored while that Kibana process runs. Each node keeps its position in memory and
 *   starts at the newest event whenever it starts: events published before a node started or
 *   while it was down are never delivered to it, also after a restart. Use it for state a
 *   starting node builds afresh anyway (a cache to invalidate, a stream to notify).
 *
 * Both scopes retry at the head and call `onHistoryLost` (a running node-scope consumer can
 * still fall behind the retention period). Events reach subscribers through Elasticsearch,
 * including on the publishing node, typically 1–2 seconds after `publish` resolves.
 *
 * @public
 */
export type PubSubScope = 'cluster' | 'node';

/**
 * Events a durable consumer will not receive: retention deleted `fromSeqNo..toSeqNo` before the
 * consumer handled them. Losing or replacing the pub/sub indices is not reported here: the
 * consumer stops with an error and an operator restores the indices.
 *
 * @public
 */
export interface PubSubHistoryLost {
  readonly reason: 'retention';
  readonly fromSeqNo: number;
  readonly toSeqNo: number;
}

/**
 * Called before a durable consumer moves past events it cannot receive. Awaited and retried like a
 * handler. Start any long resync from here (for example by scheduling a task) and return.
 *
 * @public
 */
export type PubSubHistoryLostHandler = (
  lost: PubSubHistoryLost,
  context: { readonly signal: AbortSignal }
) => void | Promise<void>;

/**
 * Options for {@link PubSubSetup.registerTopic}.
 *
 * @public
 */
export interface PubSubTopicOptions {
  /**
   * Store events in Elasticsearch so subscriptions receive them at least once on any node; every
   * subscription must then set `scope`. Requires `pubsub.durable.enabled`; otherwise publishing on
   * the topic rejects.
   */
  readonly durable?: boolean;
}

/**
 * What `publish` resolves with. `acceptedAt` is the bus clock at accept time.
 *
 * @public
 */
export interface PubSubPublishResult {
  readonly id: string;
  readonly acceptedAt: string;
}

/**
 * A named consumer of one topic.
 *
 * @public
 */
export interface PubSubSubscription<TData> {
  /** Name of this consumer within the plugin. Core scopes it so another plugin cannot take it. */
  readonly consumer: string;
  readonly handler: PubSubHandler<TData>;
  /** Required on durable topics, rejected on other topics (checked at start). */
  readonly scope?: PubSubScope;
  /** Durable topics only. */
  readonly onHistoryLost?: PubSubHistoryLostHandler;
}

/**
 * `TData` is inferred from the topic alone (`NoInfer` on the other argument). A name-only topic
 * (`Topic<never>`) cannot be published on or usefully subscribed to.
 *
 * @public
 */
export interface PubSubSetup {
  /**
   * Registers a topic during plugin setup.
   * Topic names are unique across Kibana; a second registration of the same name throws.
   */
  registerTopic<TData>(topic: Topic<TData>, options?: PubSubTopicOptions): void;

  /**
   * Subscribes during plugin setup.
   * On a non-durable topic, events published on this node are queued for the consumer; delivery is
   * best effort, see {@link PubSubStart.publish} for the drop conditions. On a durable topic, see
   * {@link PubSubScope}.
   */
  subscribe<TData>(topic: Topic<TData>, subscription: PubSubSubscription<NoInfer<TData>>): void;
}

/**
 * @public
 */
export interface PubSubStart {
  /**
   * Accepts an event and returns. Does not wait for handlers.
   *
   * Delivery is best effort and local to this Kibana node. A resolved promise means the event
   * was accepted, not that any consumer ran. Each current subscriber receives its own queued copy.
   * A topic with no subscribers has no queue: the event is discarded, and that drop is not logged.
   * A consumer's copy is dropped when that consumer already has 1000 events pending. The overflow
   * is logged once, then again with the drop count when the queue drains. Events still queued when
   * Kibana stops are discarded, and a publish after stop resolves without queueing the event
   * (logged at debug). Consumers on other nodes never see the event.
   *
   * On a durable topic the promise resolves once the event is stored in Elasticsearch; consumers
   * then receive it according to their {@link PubSubScope}, none of them through a local queue.
   * Publishing the same `id` again from the same plugin with equal data resolves
   * with the original `acceptedAt`; different data rejects. A rejection does not prove the event
   * was not stored: retry with the same id.
   */
  publish<TData>(
    topic: Topic<TData>,
    event: PubSubEventInit<NoInfer<TData>>
  ): Promise<PubSubPublishResult>;
}
