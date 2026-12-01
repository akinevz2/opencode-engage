# opencode-unsloth-tandem

Standalone OpenCode plugin implementing the unsloth tandem hardening pipeline. The
pipeline hardens the **Unsloth service configuration over its own API** — it never
touches the OS, runs no shell commands, and needs no sudo anywhere.

## Pipeline

1. **Plan** — ws-rarebox's `GLM-4.7-Flash` proposes one small, reversible change to the
   Unsloth service configuration (settings, budgets, sandbox preparation, model config)
2. **Reconnaissance (parallel, before any mutation)** — both models propose read-only
   GET probes in parallel; the probes execute against the target host and the results
   become ground truth for the implementer and reviewer
3. **Implement** — ws-minifridge's active implementer model produces the concrete API
   operations (GET current value → PUT/POST the change) grounded in the observations;
   the implementer keeps a persistent thread with **predictive context compaction** (the
   thread is summarized opportunistically, and the budget tightens *before* a long
   reasoning turn begins, using real tokenizer counts from `/v1/chat/count_tokens` and
   the serving context window)
4. **Inquiry loop** — either model may ask the other whether it has observed an abstract
   state-shape configuration; on an **unsure or negative** answer the investigation step
   runs again (fresh parallel recon) and previous knowledge is **ejected from the
   implementer thread via compaction** before a re-implementation attempt
5. **Review** — the planner reviews the operations against the observed ground truth
   (no DELETE, no credential surfaces, no destructive or irreversible changes)
6. **Rotate** — per-model error stats (HTTP errors, unparseable output, rejections) drive
   an automatic switch to the next implementer model after repeated failures
7. **Approve & apply** — proposals land in the chat and as desktop notifications; on
   approval the operations execute against the target Unsloth API, guarded by a hard
   mutating-path allowlist; UI-only changes (keyless access, MCP access, remote/lan
   toggles) are reported as manual steps since the API refuses them by design

## Probe catalog (SQLite)

Recon paths live in a mutable SQLite database (`bun:sqlite`), by default
`~/.local/state/unsloth-tandem/recon.db` (`reconDbPath` option). It seeds itself from
a built-in catalog on first run, then learns: every probe result updates per-path
hit/fail counters, paths are ranked by success rate, model-proposed paths that pass
the read-only guard are remembered automatically, and the `tandem_recon_paths` tool
lists/adds/removes entries.

## Install

Add to `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-unsloth-tandem",
      "options": {
        "rarebox": { "baseURL": "http://ws-rarebox:11434", "apiKeyEnv": "RAREBOX_API_KEY" },
        "minifridge": { "baseURL": "http://192.168.137.25:11434", "tokenFile": "~/token.ws-minifridge" },
        "reconDbPath": "~/.local/state/unsloth-tandem/recon.db",
        "schedule": { "enabled": true, "intervalMinutes": 120 }
      }
    }
  ]
}
```

Secrets are never stored in the config: the rarebox key comes from the environment
(`apiKeyEnv`, default `RAREBOX_API_KEY`), the minifridge token from `UNSLOTH_MINIFRIDGE_TOKEN`
or a token file (`tokenFile`, default `~/token.ws-minifridge`).

For local development, point `package` at the checkout path instead, e.g.
`"/home/kine/development/system/unsloth-tandem"`.

## Manual invocation and introspection (no OpenCode required)

All durable state lives in one SQLite file (default
`~/.local/state/unsloth-tandem/recon.db`): the probe catalog plus a `kv` table holding
the tandem state, proposals, implementer thread and operator notes — introspectable
directly with `sqlite3`. The same pipeline runs standalone through the CLI, sharing
that store with the plugin, so a proposal produced by the scheduler can be approved
from a shell (and vice versa):

```sh
bun run src/cli.ts step            # one pipeline pass
bun run src/cli.ts loop 3          # three back-to-back passes (prototyping driver)
bun run src/cli.ts status          # state, stats, catalog, recent log
bun run src/cli.ts show <id>       # full proposal JSON
bun run src/cli.ts approve <id>    # apply the proposal's API operations
bun run src/cli.ts reject <id> [reason]
bun run src/cli.ts paths add /api/settings/first-token-timeout
```

The CLI resolves secrets from the environment the same way the plugin does
(`RAREBOX_API_KEY`, `UNSLOTH_MINIFRIDGE_TOKEN` or the token file).

## Tools (namespace `tandem`)

| tool | purpose |
| ---- | ------- |
| `tandem_step` | one full pass: plan → inquiries → parallel recon → implement → inquiry loop → review |
| `tandem_recon` | manual reconnaissance round on a target (both models propose probes in parallel) |
| `tandem_probe` | execute specific read-only GET paths (guard-filtered); feeds the catalog |
| `tandem_recon_paths` | inspect/mutate the SQLite probe catalog (list/add/remove) |
| `tandem_inquire` | cross-model inquiry with re-investigation and knowledge ejection |
| `tandem_status` | active model, error stats, pending proposals, catalog size, recent log |
| `tandem_show` | full proposal JSON by id |
| `tandem_approve` | apply the proposal's API operations (allowlist-guarded); UI-only ones are reported manual |
| `tandem_reject` | mark rejected |
| `tandem_compact` | force thread compaction now |

The plugin also schedules itself (`schedule.enabled`): each pass runs with a lock, and new
proposals are announced in a dedicated session plus a desktop notification.

## Safety model

Four independent layers: the planner/implementer/reviewer prompts forbid destructive,
irreversible, and credential-touching changes; a hard code-level guard (`guardOperations`)
rejects any mutation outside a path allowlist, any DELETE, and any path containing
token/credential/oauth/shutdown/delete/purge substrings; recon and probes are read-only
GETs only; execution is propose-then-approve, reads current values before changing them,
and aborts the chain on the first failure.
