/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { assertConsumptionInvariants } from './invariants_test_helpers';
import type { ConsumerRecord, ConsumptionState } from './consumption/state';
import { C, config, event, record, scanAt } from './consumption/test_helpers';

const commit = (c: Partial<ConsumerRecord>): ConsumptionState => ({
  controlState: 'COMMIT',
  consumers: new Map([[C, record(c)]]),
  errors: 0,
  more: false,
});

describe('assertConsumptionInvariants', () => {
  it('holds for a plain state', () => {
    expect(() => assertConsumptionInvariants(config, commit({ scan: scanAt(4) }))).not.toThrow();
  });

  it.each<[string, ConsumptionState, ConsumptionState | undefined, RegExp]>([
    [
      'a STOPPED consumer keeps a candidate',
      commit({ scan: scanAt(4), status: { type: 'STOPPED', reason: 'x' } }),
      undefined,
      /STOPPED has no candidate/,
    ],
    [
      'work for a consumer that is not READY (a second invocation)',
      {
        controlState: 'DELIVER',
        consumers: new Map([
          [
            C,
            record({ scan: scanAt(4), attempts: 1, status: { type: 'HUNG', since: 0, until: 1 } }),
          ],
        ]),
        errors: 0,
        more: false,
        work: [
          { kind: 'events', id: C, indexUuid: 'u1', events: [event(5)], scannedTo: 5, attempt: 2 },
        ],
      },
      undefined,
      /work only for a READY consumer/,
    ],
    [
      'a transition outside SUCCESSORS',
      { controlState: 'DONE', consumers: new Map(), errors: 0 },
      { controlState: 'WAIT', consumers: new Map(), errors: 0, pause: 0, idle: 0 },
      /WAIT → DONE is in SUCCESSORS/,
    ],
    [
      'a STOPPED consumer revived',
      { controlState: 'WAIT', consumers: new Map([[C, record()]]), errors: 0, pause: 0, idle: 0 },
      commit({ status: { type: 'STOPPED', reason: 'x' } }),
      /STOPPED → READY/,
    ],
    [
      'the scan position moving back outside READ',
      commit({ scan: scanAt(3) }),
      {
        controlState: 'SEARCH',
        consumers: new Map([[C, record({ scan: scanAt(4) })]]),
        errors: 0,
        reads: { checkpoint: 9, indexUuid: 'u1', cursors: new Map() },
        groups: [],
      },
      /scan position never decreases/,
    ],
    [
      'a retry beyond retryCap',
      commit({
        attempts: 1,
        status: { type: 'HUNG', since: 0, until: config.timings.retryCap + 1 },
      }),
      undefined,
      /retryCap/,
    ],
  ])('detects %s', (_, state, previous, message) => {
    expect(() => assertConsumptionInvariants(config, state, previous)).toThrow(message);
  });
});
