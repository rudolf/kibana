# @kbn/core-pubsub-server-internal

Pub/sub service implementation.

- `in-process` delivery (default): events published on this node, in memory, best effort.
- Durable topics (`registerTopic(topic, { durable: true })`, experimental, off unless
  `pubsub.durable.enabled: true`): events are stored in `.kibana_pubsub_events`; every
  subscription sets `scope`. `cluster`: at least once in the cluster, on (usually) one
  background-tasks node. `node`: at least once on every node with the subscription, for
  events stored while that Kibana process runs. Its position is in memory: a node starts at
  the newest event whenever it starts and does not catch up on what was published while it
  was down, and a UI node with only such subscriptions writes nothing to Elasticsearch but the
  events it publishes. No local queue: subscribers on the publishing
  node also wait for the loop (~1–2s). A poison event stalls a node-scope consumer on every node
  until fixed or past retention. See `src/durable/README.md` (vocabulary, machines and how they
  map to the TLA+ specs) and the design "Coordination-free consumer runtime" (v4, §14).
- Handlers are cheap side effects. Each node runs one consumption loop (`WAIT → READ → SEARCH →
  DELIVER → COMMIT`): DELIVER invokes up to `maxConcurrentHandlers` consumers in parallel and
  waits for them, starting nothing after ~1.5s; a handler times out after 5s, frees its slot, and
  its consumer is held until the invocation settles (a cluster-scope one moves to another node if
  that takes over a minute). So a slow handler delays other consumers on its node by at most 5s
  per round; a failing or hung one blocks only its own consumer. A DELIVER longer than 2s is
  logged with its slowest consumer. Cluster-scope positions are stored right after delivery.
- Handoff: a cluster-scope consumer moves when a node joins or leaves. A joining node waits 20.5s
  (one heartbeat interval, a refresh, a full DELIVER, its position write and 2.5s of slack for
  other delays) before it handles anything, so the previous owner has finished and stored its
  position; a node always stores
  what it handled, also after losing the consumer. A rolling restart therefore handles no event
  twice. Duplicates remain possible when a node stalls or Elasticsearch is slow: handlers must be
  idempotent. A node that notices such an overlap logs a warning ("overlapped with another
  node") with a running count; storing positions for longer than 2s is logged as well.

Configuration: `pubsub.durable.enabled` (false), `pubsub.durable.retention` (7d; the shortest
value on any cleaning node wins), `pubsub.durable.maxConcurrentHandlers` (5).

Timings are not configurable. In the code there are two knobs, the heartbeat interval (10s) and
the handler timeout (5s); liveness timeouts and the join wait are derived from them and the rest
are fixed constants (`src/durable/constants.ts`, `src/durable/README.md`). No timing affects
correctness: they only change how often an event is handled twice and how soon it is handled.

Operations:

- Storage is two aliases, `.kibana_pubsub_events` and `.kibana_pubsub_state`, created together on
  first use over fixed concrete system indices (`.kibana_pubsub_events_001` and
  `.kibana_pubsub_state_001`, matching Elasticsearch's `.kibana_*` pattern); a concurrent creator's
  `resource_already_exists` is success, so nodes starting at once converge on one pair. Every write
  sets `require_alias`, so nothing is auto-created. The exception is cleanup, which deletes expired
  events from the fixed concrete index name after re-checking the events index UUID immediately
  before the bulk delete: an index replaced in the narrow window between that re-check and the
  delete is the accepted §13 disaster case. Startup does not block
  Kibana: it waits for both indices to be readable and retries transient Elasticsearch errors a
  few times. If only one of the two exists, and still does after ~30s (another node may be
  creating them), durable pub/sub is disabled on the node at once (logged), without retries. If
  an index is replaced, goes missing, its alias points to more than one index, or its history
  regresses, affected consumers stop with an error (they do not retry). Restore both indices or
  delete both, then restart Kibana.
- The state index holds one position per cluster-scope consumer, one retention fence per
  events index and one document per running background-tasks node. Node-scope consumers store
  nothing, so there is nothing to collect: the runtime deletes only a node's own document, at
  shutdown.
- Unsupported: duplicated `kibana.uuid` (cloned data directories).
