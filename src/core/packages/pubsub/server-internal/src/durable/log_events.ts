/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { InitialEvent } from '@kbn/core-base-server-internal';
import type { Logger } from '@kbn/logging';
import { SLOW_COMMIT_WARNING, SLOW_DELIVER_WARNING } from './constants';
import type { KeySpec } from './consumption/actions/deliver';
import type { ConsumptionEvent } from './consumption/state';
import type { MembershipEvent } from './membership';
import type { StartupEvent } from './startup';

export type DurableEvent = StartupEvent | MembershipEvent | ConsumptionEvent;
export type StepEvent = DurableEvent | readonly DurableEvent[] | InitialEvent;

export type ConsumerLabelSpec = Pick<KeySpec, 'consumer' | 'scope' | 'topic'>;

const isEventList = (event: StepEvent): event is readonly DurableEvent[] => Array.isArray(event);

/**
 * Single event→log handler shared by startup, membership and consumption machines.
 * Each machine emits typed domain events; this maps them to operator-facing log lines.
 */
export const createEventLogger = (
  logger: Logger,
  specs: ReadonlyMap<string, ConsumerLabelSpec>
): ((event: StepEvent) => void) => {
  let replays = 0;

  const consumerName = (id: string): string => {
    const spec = specs.get(id);
    return `Pubsub consumer "${spec?.consumer}" (scope: ${spec?.scope}) on topic "${spec?.topic}"`;
  };

  const logOne = (event: DurableEvent | InitialEvent): void => {
    switch (event.type) {
      case 'initial':
      case 'storageReady':
      case 'active':
      case 'viewRead':
      case 'heartbeatAcked':
        return;

      // Startup
      case 'retrying':
        logger.warn(
          `Pubsub startup failed (attempt ${event.attempt}), retrying in ${event.delay}ms: ${event.error}`
        );
        return;
      case 'disabled':
        logger.error(
          `Pubsub startup failed: ${event.reason}. Durable pub/sub is disabled on this node.`
        );
        return;

      // Membership
      case 'viewFailed':
        logger.warn(`Pubsub membership read failed: ${event.error}`);
        return;
      case 'heartbeatFailed':
        logger.warn(`Pubsub heartbeat failed: ${event.error}`);
        return;

      // Consumption
      case 'cycleFailed': {
        const backoff = event.delay > 0 ? `, backing off ${event.delay}ms` : '';
        logger.warn(`Pubsub cycle failed${backoff}: ${event.error}`);
        return;
      }
      case 'consumerStopped':
        logger.error(
          `${consumerName(event.id)} stopped: ${
            event.reason
          }. The pubsub indices were lost or replaced; ` +
            'restore both or delete both and restart Kibana.'
        );
        return;
      case 'consumerFailed': {
        const { id, what, attempt, delay, error } = event.failure;
        logger.warn(
          `${consumerName(
            id
          )} failed ${what} (attempt ${attempt}), retrying in ${delay}ms: ${error}`
        );
        return;
      }
      case 'consumerStuck':
        logger.warn(`${consumerName(event.id)} is not progressing.`);
        return;
      case 'replayDetected': {
        const { id, signal, position } = event.replay;
        replays += 1;
        // Another node ran the key too: its events up to `position` may have been handled twice.
        const how =
          signal === 'noop'
            ? `the position ${position} it stored was saved already`
            : `the saved position moved to ${position} while this node ran it`;
        logger.warn(
          `${consumerName(
            id
          )} overlapped with another node: ${how}. Events may have been handled twice ` +
            `(overlaps on this node so far: ${replays}).`
        );
        return;
      }
      case 'committed':
        if (event.duration > SLOW_COMMIT_WARNING) {
          logger.warn(
            `Pubsub took ${event.duration}ms to store positions; a handoff during such a ` +
              'write can handle events twice.'
          );
        }
        return;
      case 'unsavedAtShutdown':
        logger.error(
          `${consumerName(event.candidate.id)} could not store its position ${
            event.candidate.position
          } at shutdown; ` + 'the events after its saved position will be handled again.'
        );
        return;
      case 'delivered':
        logger.debug(`Pubsub DELIVER took ${event.duration}ms.`);
        if (event.duration > SLOW_DELIVER_WARNING && event.slowest) {
          logger.warn(
            `Pubsub delivery took ${event.duration}ms, delaying other consumers on this node; ` +
              `slowest: ${consumerName(event.slowest)}. Handlers should be cheap side effects.`
          );
        }
        return;
    }
  };

  return (event: StepEvent): void => {
    if (isEventList(event)) {
      for (const item of event) logOne(item);
    } else {
      logOne(event);
    }
  };
};
