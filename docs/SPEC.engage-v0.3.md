# ENGAGE v0.3 — HARDENING & WORK-QUEUE SPEC

Captured from the developer brief of 2026-12-22. Status of every item
is explicit: SPECIFIED (implementation-ready), DESIGN (open questions
to settle), or PROTOTYPE (build first, learn, then finalize). Nothing
here is "maybe" — unowned items are listed in the ownership table at
the bottom. The engage-panel work happens in THIS repo
(development/personal/opencode-engage); the herbctl-side library work
(new_attr machinery) runs in its OWN OpenCode session.

Reference bugs and incidents live in ~/development/broken-inventory.txt
(B-003/B-004); the panel is "highly unfinished, needs mouse
interactability" — this spec supersedes that state.

---

## A. `herbctl track` — attach-once semantics (BUG, SPECIFIED)

Observed: `herbctl track` attached to the same client MULTIPLE times;
the zombies each consumed WM events → high CPU. This is an
attach-registry correctness bug, not a perf bug: one tracked client
MUST own at most one live tracker.

Requirements:
1. Attach must be idempotent: tracking an already-tracked client is a
   no-op that REPLIES the tracker to the caller (stdout/pid), never a
   second tracker instance.
2. The authoritative answer to "who tracks this client" is the WM
   itself: the tracked client carries a custom attribute (see N)
   naming its tracker (session title / tracker id). No in-file,
   in-memory or pidfile registry — the process table and the
   filesystem are both non-authoritative (the orchestrate contract).
3. A tracker verifies its claim before the event loop: it re-reads
   the attribute; foreign attribute → refuse (exit 2 with the
   reason, automation-friendly); attribute equals self → proceed
   (resume path); empty → claim it via new_attr and proceed.
4. Death cleanup: on tracker death the client's tracker attribute
   resets (the tracker's finally, signal-safe; idempotent —
   re-running clears the stale mark if the pid is gone).

## B. `herbctl track` — merge `--sentry`, the IPC pipe (DESIGN)

Specified: `--sentry` merges INTO `track` as one user- and
automation-friendly command. The tracked client is marked via a
herbstluftwm CUSTOM PROPERTY (new_attr machinery) whose value is the
PATH of a named pipe serving as the track instance's stdio/IPC
socket.

Purpose of the IPC socket — TO BE DISCUSSED in detail (explicitly
flagged by the developer). Candidate affordances to weigh:
- external subscribers (tests, orchestrator, other agents) can
  observe the tracked session's lifecycle events without each
  spawning its own tracker (the b) bug dies twice);
- remote-control of ONE tracker: attach/detach, status queries —
  one WM event consumer per client, many readers;
- the engage daemon and the panel read the same feed.
Decide: pipe vs unix socket (multi-reader fanout favors a unix
SOCKET or a hub over a oneshot FIFO), the message framing
(line-JSON likely), lifecycle ownership of the pipe file, and
whether the pipe lives under /run/user/1000 or the session dir.

The new_attr LIBRARY machinery runs in a SEPARATE OpenCode session
(user specifies the implementation there — see N). `track` is
specified HERE and returns to this session once the library is ready.

## C. Orchestrator identity — the 50LOC standalone file (SPECIFIED)

Clean-room, rigorously documented, extracted from fb4f134's
orchestrator code:
- ONE standalone file, hard ceiling 50 LOC, precisely outlining the
  contract; no fallbacks (a refusal is terminal — as fb4f134
  already established).
- The engage CALLER sets the orchestrator window. The orchestrator is
  GRABBED at the instant the engage command runs, and is defined as
  EXACTLY the client that holds focus (`hc attr clients.focus.winid`)
  at: (i) point of engage-invocation, OR (ii) any point AFTER the
  orchestrator has lost focus — implemented as a callback registered
  by the client to fire exactly ONCE (1 time) on the NEXT
  user-submitted message in the orchestrator session (matching once
  the orchestrator is focused again — i.e. the user submits an
  author-verified turn, titleMatchesSession applies, empty titles
  match NOTHING).
- This is the re-read-when-needed identity rule: never cached
  process state; the WM attribute path is the truth.

## D. herbctl library types — Client + Agent (DESIGN)

Client (minimum): the herbstluftwm window as a typed object —
winid + metadata, accessed LAZILY through the herbstutil library
methods (attr reads, no hardcoded WM values, fail-soft per dots
doctrine).

