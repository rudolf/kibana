/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type { Logger } from '@kbn/logging';
import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import type { MsearchResponseItem } from '@elastic/elasticsearch/lib/api/types';
import {
  backoffDelay,
  errorMessage,
  EVENTS_INDEX,
  PAGE_SIZE,
  type Clock,
  type DurableTimings,
} from './constants';
import { runWork, type ConsumerKey, type DrainContext, type WorkItem } from './drain';
import { toStoredEvent, type EventDoc } from './event_store';
import { requireLogInfo } from './indices';
import {
  advanceCursors,
  createCursor,
  readFence,
  readState,
  replaceCursorLog,
  rewindCursor,
  type CursorDoc,
} from './state_store';

export interface ConsumerLoopOptions {
  readonly client: ElasticsearchClient;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly timings: DurableTimings;
  readonly maxConcurrentHandlers: number;
  readonly keys: readonly ConsumerKey[];
  /** Whether this node currently owns a durable key. Broadcast keys always run. */
  readonly owns: (key: string) => boolean;
}

/** Keys sharing a start position share one sub-search, whatever their topics. */
interface Group {
  readonly from: number;
  readonly keys: ConsumerKey[];
}

const EVENT_FIELDS = ['topic', 'publisher', 'event_id', 'accepted_at', 'data_json'];

/** Reads the events index global checkpoint (−1 when empty). */
export const readCheckpoint = async (client: ElasticsearchClient): Promise<number> => {
  const response = await client.fleet.globalCheckpoints({ index: EVENTS_INDEX, checkpoints: [] });
  return response.global_checkpoints[0];
};

const itemFailure = (item: MsearchResponseItem<EventDoc> | undefined): string | undefined => {
  if (!item) return 'missing response';
  if ('error' in item) return item.error.reason ?? item.error.type;
  if (item.timed_out) return 'timed out';
  if (item._shards.failed > 0) return 'shard failure';
  return undefined;
};

/**
 * The single-flight consumption cycle (§5.2) and the ready queue of drains. Every position change
 * is a maximum, so any number of nodes may run the same key concurrently: duplicates, never skips.
 */
