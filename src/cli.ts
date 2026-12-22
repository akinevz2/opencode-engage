#!/usr/bin/env bun
/** src/cli.ts — the THIN ENTRY (the runner rewire): argv → the runner's
 *  `Help | Run` resolution → the verb executor through its context →
 *  the exit code. The ~18-case switch is gone; the bodies live as verb
 *  executors in src/runner/verbs.ts, help is composed in help.ts, the
 *  per-verb capabilities are decided in context.ts.
 *
 * Runs outside OpenCode against the same SQLite store the plugin uses
 * (~/.local/state/opencode-engage/engage.db):
 *
 *   bun run src/cli.ts delegate [--workdir <dir>] [--files a,b] <task words...>
 *   bun run src/cli.ts show <id> | apply <id> | answer <id> <text> | reject <id> [reason]
 *   bun run src/cli.ts status | compact
 *   bun run src/cli.ts init <goal> | steer <directive> | feedback <feature> <note> | spec add|remove <invariant>
 */

// the panel's buttons `spawn` this file by PATH with the WM environment —
// argv[0] handling stays identical to the pre-runner cli
export { runVerb } from "./runner"

const [verb = "status", ...rest] = process.argv.slice(2)
const code = await import("./runner").then((r) => r.runVerb([verb, ...rest]))
process.exit(code)
