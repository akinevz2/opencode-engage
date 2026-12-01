import { spawn as nodeSpawn } from "node:child_process"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { emitEvent } from "./events"

const STATE_DIR = () =>
  process.env.UNSLOTH_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/unsloth-engage`

function monitorFile(): string {
  return join(STATE_DIR(), "monitor.json")
}

function repoDir(): string {
  return process.env.UNSLOTH_ENGAGE_REPO ?? `${homedir()}/development/system/unsloth-engage`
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
export async function ensureMonitor(): Promise<MonitorResult> {
  if (!process.env.DISPLAY) return { spawned: false, detail: "no DISPLAY; cannot spawn a monitor window" }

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
    "launch_alacritty",
    ["--urgent", "--bind", "-d", repoDir(), "bun run src/tui.ts"],
    { detached: true, stdio: "ignore" },
  )
  await new Promise((resolve) => setTimeout(resolve, 1300))
  const winid = hc(["attr", "clients.focus.winid"])
  if (!winid) {
    return { spawned: true, detail: "spawned, but no focused window detected (WM absent?)" }
  }
  try {
    writeFileSync(monitorFile(), JSON.stringify({ pid: child.pid, winid, ts: new Date().toISOString() }))
  } catch {
    /* registration is best-effort */
  }
  const detail = focusAndTile(winid)
  emitEvent("operator", "note", "system", `monitor spawned ${winid}: ${detail}`)
  return { spawned: true, winid, detail }
}

/**
 * bring lands the window in the FLOATING layer with focus. To place it into
 * the empty frame: focus it first, then clear the floating attribute while it
 * holds focus, so hlwm inserts it into the focused frame (tiled, side by
 * side with the opencode client). Verified via the floating attribute.
 */
function focusAndTile(winid: string): string {
  hc(["bring", winid]) // focus + raise, floating layer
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
