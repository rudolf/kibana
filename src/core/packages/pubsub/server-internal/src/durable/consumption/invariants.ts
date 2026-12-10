/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { STATUS_SUCCESSORS } from './consumer';
import type { ConsumerRecord, ConsumptionConfig, ConsumptionState, StatusName } from './state';
import { SUCCESSORS } from './successors';

/**
 * The consumption machine's invariant (Lamport §5.1.1: Inv), asserted by the model tests and the
 * node simulation after every transition; production does not run it. Given the previous state
 * too, it also checks the step: the control and status successors, and that positions do not
 * move back.
 */
export const assertInvariants = (
  config: ConsumptionConfig,
  state: ConsumptionState,
  previous?: ConsumptionState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`invariant violated in ${state.controlState}: ${clause}`);
  };
  const { timings } = config;

  if ('errors' in state) {
    check(Number.isInteger(state.errors) && state.errors >= 0, 'errors is a count');
  }
  if (state.controlState === 'WAIT') {
    const longest = Math.max(timings.backpressureCap, timings.minCycleInterval);
    check(state.pause >= 0 && state.pause <= longest, 'a pause is at most the backpressure cap');
    check(state.idle >= 0 && state.idle <= timings.heartbeatInterval, 'idle is bounded');
  }

  for (const [id, record] of state.consumers) {
    const { status, attempts } = record;
    check(config.keys.has(id), `${id} is configured`);
    check(Number.isInteger(attempts) && attempts >= 0, `${id}: attempts is a count`);
    if (status.type === 'STOPPED') {
      check(
        record.scan === undefined && record.dirty === undefined,
        `${id}: STOPPED has no candidate`
      );
    }
    if (status.type === 'BACKOFF' || status.type === 'HUNG') {
      check(attempts > 0, `${id}: ${status.type} follows a failure`);
    }
    if (status.type === 'HUNG') {
      check(
        status.until - status.since <= timings.retryCap,
        `${id}: a retry waits at most retryCap`
      );
    }
  }

  if (state.controlState === 'DELIVER') {
    const ids = state.work.map(({ id }) => id);
    check(new Set(ids).size === ids.length, 'at most one work item (one invocation) per consumer');
    for (const work of state.work) {
      const record = state.consumers.get(work.id);
      check(record?.status.type === 'READY', `${work.id}: work only for a READY consumer`);
      const scan = record?.scan;
      check(scan?.indexUuid === work.indexUuid, `${work.id}: work in the scanned events index`);
      const position = scan?.position ?? Infinity;
      if (work.kind === 'events') {
        const ordered = work.events.every(
          ({ seqNo }, i) => seqNo > (i === 0 ? position : work.events[i - 1].seqNo)
        );
        check(ordered, `${work.id}: events after the scan position, in order`);
        check(work.scannedTo >= work.events[work.events.length - 1].seqNo, `${work.id}: scannedTo`);
      } else {
        check(work.lost.fromSeqNo === position + 1, `${work.id}: the loss starts after the scan`);
      }
    }
  }

  if (!previous) return;
  const successors: readonly string[] = SUCCESSORS[previous.controlState];
  check(
    successors.includes(state.controlState),
    `${previous.controlState} → ${state.controlState} is in SUCCESSORS`
  );
  for (const [id, after] of state.consumers) {
    const before = previous.consumers.get(id);
    if (before) assertConsumerStep(check, id, before, after, previous.controlState === 'READ');
  }
};

const assertConsumerStep = (
  check: (ok: boolean, clause: string) => void,
  id: string,
  before: ConsumerRecord,
  after: ConsumerRecord,
  read: boolean
) => {
  const from = before.status.type;
  const to = after.status.type;
  // READ settles a HUNG consumer (→ BACKOFF), then validates it as a BACKOFF.
  const reachable: readonly StatusName[] =
    read && from === 'HUNG'
      ? [...STATUS_SUCCESSORS.HUNG, ...STATUS_SUCCESSORS.BACKOFF]
      : STATUS_SUCCESSORS[from];
  check(reachable.includes(to), `${id}: ${from} → ${to} is in STATUS_SUCCESSORS`);
  check(
    after.knownSavedPosition >= before.knownSavedPosition,
    `${id}: the known saved position never decreases`
  );
  // Only READ may move a scan back: it distrusts a scan above the checkpoint, and reads from the
  // saved position instead.
  if (!read && before.scan && after.scan && before.scan.indexUuid === after.scan.indexUuid) {
    check(after.scan.position >= before.scan.position, `${id}: the scan position never decreases`);
  }
};
