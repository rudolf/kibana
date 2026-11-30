# @kbn/core-pubsub-server-internal

Pub/sub service implementation.

- `in-process` delivery (default): events published on this node, in memory, best effort.
- Durable topics (`registerTopic(topic, { durable: true })`, experimental, off unless
  `pubsub.durable.enabled: true`): events are stored in `.kibana-pubsub-events`; every
  subscription sets `scope`. `cluster`: at least once in the cluster, on (usually) one
  background-tasks node. `node`: at least once on every node with the subscription, with a
  position per `kibana.uuid` (a restart that keeps `path.data` replays what it missed; positions
  are stored at most every 60s and on shutdown). No local queue: subscribers on the publishing
  node also wait for the loop (~1–2s). A poison event stalls a node-scope consumer on every node
  until fixed or past retention. See `src/durable/` and the design "Coordination-free consumer
  runtime" (v3).

Configuration: `pubsub.durable.enabled` (false), `pubsub.durable.retention` (7d; the shortest
value on any cleaning node wins), `pubsub.durable.maxConcurrentHandlers` (5).

Operations:

- Restore `.kibana-pubsub-events` and `.kibana-pubsub-state` together or neither. If the events
  index is missing while consumer positions exist, durable is disabled on the node (logged); to
  start over, delete both indices.
- Node-scope positions of a `kibana.uuid` whose node doc is gone or older than retention are
  deleted by cleanup; such a node then starts at the newest event.
- Unsupported: duplicated `kibana.uuid` (cloned data directories); restoring into an existing closed index or forcing stale/empty primaries on the
  events index (the index UUID stays the same while history changes).
