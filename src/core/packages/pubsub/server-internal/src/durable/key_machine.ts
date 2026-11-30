/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { PubSubHistoryLost } from '@kbn/core-pubsub-server';
import type { Action, StateActionMachine, Step } from '@kbn/core-base-server-internal';
import { backoffDelay, type DurableTimings } from './constants';
import type { StoredEvent } from './event_store';

/**
 * One durable-topic subscription on this node as a state-action machine. In IDLE and AHEAD it
 * waits for the cycle's next input; DELIVERING invokes the handler on the page's head event;
 * HISTORY_LOST invokes `onHistoryLost` and moves the cursor to the fence. A timed-out invocation
 * frees its slot but leaves the key HUNG until it settles; failures back off, retrying at the head.
 */
export type KeyControl =
  | { readonly type: 'IDLE' }
  | { readonly type: 'AHEAD'; readonly since: number }
  | {
      readonly type: 'DELIVERING';
      readonly events: readonly StoredEvent[];
      /** Position reached once the page is handled (the checkpoint for a short page). */
      readonly scannedTo: number;
      readonly since: number;
    }
  | { readonly type: 'HISTORY_LOST'; readonly lost: PubSubHistoryLost }
  | {
      readonly type: 'HUNG';
      readonly since: number;
      readonly until: number;
      readonly settled: Promise<void>;
    }
  | { readonly type: 'BACKOFF' }
  | { readonly type: 'STOPPED'; readonly reason: string };

export interface KeyState {
  readonly control: KeyControl;
  /** Log that `position` refers to; dropped when this node stops running the key. */
  readonly uuid: string | undefined;
  /** Delivered or scanned through, in memory. */
  readonly position: number;
  /** Consecutive failures at the head. */
  readonly attempts: number;
  readonly lastProgressAt: number;
}

/** What the cycle hands an IDLE or AHEAD key. */
export type KeyInput =
  | {
      readonly type: 'page';
      readonly uuid: string;
      readonly position: number;
      readonly events: readonly StoredEvent[];
      readonly scannedTo: number;
    }
  | { readonly type: 'scanned'; readonly uuid: string; readonly position: number }
  | {
      readonly type: 'lost';
      readonly uuid: string;
      readonly position: number;
      readonly lost: PubSubHistoryLost;
    }
  | { readonly type: 'ahead'; readonly since: number }
  | { readonly type: 'stop'; readonly reason: string }
  | { readonly type: 'release' };

export type KeyResult =
  | { readonly type: 'input'; readonly input: KeyInput }
  | { readonly type: 'delivered' }
  | { readonly type: 'recovered'; readonly fence: number }
  | { readonly type: 'failed'; readonly what: string; readonly error: string }
  | {
      readonly type: 'timedOut';
      readonly what: string;
      readonly error: string;
      readonly settled: Promise<void>;
    }
  /** Not started: the node no longer runs the key, or is stopping. */
  | { readonly type: 'abandoned' }
  | { readonly type: 'settled' }
  | { readonly type: 'retry' };

export type KeyEvent =
  | { readonly type: 'changed'; readonly wake: boolean }
  | {
      readonly type: 'failed';
      readonly what: string;
      readonly attempt: number;
      readonly delay: number;
      readonly error: string;
    }
  | { readonly type: 'stopped'; readonly reason: string };

export interface KeyActions {
  readonly receive: Action<KeyInput>;
  readonly deliver: (event: StoredEvent, attempt: number) => Action<KeyResult>;
  readonly recover: (lost: PubSubHistoryLost, uuid: string) => Action<KeyResult>;
}

export interface KeyConfig {
  /** Jitter seed: `kibana.uuid` and key. */
  readonly seed: string;
  readonly timings: DurableTimings;
}

export const initialKeyState = (now: number): KeyState => ({
  control: { type: 'IDLE' },
  uuid: undefined,
  position: -1,
  attempts: 0,
  lastProgressAt: now,
});

const changed = (state: KeyState, wake = false, wait = 0): Step<KeyState, KeyEvent> => ({
  state,
  event: { type: 'changed', wake },
  wait,
});

