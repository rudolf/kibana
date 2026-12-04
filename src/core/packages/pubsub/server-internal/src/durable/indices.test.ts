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

/** What an operator is told about one index without the other. */
const incomplete = (found: string) => ({
  type: 'unusable',
  reason:
    `Pubsub storage is incomplete (${found}). ` +
    `Restore both "${EVENTS}" and "${STATE}" or delete both`,
});

describe('ensureStorage', () => {
  const responseError = (statusCode: number, type = 'error', reason = '') =>
    new errors.ResponseError(
      elasticsearchClientMock.createApiResponse({ statusCode, body: { error: { type, reason } } })
    );
  /** What Elasticsearch answers a create whose alias already has a write index. */
  const secondWriteIndex = (alias: string) =>
    responseError(
      500,
      'illegal_state_exception',
      `alias [${alias}] has more than one write index [${alias}-a,${alias}-b]`
    );

  /** Elasticsearch scripted in memory: which aliases exist, and what creating one does. */
  const setup = (existing: string[] = []) => {
    const client = elasticsearchClientMock.createElasticsearchClient();
    const es = {
      aliases: new Set(existing),
      indices: new Set<string>(),
      /** What the events alias resolves to. */
      generations: [`${EVENTS}-g1`],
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
      if (es.aliases.has(alias)) throw secondWriteIndex(alias);
      es.aliases.add(alias);
      return { acknowledged: true };
    }) as never);
    client.cluster.health.mockImplementation((async ({ index }: { index: string }) => ({
      timed_out: es.unreadable.has(index),
    })) as never);
    client.indices.getSettings.mockImplementation((async () =>
      Object.fromEntries(
        es.generations.map((index, i) => [
          index,
          { settings: { 'index.uuid': `u${i + 1}`, 'index.number_of_shards': String(es.shards) } },
        ])
      )) as never);
    const sleep = jest.fn(async () => {});
    const ensure = () => ensureStorage({ client, serverless: false, grace: 3_000, sleep });
    return { client, es, sleep, ensure };
  };

  it('creates both indices with their aliases on first use, then waits until they are readable', async () => {
    const { client, es, ensure } = setup();
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect([...es.aliases]).toEqual([STATE, EVENTS]);
    // The alias is created with its index, as its only write index.
    expect(client.indices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        index: expect.stringMatching(/^\.kibana-pubsub-events-[0-9a-f]{12}$/),
        aliases: { [EVENTS]: { is_hidden: true, is_write_index: true } },
      })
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

  it('names every generation it creates differently', async () => {
    const names = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const { client, ensure } = setup();
      await ensure();
      client.indices.create.mock.calls.forEach(([args]) => names.add(String(args?.index)));
    }
    expect(names.size).toBe(6);
  });

  it("treats a concurrent creator as success: the alias took the peer's index, not a second one", async () => {
    const { client, es, ensure } = setup();
    // A peer creates both after this node saw neither.
    client.indices.create.mockImplementationOnce(async () => {
      es.aliases.add(STATE).add(EVENTS);
      throw secondWriteIndex(STATE);
    });
    expect(await ensure()).toEqual({ type: 'ready', uuid: 'u1' });
    expect([...es.aliases]).toEqual([STATE, EVENTS]);
  });

  it('rejects on any other failure to create', async () => {
    const { client, ensure } = setup();
    client.indices.create.mockRejectedValue(responseError(500, 'illegal_state_exception', 'other'));
    await expect(ensure()).rejects.toThrow();
  });

  it('reports an events alias that resolves to several indices: there is no single log', async () => {
    const { es, ensure } = setup([EVENTS, STATE]);
    es.generations.push(`${EVENTS}-g2`);
    expect(await ensure()).toEqual({
      type: 'unusable',
      reason: `"${EVENTS}" must resolve to exactly one index, not to ${EVENTS}-g1, ${EVENTS}-g2`,
    });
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
    ['the events index is lost', [STATE], 'events: missing, state: alias'],
    ['the state index is lost', [EVENTS], 'events: alias, state: missing'],
  ])(
    'reports incomplete storage after the grace when %s, creating nothing',
    async (_, existing, found) => {
      const { client, sleep, ensure } = setup(existing);
      expect(await ensure()).toEqual(incomplete(found));
      expect(sleep).toHaveBeenCalledTimes(3);
      expect(client.indices.create).not.toHaveBeenCalled();
    }
  );

  it('reports a name taken by a concrete index as incomplete storage', async () => {
    const { es, ensure } = setup([STATE]);
    es.indices.add(EVENTS);
    expect(await ensure()).toEqual(incomplete('events: invalid, state: alias'));
  });

  it('creates at most once: storage still missing after creating is incomplete, not a loop', async () => {
    const { client, ensure } = setup();
    // Both creates lose a race, yet no alias shows up.
    client.indices.create.mockImplementation(async ({ aliases = {} }) => {
      throw secondWriteIndex(Object.keys(aliases)[0]);
    });
    expect(await ensure()).toEqual(incomplete('events: missing, state: missing'));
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
    expect(await ensure()).toEqual({
      type: 'unusable',
      reason: `Index "${EVENTS}" has 2 shards; exactly 1 is required`,
    });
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
    expect(outcome).toMatchObject({ type: 'unusable' });
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});
