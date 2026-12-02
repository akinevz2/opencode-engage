/** The PANEL resource: the fleet-manager control panel window — spawning,
 * deterministic placement, focus helpers, its registration record, and its
 * cleanup handler. */
import { readFileSync, writeFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn as nodeSpawn } from "node:child_process"
import { emitEvent } from "../infra/events"
import { registerCleanupHandler, type CleanupResult, type ResourceDescriptor } from "../registry/resources"
import { hc, clientAlive, terminateClient, findClientsByTitle, focusEmptyFrame, terminate } from "../registry/placement"

const STATE_DIR = () =>
  process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`

/** The running project's name, from the shared SQLite store (null when none). */
export function projectName(): string | null {
  try {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
    const db = new Database(join(STATE_DIR(), "engage.db"), { readonly: true })
    const row = db.query("SELECT value FROM kv WHERE key = 'state'").get() as
      | { value: string }
      | null
    db.close()
    if (!row) return null
    const state = JSON.parse(row.value) as { project?: { name?: string } | null }
    return state.project?.name ?? null
  } catch {
    return null
  }
}

export function monitorFile(): string {
  return join(STATE_DIR(), "monitor.json")
}

export interface MonitorRegistration {
  pid?: number
  winid: string
}

export function monitorRecord(): MonitorRegistration | null {
  try {
    return JSON.parse(readFileSync(monitorFile(), "utf8"))
  } catch {
    // registry fallback: the live fleet-monitor descriptor is the source of
    // truth — recovery paths may clear the legacy file while the panel lives
    try {
      const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
      const db = new Database(join(STATE_DIR(), "engage.db"), { readonly: true })
      const row = db.query("SELECT value FROM kv WHERE key = 'resources'").get() as
        | { value: string }
        | null
      db.close()
      if (!row) return null
      const handles = (JSON.parse(row.value) as {
        handles?: { component: string; state: string; winid?: string; pid?: number }[]
      }).handles ?? []
      const panel = handles.find((h) => h.component === "fleet-monitor" && h.state === "live" && h.winid)
      return panel ? { pid: panel.pid ?? 0, winid: panel.winid as string } : null
    } catch {
      return null
    }
  }
}

export function writeMonitorRecord(record: MonitorRegistration & { ts?: string }): void {
  try {
    writeFileSync(monitorFile(), JSON.stringify(record))
  } catch {
    /* best-effort */
  }
}

/** Reads the registered monitor record (legacy alias). */
export function readMonitorRegistration(): MonitorRegistration | null {
  return monitorRecord()
}

export interface MonitorResult {
  spawned: boolean
  winid?: string
  detail: string
}

/**
 * Monitor routine: ensure the fleet-manager window is on the operator's
 * current view, tiled side by side with the opencode client. Spawns it bound
 * to the current view when absent; focuses and re-tiles an existing one.
 */
export async function ensureMonitor(projectArg?: string): Promise<MonitorResult> {
  if (!process.env.DISPLAY) return { spawned: false, detail: "no DISPLAY; cannot spawn a monitor window" }
  const project = projectArg ?? projectName() ?? ""

  if (existsMonitorRegistration()) {
    const { pid, winid } = monitorRecord()!
    const clientExists = winid && hc(["attr", `clients.${winid}.winid`]) === winid
    if (pidAlive(pid ?? 0) && clientExists) {
      const detail = focusAndTile(winid)
      emitEvent("operator", "note", "system", `monitor ${winid}: ${detail}`)
      return { spawned: false, winid, detail }
    }
  }

  const child = nodeSpawn(
    "herbstclient",
    [
      "spawn",
      "alacritty",
      "--title",
      "engage-control-panel",
      "-e",
      "opencode-engage-panel",
      ...(project ? [project] : []),
    ],
    { detached: true, stdio: "ignore" },
  )
  void child
  await new Promise((resolve) => setTimeout(resolve, 1300))
  const winid = hc(["attr", "clients.focus.winid"])
  if (!winid) {
    return { spawned: true, detail: "spawned, but no focused window detected (WM absent?)" }
  }
  const spawnedPid = Number(hc(["attr", `clients.${winid}.pid`]) ?? child.pid) || child.pid
  try {
    writeMonitorRecord({ pid: spawnedPid, winid, ts: new Date().toISOString() })
  } catch {
    /* registration is best-effort */
  }
  // deterministic placement: one load puts the panel in its own frame
  // (right, 2/3) with every other visible client of the tag grouped left
  // (1/3) — no bring/floating dance, no frame-focus races
  const tag = hc(["attr", `clients.${winid}.tag`]) ?? ""
  const tagDump = tag ? (hc(["dump", tag]) ?? "") : ""
  const others = (tagDump.match(/0x[0-9a-f]+/g) ?? []).filter((w) => w !== winid)
  const layout = others.length
    ? `(split horizontal:0.3333:0 (clients horizontal:0 ${[...new Set(others)].join(" ")}) (clients horizontal:0 ${winid}))`
    : `(clients horizontal:0 ${winid})`
  hc(["load", tag, layout])
  emitEvent("operator", "note", "system", `monitor spawned ${winid}: placed by load (others left, observer right)`)
  // EVERY spawn registers itself in the durable registry — single source, so
  // the tool, the driver, and begin all leave a live handle behind
  try {
    const { addResource } = await import("../registry/store")
    const { makeDescriptor } = await import("../registry/resources")
    const { openReconDb, jsonStorage } = await import("../infra/recondb")
    await addResource(
      jsonStorage(openReconDb(`${process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`}/engage.db`)),
      makeDescriptor({
        kind: "window",
        component: "fleet-monitor",
        winid,
        pid: spawnedPid,
        description: "engage control panel (registered at spawn)",
      }),
    )
  } catch {
    /* registration is best-effort */
  }
  // the WM event listener dispatches this panel's destruction (dependency
  // cascade) — event-driven, never polled
  try {
    const { ensureWmListener } = await import("./watchdog")
    const { openReconDb, jsonStorage } = await import("../infra/recondb")
    const detail = await ensureWmListener(jsonStorage(openReconDb(`${process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`}/engage.db`)))
    emitEvent("operator", "note", "system", detail)
  } catch {
    /* listener arming is best-effort */
  }
  return { spawned: true, winid, detail: "monitor spawned, placed by load: others left at 1/3, observer right at 2/3" }
}

function existsMonitorRegistration(): boolean {
  try {
    readFileSync(monitorFile(), "utf8")
    return true
  } catch {
    return false
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * bring lands the window in the FLOATING layer with focus. To place it into
 * the empty frame: focus it first, then clear the floating attribute while it
 * holds focus, so hlwm inserts it into the focused frame (tiled, side by
 * side with the opencode client). Verified via the floating attribute.
 */
function focusAndTile(winid: string): string {
  hc(["bring", winid]) // focus + raise, floating layer
  // after a frame removal the insertion point must be re-focused: move frame
  // focus to an empty frame (if any) so the client tiles into the right slot
  focusEmptyFrame()
  let detail = "focused (floating)"
  hc(["attr", `clients.${winid}.floating`, "false"])
  const floating = hc(["attr", `clients.${winid}.floating`])
  if (floating !== "false") {
    hc(["jumpto", winid])
    hc(["attr", `clients.${winid}.floating`, "false"])
    const after = hc(["attr", `clients.${winid}.floating`])
    if (after !== "false") {
      return `focused, still floating (${after ?? "unknown"})`
    }
  }
  // The window joined the focused frame; enforce the side-by-side algorithm
  // on that frame (default layouts are grid/max, which hide the pane).
  const leaf = leafFramePath()
  if (leaf) {
    const algo = hc(["attr", `tags.focus.tiling.${leaf}.algorithm`])
    if (algo && algo !== "horizontal") {
      hc(["attr", `tags.focus.tiling.${leaf}.algorithm`, "horizontal"])
      return "focused and tiled side by side (horizontal)"
    }
  }
  return "focused and tiled into the frame"
}

/** Walks the tiling tree along selections down to the focused clients frame. */
export function leafFramePath(): string | null {
  let path = "root"
  for (let depth = 0; depth < 8; depth++) {
    const splitType = hc(["attr", `tags.focus.tiling.${path}.split_type`])
    if (!splitType) return path
    const selection = hc(["attr", `tags.focus.tiling.${path}.selection`])
    if (!selection) return path
    path += `.${selection}`
  }
  return path
}

/** Focus the project's companion terminal (the panel window). */
export function focusCompanion(): string {
  const record = monitorRecord()
  if (!record?.winid) return "no companion registered"
  if (hc(["jumpto", record.winid]) !== null) return `companion ${record.winid} focused`
  return "companion focus failed"
}

// ── the panel's cleanup handler ─────────────────────────────────────────────
registerCleanupHandler("fleet-monitor", (descriptor: ResourceDescriptor): CleanupResult => {
  const winid = descriptor.winid ?? ""
  if (winid && clientAlive(winid)) {
    const closed = terminateClient(winid)
    terminate(descriptor.pid)
    return { ok: !clientAlive(winid), detail: closed ? `monitor ${winid} closed` : `close failed for ${winid}` }
  }
  // discovery fallback: the panel's alacritty title mirrors its identity
  const discovered = [
    ...findClientsByTitle("engage-fleet-panel"),
    ...findClientsByTitle("opencode-engage-fleet"),
    ...findClientsByTitle("opencode-engage-tui"),
  ]
  for (const candidate of discovered) {
    terminateClient(candidate)
  }
  return {
    ok: discovered.every((w) => !clientAlive(w)),
    detail: discovered.length
      ? `monitor recovered by title discovery: ${discovered.join(", ")} closed`
      : "no monitor window found — already gone",
  }
})

/** Removes the legacy registration files (superseded by the durable
 * registry; regenerated on the next begin). */
export function clearLegacyRegistrationFiles(): void {
  for (const file of ["monitor.json", "fleet.json"]) {
    try {
      rmSync(join(STATE_DIR(), file), { force: true })
    } catch {
      /* best-effort */
    }
  }
}
