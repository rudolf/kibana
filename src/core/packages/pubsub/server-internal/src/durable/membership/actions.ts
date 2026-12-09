/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { errorMessage, STATE_INDEX } from '../constants';
import { statusCode } from '../indices';
import { nodeId } from '../state_store';
import type { MembershipActions } from './next';
import type { ViewDoc } from './state';

/** Version of a heartbeat Elasticsearch acknowledged, for a conditional leave. */
export interface NodeDocVersion {
  readonly seqNo: number;
  readonly primaryTerm: number;
}

export interface MembershipDeps {
  readonly client: ElasticsearchClient;
  readonly kibanaUuid: string;
  readonly kibanaVersion: string;
  /** Keys to advertise once a view has been read. */
  readonly advertised: () => readonly string[];
  readonly now: () => number;
  readonly wall: () => number;
  /** Receives the version of every acknowledged heartbeat, also one whose step is dropped at stop. */
  readonly onAck: (version: NodeDocVersion | undefined) => void;
}

const readView = async (client: ElasticsearchClient, signal?: AbortSignal): Promise<ViewDoc[]> => {
  const response = await client.search<{ keys: string[]; last_seen: string }>(
    {
      index: STATE_INDEX,
      query: { term: { type: 'node' } },
      size: 10_000,
      seq_no_primary_term: true,
      track_total_hits: true,
      _source: ['keys', 'last_seen'],
    },
    { signal }
  );
  const { total, hits } = response.hits;
  const count = typeof total === 'number' ? total : total?.value ?? 0;
  // A partial view would age or drop peers that are alive.
  if (response.timed_out || response._shards.failed > 0 || count > hits.length) {
    throw new Error('incomplete membership view');
  }
  return hits.flatMap(({ _id, _seq_no, _source }) =>
    _id && _source && _seq_no !== undefined
      ? [
          {
            id: _id.slice('node:'.length),
            seqNo: _seq_no,
            keys: _source.keys,
            lastSeen: _source.last_seen,
          },
        ]
      : []
  );
};

/**
 * The Elasticsearch side of the machine: one search, one index write. Neither throws. The
 * driver starts no step once stopped, so no heartbeat is sent after a stop. A heartbeat in
 * flight at the stop is not aborted (Elasticsearch may have applied it already): the machine
 * ends when it has been answered, and `onAck` has its version for the leave.
 */
export const membershipActions = ({
  client,
  kibanaUuid,
  kibanaVersion,
  advertised,
  now,
  wall,
  onAck,
}: MembershipDeps): MembershipActions => ({
  viewRead: async (signal) => {
    try {
      const docs = await readView(client, signal);
      return { type: 'view_read', at: now(), wall: wall(), docs };
    } catch (error) {
      return { type: 'view_failed', error: errorMessage(error) };
    }
  },
  heartbeat: (hasView) => async () => {
    const keys = hasView ? [...advertised()] : [];
    try {
      const response = await client.index({
        index: STATE_INDEX,
        id: nodeId(kibanaUuid),
        document: {
          type: 'node',
          keys,
          last_seen: new Date(wall()).toISOString(),
          kibana_version: kibanaVersion,
        },
        require_alias: true,
      });
      const { _seq_no: seqNo, _primary_term: primaryTerm } = response;
      onAck(seqNo !== undefined && primaryTerm !== undefined ? { seqNo, primaryTerm } : undefined);
      return { type: 'heartbeat_acked', at: now(), advertised: keys.length > 0 };
    } catch (error) {
      return { type: 'heartbeat_failed', error: errorMessage(error) };
    }
  },
});

/**
 * Deletes this node's doc, conditional on its last acknowledged heartbeat (a restart may have
 * rewritten it). Call it only once the machine has ended: no heartbeat is in flight then.
 */
export const leave = async (
  client: ElasticsearchClient,
  kibanaUuid: string,
  written: NodeDocVersion | undefined
): Promise<void> => {
  if (!written) return;
  try {
    await client.delete({
      index: STATE_INDEX,
      id: nodeId(kibanaUuid),
      if_seq_no: written.seqNo,
      if_primary_term: written.primaryTerm,
    });
  } catch (error) {
    if (statusCode(error) !== 404 && statusCode(error) !== 409) {
      throw error;
    }
  }
};
