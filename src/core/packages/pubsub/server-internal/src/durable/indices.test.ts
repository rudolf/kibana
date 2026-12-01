/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { errors } from '@elastic/elasticsearch';
import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { classifyStorage, ensureStorage, type StorageState } from './indices';

const EVENTS = '.kibana-pubsub-events';
const STATE = '.kibana-pubsub-state';

describe('classifyStorage', () => {
  it.each<[StorageState, StorageState, ReturnType<typeof classifyStorage>]>([
    ['missing', 'missing', 'create'],
    ['alias', 'alias', 'ready'],
    ['alias', 'missing', 'incomplete'],
    ['missing', 'alias', 'incomplete'],
    ['invalid', 'missing', 'incomplete'],
    ['missing', 'invalid', 'incomplete'],
    ['invalid', 'alias', 'incomplete'],
    ['alias', 'invalid', 'incomplete'],
    ['invalid', 'invalid', 'incomplete'],
  ])('events %s, state %s → %s', (events, state, expected) => {
    expect(classifyStorage(events, state)).toBe(expected);
  });
});

describe('ensureStorage', () => {
  const responseError = (statusCode: number, type = 'error') =>
    new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({ statusCode, body: { error: { type } } })
    );

  /** Elasticsearch scripted in memory: which aliases exist, and what creating one does. */
  const setup = (existing: string[] = []) => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    const es = {
      aliases: new Set(existing),
      indices: new Set<string>(),
      shards: 1,
      /** Indices whose primary is not active. */
      unreadable: new Set<string>(),
    };
    client.indices.existsAlias.mockImplementation((async ({ name }: { name: string }) =>
      es.aliases.has(name)) as never);
    client.indices.exists.mockImplementation((async ({ index }: { index: string }) =>
      es.indices.has(index)) as never);
    client.indices.create.mockImplementation((async ({ aliases }: { aliases: object }) => {
      const [alias] = Object.keys(aliases);
      if (es.aliases.has(alias)) throw responseError(400, 'resource_already_exists_exception');
      es.aliases.add(alias);
      return { acknowledged: true };
    }) as never);
    client.cluster.health.mockImplementation((async ({ index }: { index: string }) => ({
      timed_out: es.unreadable.has(index),
    })) as never);
    client.indices.getSettings.mockImplementation((async () => ({
      [`${EVENTS}-1`]: {
        settings: { 'index.uuid': 'u1', 'index.number_of_shards': String(es.shards) },
      },
    })) as never);
    const sleep = jest.fn(async () => {});
    const ensure = () => ensureStorage({ client, serverless: false, grace: 3_000, sleep });
    return { client, es, sleep, ensure };
  };

  it('creates both indices with their aliases on first use, then waits until they are readable', async () => {
    const { client, es, ensure } = setup();
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect([...es.aliases]).toEqual([STATE, EVENTS]);
    expect(client.indices.create).toHaveBeenCalledWith(
      expect.objectContaining({ index: `${EVENTS}-1`, aliases: { [EVENTS]: { is_hidden: true } } })
    );
    // An active shard per index, not a status: a new index is yellow before its primary starts.
    expect(client.cluster.health.mock.calls).toEqual(
      [EVENTS, STATE].map((index) => [
        { index, wait_for_active_shards: 1, timeout: '10s' },
        { ignore: [408] },
      ])
    );
    expect(client.cluster.health.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.indices.create.mock.invocationCallOrder[1]
    );
  });

  it('is idempotent: existing storage is only checked', async () => {
    const { client, ensure } = setup([EVENTS, STATE]);
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect(client.indices.create).not.toHaveBeenCalled();
    expect(client.cluster.health).toHaveBeenCalledTimes(4);
  });

  it('treats a concurrent creator as success', async () => {
    const { client, es, ensure } = setup();
    // A peer creates both after this node saw neither.
    client.indices.create.mockImplementationOnce(async () => {
      es.aliases.add(STATE).add(EVENTS);
      throw responseError(400, 'resource_already_exists_exception');
    });
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
  });

  it('waits for a peer that is between its two creates instead of reporting lost storage', async () => {
    const { client, es, sleep, ensure } = setup([STATE]);
    sleep
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        es.aliases.add(EVENTS);
      });
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(client.indices.create).not.toHaveBeenCalled();
  });

  it.each([
    ['the events index is lost', [STATE], { events: 'missing', state: 'alias' }],
    ['the state index is lost', [EVENTS], { events: 'alias', state: 'missing' }],
  ])(
    'reports incomplete storage after the grace when %s, creating nothing',
    async (_, existing, found) => {
      const { client, sleep, ensure } = setup(existing);
      expect(await ensure()).toEqual({ type: 'storage_incomplete', ...found });
      expect(sleep).toHaveBeenCalledTimes(3);
      expect(client.indices.create).not.toHaveBeenCalled();
    }
  );

  it('reports a name taken by a concrete index as incomplete storage', async () => {
    const { es, ensure } = setup([STATE]);
    es.indices.add(EVENTS);
    expect(await ensure()).toEqual({
      type: 'storage_incomplete',
      events: 'invalid',
      state: 'alias',
    });
  });

  it('creates at most once: storage still missing after creating is incomplete, not a loop', async () => {
    const { client, ensure } = setup();
    // The concrete indices exist without their aliases.
    client.indices.create.mockRejectedValue(
      responseError(400, 'resource_already_exists_exception')
    );
    expect(await ensure()).toEqual({
      type: 'storage_incomplete',
      events: 'missing',
      state: 'missing',
    });
    expect(client.indices.create).toHaveBeenCalledTimes(2);
  });

  it.each([EVENTS, STATE])('is retryable while %s has no active primary yet', async (index) => {
    const { es, ensure } = setup([EVENTS, STATE]);
    es.unreadable.add(index);
    expect(await ensure()).toEqual({
      type: 'retryable',
      error: 'pubsub indices are not readable after 10s',
    });
  });

  it('reports an events index with more than one shard', async () => {
    const { es, ensure } = setup([EVENTS, STATE]);
    es.shards = 2;
    expect(await ensure()).toEqual({ type: 'wrong_shard_count', shards: 2 });
  });

  it('reports a transient Elasticsearch failure as retryable and rejects on any other', async () => {
    const { client, ensure } = setup();
    client.indices.existsAlias.mockRejectedValueOnce(responseError(503));
    expect(await ensure()).toMatchObject({ type: 'retryable' });
    client.indices.create.mockRejectedValueOnce(responseError(400, 'illegal_argument_exception'));
    await expect(ensure()).rejects.toThrow();
  });

  it('stops polling when Kibana stops', async () => {
    const { client, sleep } = setup([STATE]);
    const stop = new AbortController();
    sleep.mockImplementation(async () => stop.abort());
    const outcome = await ensureStorage({
      client,
      serverless: false,
      grace: 60_000,
      sleep,
      signal: stop.signal,
    });
    expect(outcome).toMatchObject({ type: 'storage_incomplete' });
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});
