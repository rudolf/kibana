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

## Machines

Three state-action machines, each split into `state.ts` (one flat type per control state and named
action outcomes), `next.ts` (`nextActionMap`), `model.ts` (one branch per control state), and
actions, run by one driver (`DurableRuntime.drive`) and logged by one shared event handler
(`log_events.ts`):

- **startup** (`startup/`): `ENSURE_STORAGE → CREATE_CURSORS → ACTIVE | DISABLED`, retrying
  transient failures via `retryLaterBounded` (`retry.ts`). Not in the specs, whose traces start
  once a node is enrolled.
- **membership** (`membership/`): `VIEW → HEARTBEAT →` wait one interval (`owns` in
  `membership/owns.ts` stays a pure function of the state). Separate from consumption because its
  cadence is the liveness assumption: it must not wait behind DELIVER.
- **consumption** (`consumption/`: `state.ts`, `next.ts`, `model.ts`, `consumer.ts`, `actions/`):
  `WAIT → READ → SEARCH → DELIVER → COMMIT` (and `FINAL_COMMIT → DONE` on shutdown), one loop for
  all keys of the node, with every per-consumer transition in `consumerAfter` (`consumer.ts`) and
  cycle retries via `retryLater` (`retry.ts`).

Cleanup and the checkpoint long-poll are plain repeated functions (`cleanup.ts`, `repeat.ts`).

Startup creates the storage and the cluster-scope cursors if they are missing, on every node,
also one that will run none of them: it may publish before a node that does has started, and
those events must not be skipped. Once they exist, startup writes nothing. After startup a
node without the background-tasks role writes only the events it publishes.

## Spec action → code

| `DurableLog.tla` | Code |
|---|---|
| `READStart`, `READCheckpoint`, `READIdentity`, `READState` | `readAction` in `consumption/actions/read.ts`: admission and settlement facts, then the checkpoint, the events index UUID, and the cluster-scope cursors (no fence read) |
| `READFold` | `READ` branch in `consumption/model.ts`, with `consumerAfter(..., { after: 'READ', ... })` in `consumption/consumer.ts` |
| `SEARCHPages`, `SEARCHIdentity`, `SEARCHFence` | `searchAction` in `consumption/actions/search.ts`: the pages, then the events index UUID and the retention fence (the single fence read) |
| `SEARCHFold` | `SEARCH` branch in `consumption/model.ts`, with `consumerAfter(..., { after: 'SEARCH', ... })`: `F <= start` delivers the page (`DELIVERING`) or advances scan; `F > start` reports history loss `start+1..F` (`LOSING`) and re-searches from `F` |
| `DELIVERInvoke`, `DELIVERComplete`, `DELIVERFail` | `deliverEvents` in `consumption/actions/deliver.ts`: outcome `handled` or `failed` |
| `DELIVERReportStart`, `DELIVERReportDone` | `reportLost` in `consumption/actions/deliver.ts`: outcome `reportedLost` with its `recoveryTarget` |
| `DELIVERFold` | `DELIVER` branch in `consumption/model.ts`, with `consumerAfter(..., { after: 'DELIVER', ... })` |
| `DELIVERRecover` | None: the recovery target is a commit candidate, due at the next COMMIT |
| `DELIVERDiscard` | None (variant a) |
| `MaySubmit` | Always true (variant a): `planCommit` in `consumption/consumer.ts` does not look at ownership |
| `COMMITSubmit`, `COMMITSkip` | `planCommit`, `commitAction`, `submitPositions` in `consumption/actions/commit.ts` |
| `CursorApply` | The cursor script in `state_store.ts`: `updated` or `noop` per write |
| `CursorAck`, `COMMITFold` | `COMMIT` / `FINAL_COMMIT` branches in `consumption/model.ts`, with `consumerAfter(..., { after: 'COMMIT', ... })` |
| `CleanIdentity` | `readEventsIndex` at the start of `runCleanup` |
| `CleanCheckpoint`, `CleanSearch` | `expiredPage`, on the events index's concrete name |
| `CleanRaise` | `raiseFence` |
| `CleanRecheck` | `readEventsIndex` immediately before the bulk delete; a replacement between this re-check and the delete is the accepted §13 disaster case (`Alias` / `ReusedName` in the spec) |
| `CleanDelete` | The conditional bulk delete on the fixed concrete index (`.kibana_pubsub_events_001`) |
| `Replace`, `FailLoud` | `consumerAfter` (`after: 'READ'`) stops a key whose cursor belongs to another events index UUID; `storage_lost` stops every key (`stopAllConsumers`) |

| `Handoff.tla` (variant a) | Code |
|---|---|
| `ViewRead` | `membershipActions.viewRead` (`membership/actions.ts`), folded by `membershipModel` (`membership/model.ts`) in `VIEW` |
| `Heartbeat` | `membershipActions.heartbeat`, folded in `HEARTBEAT`; sets `lastAckAt`, `joinAckAt` |
| `JoinWait` | `timings.joinWait`, derived by `timingsFor` in `constants.ts` |
| `Owner`, `Admitted` | `owns` in `membership/owns.ts`; used by `readableIds` / `consumerAfter` (READ) and `DeliverDeps.admitted` (Invoke) |
| `Read`, `Invoke`, `Complete`, `Submit`, `Apply` | READ, `deliverEvents`, the `handled` outcome, COMMIT, the cursor script |
| `A_MaySubmit` | Always true: what was earned is stored after admission ends |
| `Hang` | A timed-out invocation: status `HUNG`, tracked by `settlements` in `invoke.ts`, withdrawn from the advertised keys after `hungGrace` |
| `Stop`, `Leave` | `DurableRuntime.stop`: `FINAL_COMMIT → DONE`, the membership machine ends, then `leave` (`membership/actions.ts`) deletes the node doc conditionally |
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
Elasticsearch, a failed view read). Two signals count such overlaps and are logged as warnings
(`ReplaySignal`): a cursor write of a handled position that changed nothing, and a READ that
finds the saved position above the scan position of a key the node kept. Storing positions for
longer than 2s is logged too.
