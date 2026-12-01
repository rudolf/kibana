/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { schema, type TypeOf } from '@kbn/config-schema';
import type { ServiceConfigDescriptor } from '@kbn/core-base-server-internal';

const configSchema = schema.object({
  durable: schema.object({
    /** Experimental. Off: durable publish rejects and no consumer loop runs. */
    enabled: schema.boolean({ defaultValue: false }),
    /** Events older than this are deleted. The shortest value among cleaning nodes wins. */
    retention: schema.duration({ defaultValue: '7d' }),
    maxConcurrentHandlers: schema.number({ defaultValue: 5, min: 1, max: 100 }),
  }),
});

export type PubSubConfigType = TypeOf<typeof configSchema>;

export const pubsubConfig: ServiceConfigDescriptor<PubSubConfigType> = {
  path: 'pubsub',
  schema: configSchema,
};
