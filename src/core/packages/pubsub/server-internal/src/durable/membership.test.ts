/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { DEFAULT_TIMINGS, type Clock } from './constants';
import { Membership, rendezvousScore } from './membership';

const createClock = () => {
  const state = { monotonic: 0, wall: Date.parse('2026-01-01T00:00:00Z') };
  const clock: Clock = {
    monotonic: () => state.monotonic,
    wall: () => state.wall,
    random: () => 0.5,
  };
  const advance = (ms: number) => {
    state.monotonic += ms;
    state.wall += ms;
  };
  return { clock, state, advance };
};

const view = (peers: Array<{ id: string; seqNo: number; keys: string[]; lastSeen?: string }>) =>
  ({
    hits: {
      hits: peers.map(({ id, seqNo, keys, lastSeen }) => ({
        _index: '.kibana-pubsub-state',
        _id: `node:${id}`,
        _seq_no: seqNo,
        _source: { keys, last_seen: lastSeen ?? '2026-01-01T00:00:00Z' },
      })),
    },
  } as never);

/** Finds a key that `winner` wins against `loser`. */
const keyWonBy = (winner: string, loser: string): string => {
  for (let i = 0; ; i++) {
    const key = `c${i}:t`;
    if (rendezvousScore(key, winner) > rendezvousScore(key, loser)) return key;
  }
};

describe('Membership', () => {
  const setup = (keys: string[]) => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    const { clock, advance } = createClock();
    const membership = new Membership({
      client,
      clock,
      timings: DEFAULT_TIMINGS,
      kibanaUuid: 'me',
      kibanaVersion: '9.7.0',
      advertisedKeys: () => keys,
    });
    return { client, membership, advance };
  };

  it('pins the rendezvous wire format', () => {
    // sha256("a.b:topic\nnode-1"): every Kibana version must rank nodes identically.
    expect(rendezvousScore('a.b:topic', 'node-1')).toBe(
      'c4581cc606a523710b272b277051a43f07d2dbef5f35641384ac51bc9b69a8cf'
    );
  });

  it('owns nothing before joining, and joins one heartbeat interval after the first ack', async () => {
    const { membership, advance } = setup(['k']);
    expect(membership.owns('k')).toBe(false);
    await membership.heartbeat();
    expect(membership.owns('k')).toBe(false);
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    expect(membership.owns('k')).toBe(true);
  });

  it('stops owning keys when its own heartbeats are not acknowledged', async () => {
    const { client, membership, advance } = setup(['k']);
    await membership.heartbeat();
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    expect(membership.owns('k')).toBe(true);
    client.index.mockRejectedValue(new Error('429'));
    await expect(membership.heartbeat()).rejects.toThrow();
    advance(DEFAULT_TIMINGS.selfLivenessTimeout);
    expect(membership.owns('k')).toBe(false);

    // Recovery is a re-join: one more interval before owning again.
    client.index.mockResolvedValue({} as never);
    await membership.heartbeat();
    expect(membership.owns('k')).toBe(false);
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    expect(membership.owns('k')).toBe(true);
  });

  it('yields a key to a live peer with a higher score until the peer stops heartbeating', async () => {
    const key = keyWonBy('peer', 'me');
    const { client, membership, advance } = setup([key]);
    await membership.heartbeat();
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    client.search.mockResolvedValue(view([{ id: 'peer', seqNo: 1, keys: [key] }]));
    await membership.refreshView();
    expect(membership.owns(key)).toBe(false);

    // Seq_no unchanged across successful reads for the liveness timeout: the peer is dead.
    for (
      let t = 0;
      t < DEFAULT_TIMINGS.peerLivenessTimeout;
      t += DEFAULT_TIMINGS.heartbeatInterval
    ) {
      advance(DEFAULT_TIMINGS.heartbeatInterval);
      await membership.heartbeat();
      await membership.refreshView();
    }
    expect(membership.owns(key)).toBe(true);
  });

  it('keeps the previous view and ages nobody when a view read fails', async () => {
    const key = keyWonBy('peer', 'me');
    const { client, membership, advance } = setup([key]);
    await membership.heartbeat();
    client.search.mockResolvedValueOnce(view([{ id: 'peer', seqNo: 1, keys: [key] }]));
    await membership.refreshView();
    advance(DEFAULT_TIMINGS.peerLivenessTimeout - 1);
    await membership.heartbeat();
    client.search.mockRejectedValueOnce(new Error('503'));
    await expect(membership.refreshView()).rejects.toThrow();
    expect(membership.owns(key)).toBe(false);
    client.search.mockResolvedValueOnce(view([{ id: 'peer', seqNo: 2, keys: [key] }]));
    advance(10);
    await membership.refreshView();
    expect(membership.owns(key)).toBe(false);
  });

  it('ages peers only up to the last successful view, so a view outage never steals keys', async () => {
    const key = keyWonBy('peer', 'me');
    const { client, membership, advance } = setup([key]);
    await membership.heartbeat();
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    client.search.mockResolvedValueOnce(view([{ id: 'peer', seqNo: 1, keys: [key] }]));
    await membership.refreshView();
    client.search.mockRejectedValue(new Error('503'));
    for (
      let t = 0;
      t < 3 * DEFAULT_TIMINGS.peerLivenessTimeout;
      t += DEFAULT_TIMINGS.heartbeatInterval
    ) {
      advance(DEFAULT_TIMINGS.heartbeatInterval);
      await membership.heartbeat();
      await expect(membership.refreshView()).rejects.toThrow();
    }
    expect(membership.owns(key)).toBe(false);
  });

  it('treats an incomplete view as a failed read', async () => {
    const { client, membership } = setup([]);
    client.search.mockResolvedValueOnce({ hits: { total: { value: 2 }, hits: [] } } as never);
    await expect(membership.refreshView()).rejects.toThrow(/incomplete/);
  });

  it('ignores a peer doc first seen with a stale last_seen, and peers not advertising the key', async () => {
    const key = keyWonBy('ghost', 'me');
    const { client, membership, advance } = setup([key]);
    await membership.heartbeat();
    advance(DEFAULT_TIMINGS.heartbeatInterval);
    client.search.mockResolvedValue(
      view([
        { id: 'ghost', seqNo: 1, keys: [key], lastSeen: '2025-12-31T23:00:00Z' },
        { id: 'other', seqNo: 1, keys: [] },
      ])
    );
    await membership.refreshView();
    expect(membership.owns(key)).toBe(true);
  });

  it('deletes its own doc on leave, conditional on its last heartbeat', async () => {
    const { client, membership } = setup([]);
    await membership.leave();
    expect(client.delete).not.toHaveBeenCalled();

    client.index.mockResolvedValueOnce({ _seq_no: 7, _primary_term: 2 } as never);
    await membership.heartbeat();
    client.delete.mockRejectedValueOnce({ meta: { statusCode: 409 } });
    await expect(membership.leave()).resolves.toBeUndefined();
    expect(client.delete).toHaveBeenCalledWith({
      index: '.kibana-pubsub-state',
      id: 'node:me',
      if_seq_no: 7,
      if_primary_term: 2,
    });
  });
});
