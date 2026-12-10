/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Action, ActionResult, Step } from '@kbn/core-base-server-internal';

/**
 * The typing every durable machine (consumption, startup, membership) writes its steps with.
 * A machine is named by its states, its graph (`SUCCESSORS`: every legal transition) and its
 * events; each control state's step is Lamport's ⟨s, α, t⟩: in state s, run the action α, and
 * from its result build the successor t. Transitions are typed to the state's row of the
 * graph, so a transition outside it does not compile.
 */
export interface Machine {
  readonly state: { readonly controlState: string };
  readonly graph: { readonly [name: string]: readonly string[] };
  readonly event: unknown;
}

export type StateName<M extends Machine> = M['state']['controlState'];

export type StateOf<M extends Machine, N extends StateName<M>> = Extract<
  M['state'],
  { readonly controlState: N }
>;

/** The states `N` may move to: its row of the graph. */
export type SuccessorsOf<M extends Machine, N extends StateName<M>> = Extract<
  M['graph'][N][number],
  StateName<M>
>;

/** A step out of `N` (the driver's `Step`): a successor state, the events, and the wait. */
export type Transition<M extends Machine, N extends StateName<M>> = Step<
  StateOf<M, SuccessorsOf<M, N>>,
  readonly M['event'][]
>;

/** The step of control state `N`: its action, and the transition from the action's result. */
export interface StepOf<
  M extends Machine,
  N extends StateName<M>,
  TResult,
  TArgs extends unknown[] = [result: ActionResult<TResult>]
> {
  readonly action: Action<TResult>;
  readonly transition: (...args: TArgs) => Transition<M, N>;
}

/** What a transition to `S` must add: every field it does not carry over, and any it overrides. */
type Extras<S, TCarried extends string> = Omit<S, TCarried | 'controlState'> &
  Partial<Pick<S, TCarried & keyof S>>;

/**
 * The machine's `transitionTo(state, 'TARGET', extras, events?, wait?)`: the step from `state`
 * to `TARGET`, which must be in its row of the graph. The `carried` fields of `state` carry
 * over; `extras` must give every other field of the target.
 */
export const transitionsFor =
  <M extends Machine, TCarried extends string = never>(carried: readonly TCarried[] = []) =>
  <TFrom extends M['state'], TTo extends SuccessorsOf<M, TFrom['controlState']>>(
    state: TFrom,
    controlState: TTo,
    extras: Extras<StateOf<M, TTo>, TCarried>,
    events: readonly M['event'][] = [],
    wait = 0
  ): Step<StateOf<M, TTo>, readonly M['event'][]> => {
    const carry = Object.fromEntries(
      carried.flatMap((key) => (key in state ? [[key, state[key as keyof TFrom]]] : []))
    );
    const successor = { ...carry, controlState, ...extras } as unknown as StateOf<M, TTo>;
    return { state: successor, event: events, wait };
  };
