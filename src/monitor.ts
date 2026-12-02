import { spawn as nodeSpawn } from "node:child_process"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { emitEvent } from "./events"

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

function monitorFile(): string {
  return join(STATE_DIR(), "monitor.json")
}

export function hc(args: string[]): string | null {
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
    return execFileSync("herbstclient", args, { encoding: "utf8", timeout: 5000 }).trim()
  } catch {
    return null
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

/** Focuses an EMPTY frame on the current tag, if one exists: walks the tiling
 * tree, finds a leaf with no clients, and sets each ancestor split's
 * selection along its path — after removing a frame the insertion point must
 * be re-focused so new clients land in the right slot. */
export function focusEmptyFrame(): boolean {
  const walk = (path: string): string | null => {
    const splitType = hc(["attr", `tags.focus.tiling.${path}.split_type`])
    if (!splitType) {
      const count = Number(hc(["attr", `tags.focus.tiling.${path}.client_count`]) ?? "-1")
      return count === 0 ? path : null
    }
    for (let i = 0; i < 4; i++) {
      const child = `${path}.${i}`
      const exists = hc(["attr", `tags.focus.tiling.${child}.index`])
      if (exists === null) break
      const found = walk(child)
      if (found) {
        hc(["attr", `tags.focus.tiling.${path}.selection`, String(i)])
        return found
      }
    }
    return null
  }
  return walk("root") !== null
}

export interface MonitorResult {
  spawned: boolean
  winid?: string
  detail: string
}

/**
 * Monitor routine: ensure the engage-tui window is on the operator's current
 * view, tiled side by side with the opencode client. Spawns it bound to the
 * current view when absent; focuses and re-tiles an existing one.
 */
export async function ensureMonitor(projectArg?: string): Promise<MonitorResult> {
  if (!process.env.DISPLAY) return { spawned: false, detail: "no DISPLAY; cannot spawn a monitor window" }
  const project = projectArg ?? projectName() ?? ""

  if (existsSync(monitorFile())) {
    try {
      const { pid, winid } = JSON.parse(readFileSync(monitorFile(), "utf8")) as {
        pid: number
        winid: string
      }
      const clientExists = winid && hc(["attr", `clients.${winid}.winid`]) === winid
      if (pidAlive(pid) && clientExists) {
        const detail = focusAndTile(winid)
        emitEvent("operator", "note", "system", `monitor ${winid}: ${detail}`)
        return { spawned: false, winid, detail }
      }
    } catch {
      /* stale registration */
    }
  }

  const child = nodeSpawn(
    "herbstclient",
    ["spawn", "alacritty", "-e", "opencode-engage-tui", ...(project ? [project] : [])],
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
    writeFileSync(monitorFile(), JSON.stringify({ pid: spawnedPid, winid, ts: new Date().toISOString() }))
  } catch {
    /* registration is best-effort */
  }
  // deterministic placement: one load puts the observer in its own frame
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
  return { spawned: true, winid, detail: "monitor spawned, placed by load: others left at 1/3, observer right at 2/3" }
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
function leafFramePath(): string | null {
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
