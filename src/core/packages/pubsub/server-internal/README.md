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
  runtime" (v4, §14).
- Handlers are cheap side effects. Each node runs one consumption loop (`WAIT → READ → SEARCH →
  DELIVER → COMMIT`): DELIVER invokes up to `maxConcurrentHandlers` consumers in parallel and
  waits for them, starting nothing after ~1.5s; a handler times out after 5s, frees its slot, and
  its consumer is held until the invocation settles (a cluster-scope one moves to another node if
  that takes over a minute). So a slow handler delays other consumers on its node by at most 5s
  per round; a failing or hung one blocks only its own consumer. A DELIVER longer than 2s is
  logged with its slowest consumer. Cluster-scope positions are stored right after delivery.

Configuration: `pubsub.durable.enabled` (false), `pubsub.durable.retention` (7d; the shortest
value on any cleaning node wins), `pubsub.durable.maxConcurrentHandlers` (5).

Operations:

- Storage is two aliases, `.kibana-pubsub-events` and `.kibana-pubsub-state`, created together on
  first use. Every write sets `require_alias`, so nothing is auto-created. Startup does not block
  Kibana: it waits for both indices to be readable and retries transient Elasticsearch errors a
  few times. If only one of the two exists, and still does after ~30s (another node may be
  creating them), durable pub/sub is disabled on the node at once (logged), without retries. If
  an index is replaced or its history regresses, affected consumers stop with an error. Restore
  both indices or delete both, then restart Kibana.
- Node-scope positions not touched for longer than retention are deleted by cleanup (running
  nodes touch theirs at least hourly); a `kibana.uuid` returning after that starts at the newest
  event.
- Unsupported: duplicated `kibana.uuid` (cloned data directories).
