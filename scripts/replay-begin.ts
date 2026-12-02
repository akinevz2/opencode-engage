/** Replay driver: the corrected project initialisation procedure, straight
 * through the refactored plugin modules — beginProject (move→use ordering)
 * then the console spawn pass, with the durable registry backing. */
import { homedir } from "node:os"
import { readFileSync } from "node:fs"
import { beginProject } from "../src/workspace/tag"
import { resolveConfig } from "../src/config"
import { ensureFleetConsoles, pruneConsoles } from "../src/console/mini"
import { openReconDb, jsonStorage } from "../src/infra/recondb"
import { loadState, normalize, saveState } from "../src/infra/state"

// the shell-start env fragment (this driver does not run under a login shell)
try {
  const fragment = readFileSync(`${homedir()}/.local/share/exports.d/opencode.env`, "utf8")
  for (const line of fragment.split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2]
  }
} catch { /* no fragment */ }

const config = resolveConfig()
const storage = jsonStorage(openReconDb(`${homedir()}/.local/state/opencode-engage/engage.db`))
const state = normalize(await loadState(storage), config.rotation, config.stateThreadLimit)
state.sessionAgentWinid = "0x400003"

console.log("── step 1: beginProject (allocate → move editor → use → layout → panel)")
const result = await beginProject("auto-coding", state.sessionAgentWinid, storage)
console.log("  tag:", result.tag)
console.log("  opencode:", result.opencode)
console.log("  detail:", result.detail)

state.project = { name: "auto-coding", tag: result.tag, startedAt: new Date().toISOString(), winid: result.opencode ?? undefined }

console.log("── step 2: prune dead console registrations")
console.log("  pruned:", (await pruneConsoles(state, storage)).join(", ") || "none")

console.log("── step 3: ensureFleetConsoles (one opencode mini per node, tiled adjacent)")
const consoles = await ensureFleetConsoles(config, state, storage)
for (const c of consoles) {
  console.log(`  ${c.node}: spawned=${c.spawned} — ${c.detail}`)
  if (c.window) {
    console.log(`    placement: tag=${c.window.placement.tag} frame=${c.window.placement.framePath} relativeToMain=${c.window.placement.relativeToMain}`)
  }
}

await saveState(storage, state)
console.log("── done: state saved (registry + fleet view persisted)")
process.exit(0)
