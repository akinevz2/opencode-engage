# rigor
## pairs
- user intent <-> plan: prompts are built from state (brief, steering, feedback, spec), never hardcoded
- proposal <-> execution: apply.ts runs operations only after the proposal was approved by the operator
- spec invariants <-> review: every stored invariant reaches the reviewer on the next pass
- steering <-> plan: directives stored via tools are visible to the next planner call
- feedback <-> plan: feature feedback stored via tools is visible to the next planner call
- plugin <-> cli: both share one SQLite store; same state visible from both
## invariants
- no mutation executes without an operator-approved proposal
- every stored spec invariant reaches planner and reviewer prompts on the next pass
- steering and feedback recorded in state appear in the next planner prompt
- state changes persist in the SQLite kv; plugin and CLI observe the same state
- the executor guard is enforced in code and cannot be bypassed by prompt content
## findings
- [x] R1 | src/prompts.ts | planner mission is hardcoded to unsloth-hardening; no way to init a new context | guard: test (tests/spec.test.ts)
- [x] R2 | src/state.ts | no storage for steering, feedback, project brief, or spec invariants | guard: test (tests/spec.test.ts)
- [x] R3 | src/pipeline.ts | reviewer sees no project invariants; cannot enforce a development spec | guard: test (tests/spec.test.ts)
- [x] R4 | src/index.ts, src/cli.ts | no tools/verbs for init, steer, feedback, spec | guard: test (tests/spec.test.ts)
## waived
