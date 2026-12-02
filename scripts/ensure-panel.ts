/** Panel replacement driver: fresh engage control panel + WM event listener
 * + console re-assert, without re-running the full begin procedure. */
import { homedir } from "node:os"
import { readFileSync, rmSync } from "node:fs"
import { resolveConfig } from "../src/config"
import { ensureMonitor, readMonitorRegistration } from "../src/panel/window"
import { ensureFleetConsoles, assertFleetLayout } from "../src/console/mini"
import { openReconDb, jsonStorage } from "../src/infra/recondb"
import { loadState, normalize, saveState } from "../src/infra/state"
import { clientAlive } from "../src/registry/placement"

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

// auto-replace: when the deployed binary is NEWER than the running panel's
// start, the panel is superseded + respawned (the recurring dance, automatic)
const { statSync } = await import("node:fs")
const stale = readMonitorRegistration()
let replace = false
if (stale?.winid && clientAlive(stale.winid)) {
  try {
    const panelPid = Number(hc(["attr", `clients.${stale.winid}.pid`]) ?? 0)
    const startedAt = panelPid ? statSync(`/proc/${panelPid}`).mtime.getTime() : 0
    const binaryMtime = statSync(`${homedir()}/.local/bin/opencode-engage-panel`).mtime.getTime()
    if (binaryMtime > startedAt) {
      console.log(`panel ${stale.winid} runs an older binary — superseding`)
      replace = true
    } else {
      console.log(`panel ${stale.winid} is current — reusing`)
    }
  } catch {
    replace = true
  }
  if (replace) {
    const { patchResource } = await import("../src/registry/store")
    const handles = await listResourcesHandle(storage)
    for (const handle of handles) {
      if (handle.component === "fleet-monitor" && handle.winid === stale.winid && handle.state === "live") {
        await patchResource(storage, handle.id, {
          state: "closed",
          lastCleanup: { ts: new Date().toISOString(), detail: "superseded (binary newer)", ok: true },
        })
      }
    }
    const panelPid = Number(hc(["attr", `clients.${stale.winid}.pid`]) ?? 0)
    if (panelPid) process.kill(panelPid, "SIGTERM")
    await new Promise((resolve) => setTimeout(resolve, 800))
  }
} else if (stale?.winid) {
  rmSync(`${homedir()}/.local/state/opencode-engage/monitor.json`, { force: true })
}

import { listResources as listResourcesHandle } from "../src/registry/store"
import { hc } from "../src/registry/placement"

console.log("── step 1: ensureMonitor (fresh engage control panel)")
const panel = await ensureMonitor(state.project?.name ?? "")
console.log(`  ${panel.detail}`)

console.log("── step 2: ensureFleetConsoles (re-assert the frame contract)")
const consoles = await ensureFleetConsoles(config, state, storage)
for (const c of consoles) console.log(`  ${c.node}: ${c.detail}`)

console.log("── step 3: layout contract")
const mainsRanked = Object.entries(state.fleet.mains)
  .filter(([winid]) => clientAlive(winid))
  .sort((a, b) => (b[1].lastFocusedAt ?? "").localeCompare(a[1].lastFocusedAt ?? ""))
  .map(([winid]) => winid)
const mainList = mainsRanked.length > 0
  ? mainsRanked
  : [state.fleet.main?.winid ?? state.sessionAgentWinid ?? null].filter(Boolean) as string[]
const ok = assertFleetLayout(
  state.project?.tag ?? "auto-coding",
  mainList,
  readMonitorRegistration()?.winid ?? null,
  Object.values(state.fleet.consoles).map((w) => w.winid),
)
console.log(`  asserted: ${ok}`)

await saveState(storage, state)
console.log("── done")
process.exit(0)
