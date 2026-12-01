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
