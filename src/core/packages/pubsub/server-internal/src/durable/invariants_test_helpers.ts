/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { STATUS_SUCCESSORS } from './consumption/consumer';
import type {
  ConsumerRecord,
  ConsumptionConfig,
  ConsumptionState,
  StatusName,
} from './consumption/state';
import { SUCCESSORS } from './consumption/successors';
import { SUCCESSORS as MEMBERSHIP_SUCCESSORS, type MembershipState } from './membership';
import { SUCCESSORS as STARTUP_SUCCESSORS, type StartupState } from './startup';

/*
 * The machines' invariants (Lamport §5.1.1: Inv), asserted by their tests and the node
 * simulation after every transition; production does not run them. Given the previous state
 * too, each also checks the step (Inv ∧ Next ⇒ Inv′ on the pair).
 */

/**
 * The consumption machine's invariant (Lamport §5.1.1: Inv), asserted by the model tests and the
 * node simulation after every transition; production does not run it. Given the previous state
 * too, it also checks the step: the control and status successors, and that positions do not
 * move back.
 */
export const assertConsumptionInvariants = (
  config: ConsumptionConfig,
  state: ConsumptionState,
  previous?: ConsumptionState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`invariant violated in ${state.controlState}: ${clause}`);
  };
  const { timings } = config;

  check(Number.isInteger(state.errors) && state.errors >= 0, 'errors is a count');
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

const isRunning = (
  state: StartupState
): state is Extract<StartupState, { readonly errors: number }> => 'errors' in state;

/**
 * Startup's invariant (Lamport §5.1.1), asserted by its tests after every transition: the
 * transition is in `SUCCESSORS`, and the attempts stay within one budget for the whole startup.
 */
export const assertStartupInvariants = (
  state: StartupState,
  maxAttempts: number,
  previous?: StartupState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`startup invariant violated in ${state.controlState}: ${clause}`);
  };
  if (isRunning(state)) {
    check(state.errors >= 0 && state.errors < maxAttempts, 'attempts within the budget');
  }
  if (!previous) return;
  const successors: readonly string[] = STARTUP_SUCCESSORS[previous.controlState];
  check(
    successors.includes(state.controlState),
    `${previous.controlState} → ${state.controlState}`
  );
  if (isRunning(previous) && isRunning(state)) {
    check(state.errors >= previous.errors, 'one budget: attempts are never reset');
  }
};

/**
 * Membership's invariant (Lamport §5.1.1), asserted by its tests after every transition: the
 * transition is in `SUCCESSORS`; acknowledgements and views only move forward; a node joins
 * only once it is acknowledged.
 */
export const assertMembershipInvariants = (
  state: MembershipState,
  previous?: MembershipState
): void => {
  const check = (ok: boolean, clause: string) => {
    if (!ok) throw new Error(`membership invariant violated in ${state.controlState}: ${clause}`);
  };
  const { lastAckAt, joinAckAt } = state;
  check(
    joinAckAt === undefined || (lastAckAt !== undefined && joinAckAt <= lastAckAt),
    'joined at an acknowledged heartbeat'
  );
  if (!previous) return;
  const successors: readonly string[] = MEMBERSHIP_SUCCESSORS[previous.controlState];
  check(
    successors.includes(state.controlState),
    `${previous.controlState} → ${state.controlState}`
  );
  const forward = (key: 'lastAckAt' | 'viewReadAt') =>
    previous[key] === undefined || (state[key] ?? -Infinity) >= (previous[key] ?? -Infinity);
  check(forward('lastAckAt'), 'lastAckAt never moves back');
  check(forward('viewReadAt'), 'viewReadAt never moves back');
};
