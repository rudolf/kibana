# @kbn/core-pubsub-server-internal

Pub/sub service implementation.

- `in-process` delivery (default): events published on this node, in memory, best effort.
- Durable topics (`registerTopic(topic, { durable: true })`, experimental, off unless
  `pubsub.durable.enabled: true`): events are stored in `.kibana-pubsub-events` and consumed by
  `durable` (at least once, in order, on one background-tasks node) and `broadcast` (every node,
  best effort) subscriptions. See `src/durable/` and the design "Coordination-free consumer runtime".

Configuration: `pubsub.durable.enabled` (false), `pubsub.durable.retention` (7d; the shortest
value on any cleaning node wins), `pubsub.durable.maxConcurrentHandlers` (5).

Operations:

- Restore `.kibana-pubsub-events` and `.kibana-pubsub-state` together or neither. If the events
  index is missing while consumer positions exist, durable is disabled on the node (logged); to
  start over, delete both indices.
- Unsupported: restoring into an existing closed index or forcing stale/empty primaries on the
  events index (the index UUID stays the same while history changes).
