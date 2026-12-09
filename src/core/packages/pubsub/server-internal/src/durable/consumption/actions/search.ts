/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ElasticsearchClient } from '@kbn/core-elasticsearch-server';
import type {
  MsearchResponseItem,
  SearchSearchRequestBody,
} from '@elastic/elasticsearch/lib/api/types';
import { errorMessage, EVENTS_INDEX, PAGE_SIZE } from '../../constants';
import { toStoredEvent, type EventDoc } from '../../event_store';
import { readEventsIndex, StorageLost } from '../../indices';
import { readFence } from '../../state_store';
import type { Group, Reads, SearchItem, SearchOutcome } from '../state';

const EVENT_FIELDS = ['topic', 'publisher', 'event_id', 'accepted_at', 'data_json'];

const itemOf = (item: MsearchResponseItem<EventDoc> | undefined): SearchItem => {
  if (!item) return { ok: false, error: 'missing response' };
  if ('error' in item) return { ok: false, error: item.error.reason ?? item.error.type };
  if (item.timed_out) return { ok: false, error: 'timed out' };
  if (item._shards.failed > 0) return { ok: false, error: 'shard failure' };
  const events = item.hits.hits.flatMap(({ _seq_no: seqNo, _source: source }) =>
    seqNo !== undefined && source ? [toStoredEvent(seqNo, source)] : []
  );
  return { ok: true, events };
};

const searchBody = (
  topics: string[],
  from: number,
  checkpoint: number
): SearchSearchRequestBody => ({
  query: {
    bool: {
      filter: [{ terms: { topic: topics } }, { range: { _seq_no: { gt: from, lte: checkpoint } } }],
    },
  },
  sort: [{ _seq_no: { order: 'asc' } }],
  size: PAGE_SIZE,
  seq_no_primary_term: true,
  track_total_hits: false,
  _source: EVENT_FIELDS,
});

/** No events index UUID to compare with: the pages are not justified, and the next READ stops the keys. */
const noEventsIndex = (error: unknown): undefined => {
  if (error instanceof StorageLost) return undefined;
  throw error;
};

/**
 * SEARCH (`DurableLog.tla`: SEARCHPages, SEARCHIdentity, SEARCHFence): fetches one sub-search per
 * start position, then reads the events index UUID and retention fence once after the search.
 * Reports `index_replaced` if the UUID changed or the index disappeared during the search.
 */
export const searchAction = async (
  client: ElasticsearchClient,
  { checkpoint, indexUuid }: Reads,
  groups: readonly Group[]
): Promise<SearchOutcome> => {
  try {
    const searches = groups.flatMap(({ keys, from }) => [
      // `wait_for_checkpoints` is only read from msearch headers; the client types omit it.
      {
        index: EVENTS_INDEX,
        wait_for_checkpoints: [checkpoint],
        wait_for_checkpoints_timeout: '10s',
        allow_partial_search_results: false,
      },
      searchBody([...new Set(keys.map(({ topic }) => topic))], from, checkpoint),
    ]);
    const response = await client.fleet.msearch<EventDoc>({ index: EVENTS_INDEX, searches });
    // ES answers with `responses` like `_msearch`; the client types call it `docs`.
    const rawItems =
      (response as { responses?: Array<MsearchResponseItem<EventDoc>> }).responses ?? response.docs;
    // Bracket: the pages belong to this events index, and cleanup raises the fence before
    // deleting, so any deletion that could affect the search is visible in the fence read now.
    const [indexUuidAfter, retentionFence] = await Promise.all([
      readEventsIndex(client).then(({ uuid }) => uuid, noEventsIndex),
      readFence(client, indexUuid),
    ]);
    if (indexUuidAfter !== indexUuid) {
      return { type: 'index_replaced' };
    }
    const items = groups.map((_, i) => itemOf(rawItems[i]));
    return { type: 'searched', items, retentionFence };
  } catch (error) {
    return { type: 'retryable', error: errorMessage(error) };
  }
};