Agent: an EXTENSION of Client — the window PLUS, cohesively on top,
the OpenCode session actually running inside the TUI inside that
terminal client (session id via the established acquisition
patterns — IPC/registry as the fb4f134 panel architecture did, never
title parsing as a source of truth).

Open questions (to discuss with the developer before building):
- WHERE the Client↔session association is stored (custom attributes
  vs the engage registry file) and who owns its lifecycle;
- how much of HerbctlClient (e10b908's HlwmClient) is reused vs
  ported to herbstutil as a shared typed domain layer (one home, no
  twin types);
- Agent equality & identity over a session's lifetime (resumed
  sessions, session-id changes).

Unit tests — TO BE DISCUSSED (flagged explicitly). Candidate
position: the laws-table style already used in the repos (each law
gets a named test, typed domain parsing gets fixture-port tests)
with the live-test suite kept separate (HERBCTL_LIVE_TESTS=1).

## E. `engage` tag daemon (SPECIFIED — clean-room)

- The plugin spawns a tag DAEMON that OWNS the engage session
  (one per engaged tag; owns layout asserts, resource registry,
  the panel, the queue).
- Rigorously documented clean-room implementation; explicitly NOT
  the current implicit wiring in the plugin entry file.

## F. `engage-control-panel` — lazily spawned, daemon-owned (SPECIFIED)

- A lazily spawned and managed resource owned by the engage daemon.
- The whole mutable plugin state lives in ONE separate file (to be
  shown to the developer in the editor after implementation):
    - the tag the session is on
    - the orchestrator client
    - the worker client list
    - the control-panel handle
    - the mapping of all of these to OpenCode sessions
- The panel updates LIVE with state changes (REACTIVE design): at all
  times synchronized with (i) the current tag's open orchestrator,
  (ii) spawned worker TUIs, (iii) the work queue.
- Must be mouse-interactable (the currently observed deficiency).

## G. `engage-work-queue` (SPECIFIED — PROTOTYPE FIRST)

Purpose: the communication hub through which the orchestrator
delegates work to spawned worker sessions — the core benefit being
multiple models and multiple providers working in PARALLEL, while
each chat stays directly user-interactable. The orchestrator often
runs tasks more complex than what it should dispatch to workers; the
queue is the developer's scratch space for potentially unrelated
tasks that must NOT immediately seize the orchestrator's attention.

Panel UI (design language follows the opencode CLI itself):
- a text AREA positioned BELOW the tab-traversable worker clients;
- focusing it and submitting with RETURN adds the text as a numbered
  item to a scrollable queue;
- SHIFT-RETURN and CTRL-RETURN produce a linebreak (no submit).

Orchestrator side:
- the orchestrator session gets a listener on end-of-turn events;
  having COMPLETED the current event, it is served the popped
  work-queue item (with its item index).
- NOT a pure message-queue re-implementation — one targeted addition:
  after receiving a queued item, the orchestrator gets a TOOL to
    1. pass the item + relevant context to ONE connected worker
       session — this must REGISTER the orchestrator as a subscriber
       to every end-of-turn event of that worker session so the
       delegated outcome arrives ASYNCHRONOUSLY from the subagent; or
    2. mark the item in-progress on the panel when it decides to
       begin work WITHOUT delegation.
- Priority when the orchestrator picks up an item: exploration and
  question-asking FIRST — delegation or in-progress marking comes
  after understanding the item.

## N. new_attr machinery (SEPARATE SESSION — in flight)

herbstluftwm custom attributes via `new_attr`: the library layer to
declare/set/read/remove custom properties on WM objects, exclusive
mutex semantics on tracked clients, the tracker/IPC-pipe path
property (feeds A and B). Implemented in its own OpenCode session to
be specified by the developer there; `herbctl track` (A/B) resumes
in THIS session once the library code is ready.

---

## OWNERSHIP

| Item | Repo | Session |
|------|------|---------|
| A (track attach-once) | dots/herbctl | this |
| B (track merge + IPC) | dots/herbctl | this (after N) |
| C (orchestrator file) | personal/opencode-engage | this |
| D (Client/Agent types) | dots/herbctl + engage | this (after N) |
| E (tag daemon) | personal/opencode-engage | this |
| F (panel + state file) | personal/opencode-engage | this |
| G (work queue) | personal/opencode-engage | this | PROTOTYPE ASP |
| N (new_attr library) | dots (herbstutil/herbctl) | the new session |

Recommended build order: N (session running now) → A → B → G
prototype → C → F → E → D-finalization.