const receiveInput = (state: KeyState, input: KeyInput, now: number): Step<KeyState, KeyEvent> => {
  switch (input.type) {
    case 'page':
      return changed({
        ...state,
        uuid: input.uuid,
        position: input.position,
        control: {
          type: 'DELIVERING',
          events: input.events,
          scannedTo: input.scannedTo,
          since: now,
        },
      });
    case 'scanned':
      return changed({
        ...state,
        uuid: input.uuid,
        position: input.position,
        control: { type: 'IDLE' },
      });
    case 'lost':
      return changed({
        ...state,
        uuid: input.uuid,
        position: input.position,
        control: { type: 'HISTORY_LOST', lost: input.lost },
      });
    case 'ahead':
      return changed({
        ...state,
        control: {
          type: 'AHEAD',
          since: state.control.type === 'AHEAD' ? state.control.since : input.since,
        },
      });
    case 'stop':
      return {
        state: { ...state, control: { type: 'STOPPED', reason: input.reason } },
        event: { type: 'stopped', reason: input.reason },
        wait: 0,
      };
    case 'release':
      return changed({ ...state, uuid: undefined, control: { type: 'IDLE' } });
  }
};

const failed = (
  config: KeyConfig,
  state: KeyState,
  result: Extract<KeyResult, { type: 'failed' | 'timedOut' }>,
  now: number
): Step<KeyState, KeyEvent> => {
  const attempts = state.attempts + 1;
  const { retryBase, retryCap } = config.timings;
  const delay = backoffDelay(config.seed, attempts, retryBase, retryCap);
  const event = {
    type: 'failed',
    what: result.what,
    attempt: attempts,
    delay,
    error: result.error,
  } as const;
  if (result.type === 'timedOut') {
    const control = {
      type: 'HUNG',
      since: now,
      until: now + delay,
      settled: result.settled,
    } as const;
    return { state: { ...state, attempts, control }, event, wait: 0 };
  }
  return { state: { ...state, attempts, control: { type: 'BACKOFF' } }, event, wait: delay };
};

const delivering = (
  config: KeyConfig,
  state: KeyState,
  control: Extract<KeyControl, { type: 'DELIVERING' }>,
  now: number
): Step<KeyState, KeyEvent> => {
  const [head, ...rest] = control.events;
  const position = Math.max(state.position, head.seqNo);
  const progressed = { ...state, position, attempts: 0, lastProgressAt: now };
  if (rest.length === 0) {
    const done = Math.max(position, control.scannedTo);
    return changed({ ...progressed, position: done, control: { type: 'IDLE' } }, true);
  }
  if (now - control.since > config.timings.drainBudget) {
    // Yield: the next cycle commits this progress and reads the rest again.
    return changed({ ...progressed, control: { type: 'IDLE' } }, true);
  }
  return changed({ ...progressed, control: { ...control, events: rest } });
};

export const keyModel = (
  config: KeyConfig,
  state: KeyState,
  result: KeyResult,
  now: number
): Step<KeyState, KeyEvent> => {
  const { control } = state;
  switch (result.type) {
    case 'input':
      return receiveInput(state, result.input, now);
    case 'delivered':
      return control.type === 'DELIVERING'
        ? delivering(config, state, control, now)
        : changed(state);
    case 'recovered':
      return changed(
        {
          ...state,
          position: Math.max(state.position, result.fence),
          attempts: 0,
          control: { type: 'IDLE' },
        },
        true
      );
    case 'failed':
    case 'timedOut':
      return failed(config, state, result, now);
    case 'abandoned':
      return changed({ ...state, control: { type: 'IDLE' } });
    case 'settled':
      return {
        state: { ...state, control: { type: 'BACKOFF' } },
        event: { type: 'changed', wake: false },
        wait: control.type === 'HUNG' ? Math.max(0, control.until - now) : 0,
      };
    case 'retry':
      return changed({ ...state, control: { type: 'IDLE' } }, true);
  }
};

export const keyMachine = (
  actions: KeyActions,
  config: KeyConfig,
  initialState: KeyState
): StateActionMachine<KeyState, KeyResult, KeyEvent> => ({
  initialState,
  next: ({ control, attempts, uuid }) => {
    switch (control.type) {
      case 'IDLE':
      case 'AHEAD':
        return async (signal) => ({ type: 'input', input: await actions.receive(signal) });
      case 'DELIVERING':
        return actions.deliver(control.events[0], attempts + 1);
      case 'HISTORY_LOST':
        return actions.recover(control.lost, uuid as string);
      case 'HUNG':
        return async () => {
          await control.settled;
          return { type: 'settled' };
        };
      case 'BACKOFF':
        return async () => ({ type: 'retry' });
      case 'STOPPED':
        return null;
    }
  },
  model: (state, result) =>
    result.ok
      ? keyModel(config, state, result.value, result.completedAt)
      : // Only `receive` rejects, on stop: stay where we are.
        changed(state),
});
