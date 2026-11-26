/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { elasticsearchClientMock } from '@kbn/core-elasticsearch-client-server-mocks';
import { loggerMock } from '@kbn/logging-mocks';
import { DEFAULT_TIMINGS, type Clock } from './constants';
import { runWork, type ConsumerKey, type DeliveryHandler, type DrainContext } from './drain';
import type { StoredEvent } from './event_store';

const clock: Clock = { monotonic: () => 0, wall: () => 0, random: () => 0.5 };

const createKey = (
  handler: DeliveryHandler,
  kind: 'durable' | 'broadcast' = 'durable'
): ConsumerKey => ({
  key: 'p.c:orders',
  kind,
  topic: 'orders',
  consumer: 'p.c',
  handler,
  uuid: 'u1',
  position: 4,
  persisted: 4,
  persistedAt: 0,
  busy: true,
  backoffUntil: 0,
  attempts: 0,
  invocationStartedAt: undefined,
  lastProgressAt: 0,
  regressionSince: undefined,
});

const events = (seqNos: number[]): StoredEvent[] =>
  seqNos.map((seqNo) => ({
    seqNo,
    topic: 'orders',
    publisher: 'p',
    id: `e${seqNo}`,
    acceptedAt: 'at',
    serializedData: `{"n":${seqNo}}`,
  }));

const createContext = (overrides: Partial<DrainContext> = {}): DrainContext => ({
  client: elasticsearchClientMock.createElasticsearchClient(),
  logger: loggerMock.create(),
  clock,
  timings: DEFAULT_TIMINGS,
  stopSignal: new AbortController().signal,
  canRun: () => true,
  requeue: jest.fn(),
  commit: jest.fn().mockResolvedValue(undefined),
  requestCycle: jest.fn(),
  ...overrides,
});

describe('runWork', () => {
  it('delivers in order, advances to the scanned position and commits', async () => {
    const seen: string[] = [];
    const key = createKey((event, { attempt }) => {
      seen.push(`${event.id}#${attempt}`);
    });
    const ctx = createContext();
    await runWork(ctx, {
      type: 'events',
      key,
      uuid: 'u1',
      events: events([5, 7]),
      scannedTo: 9,
      more: false,
    });
    expect(seen).toEqual(['e5#1', 'e7#1']);
    expect(key.position).toBe(9);
    expect(key.busy).toBe(false);
    expect(ctx.commit).toHaveBeenCalledWith(key);
  });

  it('stops at a failing durable event, backs off, and keeps the position before it', async () => {
    const key = createKey((event) => {
      if (event.id === 'e7') throw new Error('boom');
    });
    const ctx = createContext();
    await runWork(ctx, {
      type: 'events',
      key,
      uuid: 'u1',
      events: events([5, 7, 8]),
      scannedTo: 9,
      more: false,
    });
    expect(key.position).toBe(5);
    expect(key.attempts).toBe(1);
    expect(key.backoffUntil).toBeGreaterThan(0);
    expect(ctx.requestCycle).toHaveBeenCalledWith(key.backoffUntil);
    expect(ctx.client.update).toHaveBeenCalledWith(
      expect.objectContaining({
        script: expect.objectContaining({
          params: expect.objectContaining({
            retry: expect.objectContaining({ head_seq_no: 7, attempts: 1 }),
          }),
        }),
      })
    );
  });

  it('logs and skips a failing broadcast event', async () => {
    const key = createKey((event) => {
      if (event.id === 'e5') throw new Error('boom');
    }, 'broadcast');
    const ctx = createContext();
    await runWork(ctx, {
      type: 'events',
      key,
      uuid: 'u1',
      events: events([5, 7]),
      scannedTo: 7,
      more: false,
    });
    expect(key.position).toBe(7);
    expect(ctx.logger.error).toHaveBeenCalled();
  });

  it('does not start a handler for a key this node no longer owns', async () => {
    const handler = jest.fn();
    const key = createKey(handler);
    await runWork(createContext({ canRun: () => false }), {
      type: 'events',
      key,
      uuid: 'u1',
      events: events([5]),
      scannedTo: 5,
      more: false,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(key.position).toBe(4);
  });

  it('fails a handler that exceeds the timeout, after it settles', async () => {
    jest.useFakeTimers();
    let release: () => void = () => {};
    const key = createKey(
      (_event, { signal }) =>
        new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => undefined);
        })
    );
    const ctx = createContext();
    const done = runWork(ctx, {
      type: 'events',
      key,
      uuid: 'u1',
      events: events([5]),
      scannedTo: 5,
      more: false,
    });
    jest.advanceTimersByTime(DEFAULT_TIMINGS.handlerTimeout + 1);
    expect(key.busy).toBe(true);
    release();
    await done;
    jest.useRealTimers();
    expect(key.attempts).toBe(1);
    expect(key.position).toBe(4);
  });

  it('calls onHistoryLost before moving the cursor, and retries if the hook fails', async () => {
    const order: string[] = [];
    const recover = jest.fn(async () => {
      order.push('recover');
    });
    let fail = true;
    const key = {
      ...createKey(jest.fn()),
      onHistoryLost: async () => {
        order.push('hook');
        if (fail) throw new Error('not yet');
      },
    };
    const lost = { reason: 'retention' as const, fromSeqNo: 5, toSeqNo: 9 };
    const ctx = createContext();
    await runWork(ctx, { type: 'lost', key, lost, recover });
    expect(recover).not.toHaveBeenCalled();
    expect(key.attempts).toBe(1);
    fail = false;
    await runWork(ctx, { type: 'lost', key, lost, recover });
    expect(order).toEqual(['hook', 'hook', 'recover']);
    expect(ctx.logger.error).toHaveBeenCalledWith(expect.stringMatching(/reason: retention/));
  });
});
