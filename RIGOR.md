# rigor
## pairs
- task <-> patch: every file operation is previewed (dry-run) before it can be applied; the preview rides with the task record
- approval <-> writes: apply runs only on an operator-approved, status=implemented task; each write passes the session permission rules
- workdir <-> guard: resolveSafe + realpath checks reject paths outside the workdir, in code, before any write
- operator intent <-> context: brief/steering/feedback/invariants recorded via tools bind every delegation (operatorContext)
- plugin <-> cli: both share one SQLite store; same state and tasks visible from both
## invariants
- no file write executes without an operator-approved task and a passing preview
- every stored invariant reaches the implementer prompt on every delegation
- steering and feedback recorded in state bind every delegation
- state changes persist in the SQLite kv; plugin and CLI observe the same state
- the workdir guard is enforced in code and cannot be bypassed by prompt content
## findings
- [x] R1 | src/delegate.ts | implementer context must be budget-balanced, not front-loaded | guard: test (tests/context.test.ts)
- [x] R2 | src/patcher.ts | writes must be previewed and workdir-guarded before apply | guard: test (tests/patcher.test.ts)
- [x] R3 | src/delegate.ts | malformed implementer output must not produce tasks | guard: shape check (operations or questions required)
- [x] R4 | src/index.ts, src/cli.ts | delegation verbs must exist in-session and standalone | guard: live smoke + tool catalog
## waived
## findings (2026-12-02 audit: spec deviations / unimplemented parametrisations)
- [ ] R5 | src/index.ts:645 | config_set schema lacks the `models` param — the valid-model-set parametrisation is unreachable from the tool surface | guard: test (schema accepts models; stored as validModels)
- [ ] R6 | src/cli.ts:201 | configure-request reads retired mains.json — sessionIDs always unknown, interrupt-all + steer cannot target any session | guard: read fleet.mains from the store instead
- [ ] R7 | src/engine/queue.ts | no mutual exclusion: the idle hook and the availability heartbeat can both pass → the same job submits twice | guard: session-scoped submission lock (kv flag) or queue-status transition before dispatch
- [ ] R8 | src/editor/client.ts (focusSessionChat) | turn end never records lastFocusedAt → the panel's MRU focus-back ranks on begin/join timestamps only | guard: record on every turn end
- [ ] R9 | src/index.ts (fleet_assign) | warmup announced ("[warming]") without verifying the model actually loaded on the node | guard: verify via /api/inference/loaded-models before announcing
- [ ] R10 | src/engine/queue.ts (runDelegate detached) | the queued job's delegate mutates the shared state concurrently with the turn's saves — last-write-wins clobber | guard: serialize state writes through a single save path (the workspace lock or a save queue)
- [ ] R11 | src/console/mini.ts (cleanseTag) | adopted mains carry sessionID "adopted" — configure-request cannot interrupt them | guard: adopt with the wm-title→session lookup from the store
## waived
