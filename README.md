# opencode-unsloth-engage

Standalone OpenCode plugin: **local-compute development delegation**. The main
session plans and reviews; local models implement file changes with
**budget-balanced context** — relevance-ranked workspace recon, gated injection,
predictive compaction. Invoke it with `/engage maximum resources`.

## Flow

1. **Delegate** — the main session submits a task + workdir; the workspace is
   scanned, files ranked by relevance (path tokens + content boost), and the
   most relevant sources are budget-gated into the local implementer's context
2. **Implement** — the local model (rotating, error-rate driven) returns
   previewed file operations — never applied directly
3. **Review** — the main session inspects the operation diffs (`engage_show`)
4. **Apply** — with the operator's approval, writes land in the workdir, each
   one passing the session's permission rules and the code-level workdir guard
5. **Answer / iterate** — implementer questions are answered into its working
   memory; steering, feedback and spec invariants bind every future delegation

## Context balancing

Context is augmented **as needed, not initialised up front**: a minimal core
payload is measured with the real tokenizer (`/v1/chat/count_tokens`), then
older thread exchanges, further sources and deeper snippets are injected only
while the serving-window budget allows. Everything else stays reachable via
the compaction summary or a follow-up delegation.

## Install

Add to `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-unsloth-engage",
      "options": {
        "rarebox": { "baseURL": "http://ws-rarebox:11434", "apiKeyEnv": "RAREBOX_API_KEY" },
        "minifridge": { "baseURL": "http://192.168.137.25:11434", "tokenFile": "~/token.ws-minifridge" },
        "engageDbPath": "~/.local/state/unsloth-engage/recon.db",
        "schedule": { "enabled": false }
      }
    }
  ]
}
```

Secrets are never stored in the config: keys come from the environment or a
token file. For local development, point `package` at the checkout path.

## Tools (namespace `engage`)

| tool | purpose |
| ---- | ------- |
| `engage_delegate` | submit a task to the local implementer with balanced context |
| `engage_show` | full task record: operations, preview diffs, questions, balance metadata |
| `engage_apply` | apply an approved task's file operations (permission- and guard-gated) |
| `engage_answer` | answer implementer questions into its working memory |
| `engage_reject` | mark a task rejected (nothing applied) |
| `engage_init` / `engage_steer` / `engage_feedback` / `engage_spec` | operator control plane |
| `engage_status` / `engage_compact` | state introspection / manual memory compaction |

The `/engage <phrase>` command forwards the phrase to the session — e.g.
`/engage maximum resources` tells the agent to use the full local rotation.

## Manual invocation and introspection (no OpenCode required)

All durable state lives in one SQLite file (default
`~/.local/state/unsloth-engage/recon.db`). The CLI shares that store with the
plugin:

```sh
bun run src/cli.ts delegate [--workdir <dir>] [--files a,b] <task words...>
bun run src/cli.ts show <id> | apply <id> | answer <id> <text> | reject <id> [reason]
bun run src/cli.ts status | compact
bun run src/cli.ts init <goal> | steer <directive> | feedback <feature> <note> | spec add|remove <invariant>
```

## Project tags

Project workspace tags are named with a **2-word combination** (worst case 3,
when the first two are too short) derived from the project summary — e.g. the
summary "engage local delegation engine and monitor TUI" names the tag
`engage-local`. Keep project names to two meaningful words where possible.

## Safety model

Four independent layers: the implementer prompt forbids touching anything
outside the sources or the workdir; the code-level guard (`resolveSafe` +
realpath) rejects escaping paths; every operation is dry-run previewed before
apply; and execution is propose → review → approve → apply, stopping at the
first failed write. Malformed implementer output cannot produce tasks.
