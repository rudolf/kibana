/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { loggerMock } from '@kbn/logging-mocks';
import { SLOW_COMMIT_WARNING, SLOW_DELIVER_WARNING } from './constants';
import { createEventLogger, type StepEvent } from './log_events';

const specs = new Map([
  ['p.c:orders', { consumer: 'p.c', scope: 'cluster' as const, topic: 'orders' }],
]);

describe('createEventLogger', () => {
  it.each<[string, StepEvent, 'debug' | 'warn' | 'error' | null, RegExp | undefined]>([
    ['initial is silent', { type: 'initial' }, null, undefined],
    ['startup storageReady is silent', { type: 'storageReady', indexUuid: 'u1' }, null, undefined],
    ['startup active is silent', { type: 'active' }, null, undefined],
    [
      'startup retrying warns',
      { type: 'retrying', attempt: 2, delay: 1_500, error: '503' },
      'warn',
      /startup failed \(attempt 2\), retrying in 1500ms: 503/,
    ],
    [
      'startup disabled errors',
      { type: 'disabled', reason: 'incomplete' },
      'error',
      /startup failed: incomplete.*disabled on this node/,
    ],
    ['membership viewRead is silent', { type: 'viewRead' }, null, undefined],
    [
      'membership viewFailed warns',
      { type: 'viewFailed', error: 'timeout' },
      'warn',
      /membership read failed: timeout/,
    ],
    ['membership heartbeatAcked is silent', { type: 'heartbeatAcked' }, null, undefined],
    [
      'membership heartbeatFailed warns',
      { type: 'heartbeatFailed', error: '429' },
      'warn',
      /heartbeat failed: 429/,
    ],
    [
      'consumption cycleFailed with delay warns',
      [{ type: 'cycleFailed', error: '503', delay: 500 }],
      'warn',
      /cycle failed, backing off 500ms: 503/,
    ],
    [
      'consumption consumerStopped errors',
      [{ type: 'consumerStopped', id: 'p.c:orders', reason: 'missing' }],
      'error',
      /Pubsub consumer "p.c" \(scope: cluster\) on topic "orders" stopped: missing/,
    ],
    [
      'consumption consumerFailed warns',
      [
        {
          type: 'consumerFailed',
          failure: {
            id: 'p.c:orders',
            what: 'handling event "e1"',
            error: 'boom',
            timedOut: false,
            attempt: 1,
            delay: 2500,
          },
        },
      ],
      'warn',
      /failed handling event "e1" \(attempt 1\), retrying in 2500ms: boom/,
    ],
    [
      'consumption consumerStuck warns',
      [{ type: 'consumerStuck', id: 'p.c:orders' }],
      'warn',
      /is not progressing/,
    ],
    [
      'consumption fast committed is silent',
      [{ type: 'committed', duration: SLOW_COMMIT_WARNING }],
      null,
      undefined,
    ],
    [
      'consumption slow committed warns',
      [{ type: 'committed', duration: SLOW_COMMIT_WARNING + 1 }],
      'warn',
      /took .* to store positions/,
    ],
    [
      'consumption unsavedAtShutdown errors',
      [
        {
          type: 'unsavedAtShutdown',
          candidate: { id: 'p.c:orders', indexUuid: 'u1', position: 9 },
        },
      ],
      'error',
      /could not store its position 9 at shutdown/,
    ],
    [
      'consumption fast delivered logs debug',
      [{ type: 'delivered', duration: 10, slowest: 'p.c:orders' }],
      'debug',
      /DELIVER took 10ms/,
    ],
    [
      'consumption slow delivered warns with slowest consumer',
      [{ type: 'delivered', duration: SLOW_DELIVER_WARNING + 1, slowest: 'p.c:orders' }],
      'warn',
      /slowest: Pubsub consumer "p.c"/,
    ],
  ])('%s', (_, event, level, pattern) => {
    const logger = loggerMock.create();
    const logEvent = createEventLogger(logger, specs);
    logEvent(event);
    if (level === null || pattern === undefined) {
      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    } else {
      expect(logger[level]).toHaveBeenCalledWith(expect.stringMatching(pattern));
    }
  });

  it('counts replay overlaps across events on this node', () => {
    const logger = loggerMock.create();
    const logEvent = createEventLogger(logger, specs);
    logEvent([
      { type: 'replayDetected', replay: { id: 'p.c:orders', signal: 'noop', position: 5 } },
      { type: 'replayDetected', replay: { id: 'p.c:orders', signal: 'ahead', position: 9 } },
    ]);
    expect(logger.warn).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/position 5 it stored was saved already.*so far: 1\)/)
    );
    expect(logger.warn).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/saved position moved to 9 while this node ran it.*so far: 2\)/)
    );
  });
});