export class ConsumerLoop {
  private readonly ready: WorkItem[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private readonly stopController = new AbortController();
  private readonly ctx: DrainContext;
  private running = false;
  private pending = false;
  private timer: NodeJS.Timeout | undefined;
  private timerAt = Infinity;
  private lastCycleAt = -Infinity;
  private pausedUntil = -Infinity;
  private errors = 0;
  private hint: number | undefined;
  private readonly pendingCommits = new Set<ConsumerKey>();
  private flushing: Promise<void> | undefined;

  constructor(private readonly options: ConsumerLoopOptions) {
    const { client, logger, clock, timings } = options;
    this.ctx = {
      client,
      logger,
      clock,
      timings,
      stopSignal: this.stopController.signal,
      canRun: (key) => key.kind === 'broadcast' || options.owns(key.key),
      requeue: (item) => this.ready.push(item),
      commit: (key) => this.commit(key),
      requestCycle: (delay) => this.requestCycle(delay),
    };
  }

  /** Schedules a cycle after `delay`, no sooner than the minimum interval. `checkpoint` from a wake. */
  public requestCycle(delay = 0, checkpoint?: number): void {
    if (this.stopController.signal.aborted) return;
    if (checkpoint !== undefined) this.hint = Math.max(this.hint ?? -1, checkpoint);
    if (this.running) {
      this.pending = true;
      if (delay === 0) return;
    }
    const now = this.options.clock.monotonic();
    const at = Math.max(
      now + delay,
      this.lastCycleAt + this.options.timings.minCycleInterval,
      this.pausedUntil
    );
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerAt = Infinity;
      void this.runCycle();
    }, at - now);
  }

  /** Runs one cycle now, or marks one pending if a cycle is running. */
  public async runCycle(): Promise<void> {
    if (this.running || this.stopController.signal.aborted) {
      this.pending = true;
      return;
    }
    this.running = true;
    this.pending = false;
    this.lastCycleAt = this.options.clock.monotonic();
    try {
      await this.cycle();
      this.errors = 0;
    } catch (error) {
      this.errors += 1;
      const { backpressureBase, backpressureCap } = this.options.timings;
      const delay = backoffDelay(
        this.options.clock,
        this.errors,
        backpressureBase,
        backpressureCap
      );
      this.pausedUntil = this.options.clock.monotonic() + delay;
      this.options.logger.warn(
        `Pubsub cycle failed, backing off ${delay}ms: ${errorMessage(error)}`
      );
      this.pending = true;
    } finally {
      this.running = false;
    }
    if (this.pending) this.requestCycle();
  }

  /** Stops starting handlers, aborts signals, waits up to `grace`, then stores positions. */
  public async stop(): Promise<void> {
    this.stopController.abort();
    clearTimeout(this.timer);
    this.ready.length = 0;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, this.options.timings.shutdownGrace);
      }),
    ]);
    clearTimeout(timer);
    await this.persist(true).catch(() => {});
  }

  /** Stores in-memory advances: all of them when `force`, else those older than the lazy interval. */
  public async persist(force = false): Promise<void> {
    const now = this.options.clock.monotonic();
    const { lazyPersistInterval } = this.options.timings;
    await this.persistKeys(
      this.options.keys.filter(
        (k) => force || (!k.busy && now - k.persistedAt >= lazyPersistInterval)
      )
    );
  }

  /** Commits after a drain; drains finishing together share one bulk request. */
  private async commit(key: ConsumerKey): Promise<void> {
    this.pendingCommits.add(key);
    while (this.pendingCommits.has(key)) {
      this.flushing ??= this.flushCommits().finally(() => {
        this.flushing = undefined;
      });
      await this.flushing;
    }
  }

  private async flushCommits(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    while (this.pendingCommits.size > 0) {
      const batch = [...this.pendingCommits];
      this.pendingCommits.clear();
      await this.persistKeys(batch).catch((error) => {
        this.options.logger.warn(`Pubsub could not store positions: ${errorMessage(error)}`);
      });
    }
  }

  private async persistKeys(keys: readonly ConsumerKey[]): Promise<void> {
    const now = this.options.clock.monotonic();
    const due = keys.filter(
      (k) => k.kind === 'durable' && k.uuid !== undefined && k.position > k.persisted
    );
    const positions = due.map((k) => ({ key: k.key, uuid: k.uuid as string, seqNo: k.position }));
    const failed = new Set(await advanceCursors(this.options.client, positions));
    due.forEach((k, i) => {
      if (!failed.has(k.key)) {
        k.persisted = Math.max(k.persisted, positions[i].seqNo);
        k.persistedAt = now;
      }
    });
  }

  private async cycle(): Promise<void> {
    const { client, clock, keys } = this.options;
    const now = clock.monotonic();
    const candidates = keys.filter((k) => !k.busy && k.backoffUntil <= now && this.ctx.canRun(k));
    if (candidates.length === 0) return;

    const checkpoint = this.hint ?? (await readCheckpoint(client));
    this.hint = undefined;
    const { uuid } = await requireLogInfo(client);
    const durable = candidates.filter((k) => k.kind === 'durable').map((k) => k.key);
    const { cursors, fence } = await readState(client, durable, uuid);

    const groups = new Map<number, Group>();
    for (const key of candidates) {
      const from =
        key.kind === 'durable'
          ? this.validateDurable(key, cursors.get(key.key), uuid, fence, checkpoint)
          : this.validateBroadcast(key, uuid, fence, checkpoint);
      if (from === undefined || from >= checkpoint) continue;
      const group = groups.get(from) ?? { from, keys: [] };
      group.keys.push(key);
      groups.set(from, group);
    }
    await this.persist();
    this.pump();
    if (groups.size > 0) {
      await this.search([...groups.values()], uuid, checkpoint);
    }
  }

  private async search(groups: Group[], uuid: string, checkpoint: number): Promise<void> {
    const { client } = this.options;
    const searches = groups.flatMap(({ keys, from }) => {
      const topics = [...new Set(keys.map(({ topic }) => topic))];
      // `wait_for_checkpoints` is only read from msearch headers; the client types omit it.
      const header = {
        index: EVENTS_INDEX,
        wait_for_checkpoints: [checkpoint],
        wait_for_checkpoints_timeout: '10s',
        allow_partial_search_results: false,
      };
      const body = {
        query: {
          bool: {
            filter: [
              { terms: { topic: topics } },
              { range: { _seq_no: { gt: from, lte: checkpoint } } },
            ],
          },
        },
        sort: [{ _seq_no: { order: 'asc' as const } }],
        size: PAGE_SIZE,
        seq_no_primary_term: true,
        track_total_hits: false,
        _source: EVENT_FIELDS,
      };
      return [header, body];
    });
    const response = await client.fleet.msearch<EventDoc>({ index: EVENTS_INDEX, searches });
    // ES answers with `responses` like `_msearch`; the client types call it `docs`.
    const items =
      (response as { responses?: Array<MsearchResponseItem<EventDoc>> }).responses ?? response.docs;

    // Bracket: the pages belong to log `uuid` and no deletion passed their start.
    const [after, fence] = await Promise.all([requireLogInfo(client), readFence(client, uuid)]);
    if (after.uuid !== uuid) {
      this.requestCycle();
      return;
    }
    let failure: string | undefined;
    groups.forEach((group, i) => {
      const item = items[i];
      failure ??= itemFailure(item);
      if (itemFailure(item) !== undefined || 'error' in item) return;
      if (fence > group.from) {
        this.requestCycle();
        return;
      }
      const events = item.hits.hits.map((hit) =>
        toStoredEvent(hit._seq_no as number, hit._source as EventDoc)
      );
      // The page covers `(from, scannedTo]` for every topic in the group.
      const short = events.length < PAGE_SIZE;
      const scannedTo = short ? checkpoint : events[events.length - 1].seqNo;
      if (!short) this.requestCycle();
      for (const key of group.keys) {
        const own = events.filter(({ topic }) => topic === key.topic);
        if (own.length === 0) {
          key.position = Math.max(key.position, scannedTo);
        } else {
          key.busy = true;
          this.ready.push({ type: 'events', key, uuid, events: own, scannedTo, more: !short });
        }
      }
    });
    this.pump();
    if (failure !== undefined) {
      throw new Error(`event search failed: ${failure}`);
    }
  }

  /** §5.3: returns the position to read from, or `undefined` when history is lost or regressed. */
  private validateDurable(
    key: ConsumerKey,
    cursor: CursorDoc | undefined,
    uuid: string,
    fence: number,
    checkpoint: number
  ): number | undefined {
    const { client, clock, timings } = this.options;
    if (!cursor) {
      return this.lost(key, { reason: 'state_lost' }, async () => {
        await createCursor(client, { key: key.key, uuid, seqNo: checkpoint });
        key.uuid = undefined;
      });
    }
    if (cursor.index_uuid !== uuid) {
      return this.lost(key, { reason: 'log_replaced', fromSeqNo: cursor.seq_no }, async () => {
        await replaceCursorLog(client, key.key, cursor.index_uuid, uuid);
        key.uuid = undefined;
      });
    }

    // Trust an in-memory scan only within this log and below the checkpoint.
    const inMemory = key.uuid === uuid && key.position <= checkpoint ? key.position : -1;
    const position = Math.max(cursor.seq_no, inMemory);
    key.uuid = uuid;
    key.position = position;
    key.persisted = cursor.seq_no;

    if (position < fence) {
      const lost: PubSubHistoryLost = {
        reason: 'retention',
        fromSeqNo: position + 1,
        toSeqNo: fence,
      };
      return this.lost(key, lost, async () => {
        const failed = await advanceCursors(client, [{ key: key.key, uuid, seqNo: fence }]);
        if (failed.length > 0) throw new Error('cursor update failed');
        key.position = Math.max(key.position, fence);
        key.persisted = Math.max(key.persisted, fence);
      });
    }
    if (position <= checkpoint) {
      key.regressionSince = undefined;
      return position;
    }
    key.regressionSince ??= clock.monotonic();
    if (clock.monotonic() - key.regressionSince < timings.regressionGrace) return undefined;
    const lost: PubSubHistoryLost = {
      reason: 'checkpoint_regression',
      fromSeqNo: checkpoint + 1,
      toSeqNo: position,
    };
    return this.lost(key, lost, async () => {
      await rewindCursor(client, { key: key.key, uuid, seqNo: checkpoint }, cursor.seq_no);
      key.uuid = undefined;
      key.regressionSince = undefined;
    });
  }

  private validateBroadcast(
    key: ConsumerKey,
    uuid: string,
    fence: number,
    checkpoint: number
  ): number | undefined {
    if (key.uuid === uuid && key.position >= fence) return key.position;
    this.options.logger.warn(
      `Pubsub broadcast consumer "${key.consumer}" on topic "${key.topic}" missed events; continuing from the newest.`
    );
    key.uuid = uuid;
    key.position = checkpoint;
    return undefined;
  }

  private lost(key: ConsumerKey, lost: PubSubHistoryLost, recover: () => Promise<void>): undefined {
    key.busy = true;
    this.ready.push({ type: 'lost', key, lost, recover });
    return undefined;
  }

  private pump(): void {
    while (this.inFlight.size < this.options.maxConcurrentHandlers && this.ready.length > 0) {
      const item = this.ready.shift() as WorkItem;
      const run: Promise<void> = runWork(this.ctx, item)
        .catch((error) => {
          this.options.logger.error(`Pubsub drain failed: ${errorMessage(error)}`);
        })
        .finally(() => {
          this.inFlight.delete(run);
          this.pump();
        });
      this.inFlight.add(run);
    }
  }
}
