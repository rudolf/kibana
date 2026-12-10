# Durable pub/sub runtime

The code follows two TLA+ specs (in the design docs, `event-bus/tla/`): `DurableLog.tla` for
consumption, positions and retention, and `Handoff.tla` (variant a) for membership and handoff.
Phases, actions and state are named after them. The correspondence is by name and by test, not
by a trace checker.

## Vocabulary

| Term | Meaning |
|---|---|
| events index / index UUID | The single index behind the events alias (`.kibana_pubsub_events` → `.kibana_pubsub_events_001`), identified by its UUID. |
| checkpoint | The global checkpoint of the events index: every read is bounded by it. |
| retention fence | Position at or below which events of an events index may be deleted. Raised before any delete. |
| saved position | The cursor document of a key. Writes are a maximum within an events index. |
| known saved position | The saved position as this node last read or wrote it. |
| scan position | How far this node has handled or scanned a key, in memory. |
| node scope | A key every node runs for itself. It has no saved position: its scan position starts at the checkpoint the node started with, is validated like a cursor at every READ, is never written, and is gone with the process. |
| commit candidate | A scan position to write: what was handled, a recovery target, or a scanned advance. |
| recovery target | The fence a key continues after, once its history loss was reported. |
| admitted | This node may start new work for a key now. A local predicate over its own view, not a lock: two nodes can be admitted at once. |
| invoked, handled | A handler was started; it returned without error. |
| reported lost | The history-lost hook returned and the loss was logged. |
| submitted, applied, acked | A cursor write was sent; Elasticsearch applied it; the node saw the answer. |
| join wait | How long a node waits after its first acknowledged heartbeat with keys before it is admitted. |
| cycle | One pass of the consumption machine, `READ` → `SEARCH` → `DELIVER` → `COMMIT` → `WAIT`. A failed cycle backs off in `WAIT`. |
| consumer status | A key's state on this node across cycles: `READY`, `AHEAD`, `BACKOFF`, `HUNG` or `STOPPED`. |
| work | What one `DELIVER` does for a key: the events `SEARCH` found, or a history loss to report. |

## Machines

Three state-action machines (Lamport, *Computation and State Machines*), run by Core's driver
(`run` in `@kbn/core-base-server-internal`) from `DurableRuntime.drive`, and logged by one
event handler (`log_events.ts`). Each machine is written the same way:

| Concept | Where | Role |
|---|---|---|
| control state | `controlState` of the state | The program counter: one state type per control state, carrying only its data |
| step | `step(state, io, …)` → `{ action, transition }` | In this control state, run this action; when it returns this outcome, go there |
| `transitionTo` | `transitionTo(state, 'TARGET', extras, events?, wait?)` | Builds the successor: typed to the state's `SUCCESSORS` row, carries the machine's base fields over, and requires every other field of the target |
| `SUCCESSORS` | one table per machine | The graph: every legal transition. Each `transition` is typed to its row, so a transition outside it does not compile; the table is snapshot-tested |
| IO | `consumption/io.ts` and `consumption/actions/`, `startup_io.ts`, `membership_io.ts` | The Elasticsearch and handler side; each action resolves with a named outcome. The machine files hold only the pure machine |
| invariant | `invariants_test_helpers.ts` | Inv (§5.1.1), asserted after every transition by the tests and the node simulation, not in production |

