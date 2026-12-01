/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { createHash } from 'crypto';
import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import { EVENTS_INDEX } from './constants';
import { statusCode } from './indices';

/** Stored event document. */
export interface EventDoc {
  readonly topic: string;
  readonly publisher: string;
  readonly event_id: string;
  readonly accepted_at: string;
  readonly data_json: string;
  readonly data_hash: string;
}

/** An event read back from the log, with its position. */
export interface StoredEvent {
  readonly seqNo: number;
  readonly topic: string;
  readonly publisher: string;
  readonly id: string;
  readonly acceptedAt: string;
  readonly serializedData: string;
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Pinned wire format: changing it breaks dedup across versions. */
export const eventDocId = (topic: string, publisher: string, id: string): string =>
  sha256(`${topic}\n${publisher}\n${id}`);

/** JSON with object keys sorted, so equal data hashes equally regardless of key order. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
};

export const dataHash = (serializedData: string): string =>
  sha256(canonicalJson(JSON.parse(serializedData)));

export interface PublishInput {
  readonly topic: string;
  readonly publisher: string;
  readonly id: string;
  readonly serializedData: string;
  readonly acceptedAt: string;
}

/**
 * Stores an event once. Resolves with the stored `acceptedAt` (the original one for a duplicate);
 * rejects on an id conflict with different data or any other error. A rejection does not prove
 * the event was not stored.
 */
export const storeEvent = async (
  client: ElasticsearchClient,
  input: PublishInput
): Promise<{ acceptedAt: string; duplicate: boolean }> => {
  const id = eventDocId(input.topic, input.publisher, input.id);
  const document: EventDoc = {
    topic: input.topic,
    publisher: input.publisher,
    event_id: input.id,
    accepted_at: input.acceptedAt,
    data_json: input.serializedData,
    data_hash: dataHash(input.serializedData),
  };

  // Second attempt only if cleanup deleted the conflicting doc between `create` and `get`.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.create({ index: EVENTS_INDEX, id, document, require_alias: true });
      return { acceptedAt: input.acceptedAt, duplicate: false };
    } catch (error) {
      if (statusCode(error) !== 409) {
        throw error;
      }
    }

    const existing = await client.get<EventDoc>({ index: EVENTS_INDEX, id }, { ignore: [404] });
    if (existing.found && existing._source) {
      if (existing._source.data_hash !== document.data_hash) {
        throw new Error(
          `Event "${input.id}" on topic "${input.topic}" was already published with different data.`
        );
      }
      return { acceptedAt: existing._source.accepted_at, duplicate: true };
    }
    if (attempt >= 2) {
      throw new Error(`Event "${input.id}" on topic "${input.topic}" could not be stored.`);
    }
  }
};

/** Converts a search hit into a stored event. */
export const toStoredEvent = (seqNo: number, source: EventDoc): StoredEvent => ({
  seqNo,
  topic: source.topic,
  publisher: source.publisher,
  id: source.event_id,
  acceptedAt: source.accepted_at,
  serializedData: source.data_json,
});
