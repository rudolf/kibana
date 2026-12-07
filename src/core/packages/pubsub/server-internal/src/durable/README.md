# Durable pub/sub runtime

The code follows two TLA+ specs (in the design docs, `event-bus/tla/`): `DurableLog.tla` for
consumption, positions and retention, and `Handoff.tla` (variant a) for membership and handoff.
Phases, actions and state are named after them. The correspondence is by name and by test, not
by a trace checker.

## Vocabulary

| Term | Meaning |
|---|---|
| generation | One index behind the events alias, named by its UUID. Each has a concrete index name no other generation has. |
| checkpoint | The global checkpoint of the generation: every read is bounded by it. |
| retention fence | Position at or below which events of a generation may be deleted. Raised before any delete. |
| saved position | The cursor document of a key. Writes are a maximum within a generation. |
| known saved position | The saved position as this node last read or wrote it. |
| scan position | How far this node has handled or scanned a key, in memory. |
| commit candidate | A scan position to write: what was handled, a recovery target, or a scanned advance. |
| recovery target | The fence a key continues after, once its history loss was reported. |
| admitted | This node may start new work for a key now. A local predicate over its own view, not a lock: two nodes can be admitted at once. |
| invoked, handled | A handler was started; it returned without error. |
| reported lost | The history-lost hook returned and the loss was logged. |
| submitted, applied, acked | A cursor write was sent; Elasticsearch applied it; the node saw the answer. |
| join wait | How long a node waits after its first acknowledged heartbeat with keys before it is admitted. |

## Machines

Three state-action machines, each a pure model plus actions, run by one driver
(`DurableRuntime.drive`):

- **startup** (`startup.ts`): `STARTING → ACTIVE | DISABLED`. Not in the specs, whose traces
  start once a node is enrolled.
- **membership** (`membership.ts`): `VIEW → HEARTBEAT →` wait one interval. Separate from
  consumption because its cadence is the liveness assumption: it must not wait behind DELIVER.
- **consumption** (`loop_model.ts`, `loop_rules.ts`, `loop_machine.ts`, `loop_actions.ts`,
  `deliver.ts`): `WAIT → READ → SEARCH → DELIVER → COMMIT`, one loop for all keys of the node.

Cleanup, the node-scope touch and the checkpoint long-poll are plain repeated functions
(`cleanup.ts`, `repeat.ts`).

## Spec action → code

| `DurableLog.tla` | Code |
|---|---|
| `READStart`, `READCheckpoint`, `READIdentity`, `READState` | `loopActions.read`: admission and settlement facts, then the checkpoint, the generation, the cursors and the fence, in that order |
| `READFold` | `read` in `loop_machine.ts`, with `admitRead` and `validate` |
| `SEARCHPages`, `SEARCHIdentity`, `SEARCHFence` | `loopActions.search`: the pages, then the generation and the fence again |
| `SEARCHFold` | `searched`, with `planPages` |
| `DELIVERInvoke`, `DELIVERComplete`, `DELIVERFail` | `deliverEvents` in `deliver.ts`: outcome `handled` or `failed` |
| `DELIVERReportStart`, `DELIVERReportDone` | `reportLost`: outcome `reportedLost` with its `recoveryTarget` |
| `DELIVERFold` | `delivered`, with `fold` |
| `DELIVERRecover` | None: the recovery target is a commit candidate, due at the next COMMIT |
| `DELIVERDiscard` | None (variant a) |
| `MaySubmit` | Always true (variant a): `planCommit` does not look at ownership |
| `COMMITSubmit`, `COMMITSkip` | `planCommit`, `loopActions.commit`, `submitPositions` |
| `CursorApply` | The cursor script in `state_store.ts`: `updated` or `noop` per write |
| `CursorAck`, `COMMITFold` | `acknowledge`, `committed` |
| `CleanIdentity` | `readGeneration` at the start of `runCleanup` |
| `CleanCheckpoint`, `CleanSearch` | `expiredPage`, on the generation's concrete index |
| `CleanRaise` | `raiseFence` |
| `CleanRecheck` | None: requests are bound to the concrete index, so a replaced log answers index-not-found |
| `CleanDelete` | The conditional bulk delete on the concrete index (the spec's `bound` mode) |
| `Replace`, `FailLoud` | `validate` stops a key whose cursor is of another generation; `StorageLost` stops every key |

| `Handoff.tla` (variant a) | Code |
|---|---|
| `ViewRead` | `membershipActions.viewRead`, folded by `membershipModel` in `VIEW` |
| `Heartbeat` | `membershipActions.heartbeat`, folded in `HEARTBEAT`; sets `lastAckAt`, `joinAckAt` |
| `JoinWait` | `joinWait(timings)` in `constants.ts` |
| `Owner`, `Admitted` | `owns` in `membership.ts`; used by `admitRead` (READ) and `DeliverDeps.admitted` (Invoke) |
| `Read`, `Invoke`, `Complete`, `Submit`, `Apply` | READ, `deliverEvents`, the `handled` outcome, COMMIT, the cursor script |
| `A_MaySubmit` | Always true: what was earned is stored after admission ends |
| `Hang` | A timed-out invocation: status `HUNG`, tracked by `settlements` in `invoke.ts`, withdrawn from the advertised keys after `hungGrace` |
| `Stop`, `Leave` | `DurableRuntime.stop`: final COMMIT, the membership machine ends, then the conditional delete of the node doc |
| `RoundFirst` | Not implemented (the model's `FALSE`): a stalled node may replay once |

## Handoff (variant a)

A joining node waits `joinWait = heartbeatInterval + refreshBudget + drainBudget +
handlerTimeout + commitMargin + handoffSlack` (20.5s with the defaults) before it is admitted.
`handoffSlack` (2.5s) absorbs delays outside the other budgets, such as request latency,
event-loop lag or a slow refresh or cursor write; a delay beyond it can replay events only when
it coincides with the worst phase of a join. In that time the
old owner sees the joiner in a view, starts nothing new for the keys it lost, finishes what it
had started and stores its positions. Nothing is discarded when admission ends: a position that
was earned is always stored, because the write is a maximum.

Events are handled twice only when a timing assumption breaks (a stalled node, a slow
Elasticsearch, a failed view read). Two signals count such overlaps and are logged as warnings
(`ReplaySignal`): a cursor write of a handled position that changed nothing, and a READ that
finds the saved position above the scan position of a key the node kept. Storing positions for
longer than 2s is logged too.
