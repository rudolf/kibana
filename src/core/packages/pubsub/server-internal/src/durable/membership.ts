/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { STATE_INDEX, type Clock, type DurableTimings } from './constants';
import { nodeId } from './state_store';
import { statusCode } from './indices';

interface NodeDoc {
  readonly type: 'node';
  readonly keys: readonly string[];
  readonly last_seen: string;
  readonly kibana_version: string;
}

interface Peer {
  readonly seqNo: number;
  /** Monotonic time the doc's `_seq_no` last changed; `-Infinity` for a stale doc. */
  readonly changedAt: number;
  readonly keys: ReadonlySet<string>;
}

export interface MembershipOptions {
  readonly client: ElasticsearchClient;
  readonly kibanaUuid: string;
  readonly kibanaVersion: string;
  readonly clock: Clock;
  readonly timings: DurableTimings;
  /** Cluster-scope keys this node offers to run now (none on UI nodes; hung keys excluded). */
  readonly advertisedKeys: () => readonly string[];
}

/** Pinned wire format: every version must rank `(key, instance)` pairs identically. */
export const rendezvousScore = (key: string, kibanaUuid: string): string =>
  createHash('sha256').update(`${key}\n${kibanaUuid}`).digest('hex');

/**
 * Heartbeats this node and keeps a local view of live peers. Ownership is rendezvous hashing over
 * that view; nodes never agree on it, they usually converge on it.
 */
export class Membership {
  private lastAck: number | undefined;
  private firstAck: number | undefined;
  private peers = new Map<string, Peer>();
  /** Monotonic time of the last successful, complete view read; peers age only up to it. */
  private viewAt = -Infinity;
  /** Version of this node's last acknowledged heartbeat, for a conditional `leave`. */
  private written: { seqNo: number; primaryTerm: number } | undefined;

  constructor(private readonly options: MembershipOptions) {}

  /** Writes `node:<kibanaUuid>`. Rejects on failure; self-liveness then lapses. */
  public async heartbeat(): Promise<void> {
    const { client, kibanaUuid, kibanaVersion, clock } = this.options;
    const document: NodeDoc = {
      type: 'node',
      keys: [...this.options.advertisedKeys()],
      last_seen: new Date(clock.wall()).toISOString(),
      kibana_version: kibanaVersion,
    };
    const response = await client.index({
      index: STATE_INDEX,
      id: nodeId(kibanaUuid),
      document,
      require_alias: true,
    });
    const { _seq_no: seqNo, _primary_term: primaryTerm } = response;
    this.written =
      seqNo !== undefined && primaryTerm !== undefined ? { seqNo, primaryTerm } : undefined;
    const now = clock.monotonic();
    // Regaining liveness is a re-join: wait one interval so peers' fresh heartbeats show up in
    // the view before claiming keys (else every node recovering from ES 429s claims every key).
    if (!this.isSelfAlive()) {
      this.firstAck = now;
    }
    this.lastAck = now;
  }

  /** Reads all node docs. On failure the previous view is kept and nobody ages. */
  public async refreshView(): Promise<void> {
    const { client, clock, timings, kibanaUuid } = this.options;
    const response = await client.search<NodeDoc>({
      index: STATE_INDEX,
      query: { term: { type: 'node' } },
      size: 10_000,
      seq_no_primary_term: true,
      track_total_hits: true,
      _source: ['keys', 'last_seen'],
    });
    const { total } = response.hits;
    const count = typeof total === 'number' ? total : total?.value ?? 0;
    if (count > response.hits.hits.length) {
      throw new Error('incomplete membership view');
    }
    const now = clock.monotonic();
    const next = new Map<string, Peer>();
    for (const hit of response.hits.hits) {
      const id = hit._id?.slice('node:'.length);
      if (!id || id === kibanaUuid || !hit._source || hit._seq_no === undefined) {
        continue;
      }
      const seqNo = hit._seq_no as number;
      const previous = this.peers.get(id);
      let changedAt = previous?.seqNo === seqNo ? previous.changedAt : now;
      if (!previous && clock.wall() - Date.parse(hit._source.last_seen) > timings.staleDocAge) {
        changedAt = -Infinity;
      }
      next.set(id, { seqNo, changedAt, keys: new Set(hit._source.keys) });
    }
    this.peers = next;
    this.viewAt = now;
  }

  /** Only a node whose heartbeat was recently acknowledged starts handlers. */
  public isSelfAlive(): boolean {
    const { clock, timings } = this.options;
    return (
      this.lastAck !== undefined && clock.monotonic() - this.lastAck <= timings.selfLivenessTimeout
    );
  }

  /** True once alive and one heartbeat interval past the first acknowledged heartbeat. */
  public isActive(): boolean {
    const { clock, timings } = this.options;
    return (
      this.isSelfAlive() &&
      this.firstAck !== undefined &&
      clock.monotonic() - this.firstAck >= timings.heartbeatInterval
    );
  }

  /** Whether this node is the rendezvous owner of `key` in its current view. */
  public owns(key: string): boolean {
    if (!this.isActive() || !this.options.advertisedKeys().includes(key)) {
      return false;
    }
    const { timings, kibanaUuid } = this.options;
    const mine = rendezvousScore(key, kibanaUuid);
    for (const [id, peer] of this.peers) {
      // A failed view read does not age peers: a view outage never steals keys.
      const alive = this.viewAt - peer.changedAt < timings.peerLivenessTimeout;
      if (alive && peer.keys.has(key) && rendezvousScore(key, id) > mine) {
        return false;
      }
    }
    return true;
  }

  /**
   * Deletes this node's doc so peers take over without waiting for liveness to lapse. Conditional
   * on our last heartbeat, so a slow delete cannot remove the doc of a restart with the same uuid.
   */
  public async leave(): Promise<void> {
    if (!this.written) return;
    try {
      await this.options.client.delete({
        index: STATE_INDEX,
        id: nodeId(this.options.kibanaUuid),
        if_seq_no: this.written.seqNo,
        if_primary_term: this.written.primaryTerm,
      });
    } catch (error) {
      if (statusCode(error) !== 404 && statusCode(error) !== 409) {
        throw error;
      }
    }
  }
}