The step typing (`StateOf`, `SuccessorsOf`, `StepOf`, `Transition`, `transitionsFor`) is
defined once, in `machine_types.ts`. Time and jitter come with the results (the driver's
`completedAt`, the action's `sample`), so the transitions are pure.

### Consumption (`consumption/`)

One loop for all keys of the node: `steps/` has one file per control state, `successors.ts`
the graph, `consumer.ts` one consumer's lifecycle, `io.ts` and `actions/` the IO, and
`machine.ts` the driver's `next` and `model`.

| State | Action | Successors |
|---|---|---|
| `WAIT` | sleep `pause`, then wait up to `idle` for a wake | `READ`; `COMMIT` (failed); `FINAL_COMMIT` (stopping) |
| `READ` | admission, checkpoint, events index UUID, cursors | `SEARCH` (consumers behind the checkpoint); `COMMIT` (none, a failure, or storage lost); `FINAL_COMMIT` |
| `SEARCH` | one page per start position, then the UUID and the fence | `DELIVER` (work); `COMMIT` (none, a failure, or the index replaced); `FINAL_COMMIT` |
| `DELIVER` | the handlers and the history-loss hooks | `COMMIT`; `FINAL_COMMIT` |
| `COMMIT` | the due commit candidates | `WAIT` (the minimum pause, or a backoff after a failed cycle); `FINAL_COMMIT` |
| `FINAL_COMMIT` | every commit candidate | `DONE` |
| `DONE` | none | none |

A failed cycle still goes through `COMMIT`, to store what is due, before the `WAIT` that backs
off. Errors are caught in one place, the IO's `withFacts`, which turns them into `retryable`.

One consumer's status (`STATUS_SUCCESSORS` in `consumer.ts`) changes only in `afterRead`,
`afterSearch`, `afterDeliver` and `afterCommit`, applied to every consumer by `foldConsumers`:

| Status | Meaning | Successors |
|---|---|---|
| `READY` | may read and be given work | `READY`, `AHEAD`, `BACKOFF`, `HUNG`, `STOPPED` |
| `AHEAD` | the saved position is above the checkpoint (a failover), for at most `failoverGrace` | `AHEAD`, `READY`, `STOPPED` |
| `BACKOFF` | the head failed; retry after `until` | `BACKOFF`, `READY`, `AHEAD`, `STOPPED` |
| `HUNG` | a timed-out invocation has not settled | `HUNG`, `BACKOFF` (settled), `STOPPED` |
| `STOPPED` | the position is not justified: indices lost or replaced (§13) | `STOPPED` |

DELIVER's work (the events, or a history loss to report) is the `work` of the `DELIVER` state,
not a status: a status lasts across cycles, work lasts one.

### Startup (`startup.ts`)

| State | Action | Successors |
|---|---|---|
| `ENSURE_STORAGE` | create or check both indices | `ENSURE_STORAGE` (retry); `CREATE_CURSORS`; `DISABLED` |
| `CREATE_CURSORS` | every cluster-scope cursor at the checkpoint | `CREATE_CURSORS` (retry); `ACTIVE`; `DISABLED` |
| `ACTIVE`, `DISABLED` | none | none |

A retry is a self-loop with a backoff, within one budget for the whole startup. Not in the
specs, whose traces start once a node is enrolled.

### Membership (`membership.ts`)

| State | Action | Successors |
|---|---|---|
| `VIEW` | read every node doc (a failed read keeps the previous view) | `HEARTBEAT`, at once |
| `HEARTBEAT` | write this node's doc | `VIEW`, after one heartbeat interval |

`owns` is a pure function of the state. Membership is separate from consumption because its
cadence is the liveness assumption: it must not wait behind DELIVER.

Cleanup and the checkpoint long-poll are plain repeated functions (`cleanup.ts`, `repeat.ts`).

Startup creates the storage and the cluster-scope cursors if they are missing, on every node,
also one that will run none of them: it may publish before a node that does has started, and
those events must not be skipped. Once they exist, startup writes nothing. After startup a
node without the background-tasks role writes only the events it publishes.

## Spec action → code

| `DurableLog.tla` | Code |
|---|---|
| `READStart`, `READCheckpoint`, `READIdentity`, `READState` | `readAction` in `consumption/actions/read.ts` (READ in `consumption/steps/read.ts`): admission and settlement facts, then the checkpoint, the events index UUID, and the cluster-scope cursors (no fence read) |
| `READFold` | `consumption/steps/read.ts`, with `afterRead` in `consumption/consumer.ts` |
| `SEARCHPages`, `SEARCHIdentity`, `SEARCHFence` | `searchAction` in `consumption/actions/search.ts`: the pages, then the events index UUID and the retention fence (the single fence read) |
| `SEARCHFold` | `consumption/steps/search.ts`, with `afterSearch`: `F <= start` makes the page work or advances the scan; `F > start` makes the history loss `start+1..F` work, and the next search starts from `F` |
| `DELIVERInvoke`, `DELIVERComplete`, `DELIVERFail` | `deliverEvents` in `consumption/actions/deliver.ts`: outcome `handled` or `failed` |
| `DELIVERReportStart`, `DELIVERReportDone` | `reportLost` in `consumption/actions/deliver.ts`: outcome `reportedLost` with its `recoveryTarget` |
| `DELIVERFold` | `consumption/steps/deliver.ts`, with `afterDeliver` |
| `DELIVERRecover` | None: the recovery target is a commit candidate, due at the next COMMIT |
| `DELIVERDiscard` | None (variant a) |
| `MaySubmit` | Always true (variant a): `planCommit` in `consumption/consumer.ts` does not look at ownership |
| `COMMITSubmit`, `COMMITSkip` | `planCommit` (`consumption/consumer.ts`), `commitAction` and `submitPositions` (`consumption/actions/commit.ts`) |
| `CursorApply` | The cursor script in `state_store.ts`: `updated` or `noop` per write |
| `CursorAck`, `COMMITFold` | `consumption/steps/commit.ts` and `final_commit.ts`, with `afterCommit` |
| `CleanIdentity` | `readEventsIndex` at the start of `runCleanup` |
| `CleanCheckpoint`, `CleanSearch` | `expiredPage`, on the events index's concrete name |
| `CleanRaise` | `raiseFence` |
| `CleanRecheck` | `readEventsIndex` immediately before the bulk delete; a replacement between this re-check and the delete is the accepted §13 disaster case (`Alias` / `ReusedName` in the spec) |
| `CleanDelete` | The conditional bulk delete on the fixed concrete index (`.kibana_pubsub_events_001`) |
| `Replace`, `FailLoud` | `afterRead` stops a key whose cursor belongs to another events index UUID, and every key on `storage_lost` |

| `Handoff.tla` (variant a) | Code |
|---|---|
| `ViewRead` | `membershipIO.readView` (`membership_io.ts`), folded in the `VIEW` step (`membership.ts`) |
| `Heartbeat` | `membershipIO.heartbeat`, folded in the `HEARTBEAT` step; sets `lastAckAt`, `joinAckAt` |
| `JoinWait` | `timings.joinWait`, derived by `timingsFor` in `constants.ts` |
| `Owner`, `Admitted` | `owns` in `membership.ts`; `DurableRuntime.admitted` (node scope always, cluster scope and cleanup by `owns`), used by `readableIds` / `afterRead` (READ), `DeliverDeps.admitted` (Invoke) and cleanup |
| `Read`, `Invoke`, `Complete`, `Submit`, `Apply` | READ, `deliverEvents`, the `handled` outcome, COMMIT, the cursor script |
| `A_MaySubmit` | Always true: what was earned is stored after admission ends |
| `Hang` | A timed-out invocation: status `HUNG`, tracked by `settlements` in `invoke.ts`, withdrawn from the advertised keys after `hungGrace` |
| `Stop`, `Leave` | `DurableRuntime.stop`: `FINAL_COMMIT → DONE`, the membership machine ends, then `leave` (`membership_io.ts`) deletes the node doc conditionally |
| `RoundFirst` | Not implemented (the model's `FALSE`): a stalled node may replay once |

## Timings

Timings never decide whether the runtime is correct. Whatever their values, no event is skipped
and no saved position moves back: a position is justified by what was read, and every write is
a maximum. Timings decide only how often an event is handled twice, and how soon it is handled.

There are two knobs (`TimingKnobs`). `timingsFor(knobs)` in `constants.ts` is the only way to
build the timings the runtime reads, so a derived value cannot be set on its own.

| Timing | Value | Role |
|---|---|---|
| `heartbeatInterval` (H) | knob, 10s | How often a node reads the view and heartbeats |
| `handlerTimeout` | knob, 5s | Handler contract: a slower handler is abandoned |
| `selfLivenessTimeout` | derived, 2H | A node starts no handler without a heartbeat acknowledged this recently |
| `peerLivenessTimeout` | derived, 2H + max(H, longest DELIVER + its write); 3H with the defaults | A peer silent this long is dead; by then a cut-off node has stopped itself and finished what it had started |
| `joinWait` | derived, 20.5s | H + `REFRESH_BUDGET` + `DRAIN_BUDGET` + `handlerTimeout` + `COMMIT_MARGIN` + `HANDOFF_SLACK` |
| `REFRESH_BUDGET` | fixed, 1s | The refresh interval of the indices: a view shows a heartbeat within it |
| `DRAIN_BUDGET` | fixed, 1.5s | DELIVER starts nothing later than this, so a step lasts at most this plus `handlerTimeout` |
| `COMMIT_MARGIN` | fixed, 0.5s | A cursor write on a healthy Elasticsearch |
| `HANDOFF_SLACK` | fixed, 2.5s | Delays the budgets leave out: request latency, event-loop lag, a slow refresh or write |
| `Tuning` (15 values) | fixed | Backoffs, lazy persistence, cleanup, graces, the long-poll. No relation a value could break (`timingsFor` checks the one bound, `staleDocAge` ≥ `peerLivenessTimeout`; the touch interval is capped at a quarter of the retention by `touchIntervalFor`); tests shorten them |

`DRAIN_BUDGET` is fixed rather than a fraction of `handlerTimeout`: it trades events per cycle
against how long positions stay unsaved, which does not depend on how long one handler may
run. The long-poll (20s) is Kibana's default Elasticsearch request timeout less a 10s margin,
and each poll request is sent with its own timeout of the poll plus that margin.

## Handoff (variant a)

A joining node waits `joinWait` before it is admitted. In that time the old owner sees the
joiner in a view (H + `REFRESH_BUDGET`), starts nothing new for the keys it lost, finishes the
DELIVER it was in (`DRAIN_BUDGET` + `handlerTimeout`) and stores its positions
(`COMMIT_MARGIN`). Nothing is discarded when admission ends: a position that was earned is
always stored, because the write is a maximum. A delay beyond `HANDOFF_SLACK` can replay events
only when it coincides with the worst phase of a join.

The join wait is right only while DELIVER and COMMIT are as short as it assumes. That is the
one coupling between a timing and the code, and two tests hold it: `consumption/actions/deliver.test.ts` runs the
real DELIVER with the slowest handlers it allows and fails if the step outlasts what the join
wait covers; `handoff_timeline.test.ts` checks the derived relations and plays a join at every
phase offset between the two nodes' rounds.

Events are handled twice only when a timing assumption breaks (a stalled node, a slow
Elasticsearch, a failed view read). One signal counts such overlaps and is logged as a warning
(`replayDetected`): a cursor write of a handled position that changed nothing. Storing positions
for longer than 2s is logged too.
