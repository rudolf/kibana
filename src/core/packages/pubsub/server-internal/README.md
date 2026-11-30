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

- Storage is two aliases, `.kibana-pubsub-events` and `.kibana-pubsub-state`, created together on
  first use. Every write sets `require_alias`, so nothing is auto-created. If only one exists,
  durable pub/sub is disabled on the node (logged). If an index is replaced or its history
  regresses, affected consumers stop with an error. Restore both indices or delete both, then
  restart Kibana.
- Node-scope positions not touched for longer than retention are deleted by cleanup (running
  nodes touch theirs at least hourly); a `kibana.uuid` returning after that starts at the newest
  event.
- Unsupported: duplicated `kibana.uuid` (cloned data directories).
