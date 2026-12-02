/** The engage daemon: ONE persistent process hosting BOTH channels —
 * the `herbstclient -i` WM hook stream AND the named-socket IPC server.
 *
 * WM hooks dispatched:
 *   - `destroy <panelWinid>`   → panel dismissal: the panel handle closes and
 *                                the DEPENDENCY CASCADE deallocates the
 *                                consoles through their own handlers
 *                                (skipped when the panel was replaced, not
 *                                dismissed — the superseded guard)
 *   - `destroy <consoleWinid>` → the operator closed a console: the node
 *                                leaves the session, broadcast to clients
 *   - `layout_changed <tag>`   → the workspace's layout-disturbance flag
 *                                (suppressed while the plugin reports busy)
 *
 * Socket protocol (newline JSON) — the ONLY dynamic channel, no files:
 *   daemon → client: snapshot { consoles, mains, layout } on connect;
 *                    consoles / mains / layout updates on change
 *   client → daemon: console-exit { node, status } (a mini process died
 *                    while its terminal client may remain); layout-busy /
 *                    layout-clean (the plugin's own loads); refresh (the
 *                    plugin changed the store — re-read + broadcast)
 */
import { spawn as nodeSpawn } from "node:child_process"
import { readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import "../console/mini" // side-effect: registers the console cleanup handler
import { registerCleanupHandler, type CleanupResult, type ResourceDescriptor } from "../registry/resources"
import { listResources, saveResources, cascadeDeadOwners, patchResource } from "../registry/store"
import { pidAlive, terminate, clientAlive, clientTitle } from "../registry/placement"
import { emitEvent } from "../infra/events"
import { openReconDb, jsonStorage } from "../infra/recondb"
import { logger, logStderrFd } from "../infra/log"
import { dismissConsoleSession } from "../console/mini"
import { probeNode } from "../node/probe"
import { readStoredConfig, resolveToken } from "../node/machines"
import { startEngageSocket, type SocketServerHandle, type EngageReport } from "../ipc/socket"
import type { JsonStorage } from "../infra/state"

const STATE_DIR = () =>
  process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`

// ── the listener resource's own cleanup handler ─────────────────────────────
registerCleanupHandler("panel-watchdog", (descriptor: ResourceDescriptor): CleanupResult => {
  terminate(descriptor.pid)
  return { ok: true, detail: `engage daemon pid ${descriptor.pid ?? "?"} terminated` }
})

function listenerFile(): string {
  return join(STATE_DIR(), "panel-watchdog.json")
}

function readListenerRecord(): { pid: number } | null {
  try {
    return JSON.parse(readFileSync(listenerFile(), "utf8"))
  } catch {
    return null
  }
}

function registryStorage(): JsonStorage {
  return jsonStorage(openReconDb(`${STATE_DIR()}/engage.db`))
}

/** Ensures ONE daemon is running (idempotent; a dead pid self-heals). */
export async function ensureWmListener(storage: JsonStorage): Promise<string> {
  const existing = readListenerRecord()
  if (existing && pidAlive(existing.pid)) {
    return `engage daemon already running (pid ${existing.pid})`
  }
  // the daemon is detached WITH a stderr sink: uncaught output collects
  // in the log file (never the terminal)
  const child = nodeSpawn(process.execPath, [realpathSync(join(import.meta.dir, "watchdog.ts"))], {
    detached: true,
    stdio: ["ignore", "ignore", logStderrFd()],
  })
  child.unref()
  try {
    writeFileSync(listenerFile(), JSON.stringify({ pid: child.pid, ts: new Date().toISOString() }))
  } catch {
    /* best-effort */
  }
  // the daemon is a resource: close_workspace terminates it through this
  // handler; it depends on the workspace (the fleet dies with the project)
  const { addResource } = await import("../registry/store")
  const { makeDescriptor } = await import("../registry/resources")
  const handles = await listResources(storage)
  const workspace = handles.find((h) => h.component === "project-tag" && h.state === "live")
  await addResource(
    storage,
    makeDescriptor({
      kind: "watchdog",
      component: "panel-watchdog",
      pid: Number(child.pid),
      dependsOn: workspace ? [workspace.id] : undefined,
      description: "engage daemon (wm hooks + named-socket IPC)",
    }),
  )
  return `engage daemon armed (pid ${child.pid})`
}

// ── the daemon process ───────────────────────────────────────────────────────

const layout = { dirty: true, since: new Date().toISOString(), busyUntil: 0 }

async function currentSnapshot(): Promise<{ consoles: Record<string, unknown>; mains: Record<string, unknown> }> {
  const storage = registryStorage()
  const { loadState, saveState } = await import("../infra/state")
  const state = await loadState(storage)
  // validate-before-prune: every client entry is checked against the WM
  // BEFORE it enters a snapshot — invalid entries are pruned from the store
  // (so no consumer ever sees a dead winid)
  const consoles: Record<string, unknown> = {}
  let pruned = false
  for (const [node, win] of Object.entries(state.fleet.consoles)) {
    if (clientAlive(win.winid)) {
      consoles[node] = { winid: win.winid, pid: win.pid, model: win.model ?? null, title: win.title }
    } else {
      delete state.fleet.consoles[node]
      delete state.fleet.assignments[node]
      pruned = true
      logger.warn("daemon", `snapshot pruned invalid console ${node} (${win.winid})`)
    }
  }
  const mains: Record<string, unknown> = {}
  for (const [winid, entry] of Object.entries(state.fleet.mains)) {
    if (clientAlive(winid)) {
      mains[winid] = { sessionID: entry.sessionID, lastFocusedAt: entry.lastFocusedAt }
    } else {
      delete state.fleet.mains[winid]
      pruned = true
      logger.warn("daemon", `snapshot pruned invalid main ${winid}`)
    }
  }
  if (pruned) await saveState(storage, state)
  return { consoles, mains }
}

async function onWindowDestroyed(winid: string): Promise<void> {
  const storage = registryStorage()
  const handles = await listResources(storage)
  const live = handles.filter((h) => h.state === "live")

  const panel = live.find((h) => h.component === "fleet-monitor" && h.winid === winid)
  if (panel) {
    // superseded guard: a REPLACED panel must not tear the fleet down
    const newerPanel = live.some((h) => h.component === "fleet-monitor" && h.winid !== winid)
    panel.state = "closed"
    panel.lastCleanup = {
      ts: new Date().toISOString(),
      detail: newerPanel ? "superseded by a newer panel" : "panel window destroyed (wm event)",
      ok: true,
    }
    await saveResources(storage, handles)
    if (newerPanel) {
      emitEvent("operator", "note", "system", `control panel ${winid} replaced — cascade skipped`)
      return
    }
    const report = await cascadeDeadOwners(storage)
    await saveResources(storage, handles)
    const closed = report.filter((r) => r.ok).length
    emitEvent(
      "operator",
      "note",
      "system",
      `control panel ${winid} destroyed — ${closed} dependent handle(s) deallocated (dependency cascade)`,
    )
    return
  }

  const consoleHandle = live.find((h) => h.component === "fleet-consoles" && h.winid === winid)
  if (consoleHandle) {
    consoleHandle.state = "closed"
    consoleHandle.lastCleanup = {
      ts: new Date().toISOString(),
      detail: "console window destroyed (wm event)",
      ok: true,
    }
    await saveResources(storage, handles)
    const { loadState, saveState } = await import("../infra/state")
    const state = await loadState(storage)
    const node = Object.keys(state.fleet.consoles).find((n) => state.fleet.consoles[n].winid === winid)
      ?? clientTitle(winid)?.replace("engage-console ", "")
      ?? ""
    if (node) {
      // the node LEAVES THE SESSION (console + assignment dropped); the
      // dismissal is shared with the socket's console-exit path
      await dismissConsoleSession(storage, node)
      await saveState(storage, state)
      emitEvent("operator", "note", "system", `console ${winid} closed — node ${node} left the session (wm event)`)
    }
    return
  }

  // a MAIN opencode window died: update the focus registry; when the LAST
  // main process on the tag exits, the workspace dismisses ITSELF
  const { loadState, saveState } = await import("../infra/state")
  const state = await loadState(storage)
  if (state.fleet.mains?.[winid]) {
    delete state.fleet.mains[winid]
    for (const id of Object.keys(state.fleet.mains)) {
      if (!clientAlive(id)) delete state.fleet.mains[id]
    }
    await saveState(storage, state)
    const remaining = Object.keys(state.fleet.mains).filter((id) => clientAlive(id))
    if (remaining.length === 0 && state.project) {
      const { closeWorkspace } = await import("../workspace/tag")
      const report = await closeWorkspace(state, storage)
      await saveState(storage, state)
      const ok = report.filter((r) => r.ok).length
      emitEvent(
        "operator",
        "note",
        "system",
        `last main opencode process exited — workspace dismissed (${ok}/${report.length} handle(s) released)`,
      )
    } else {
      emitEvent("operator", "note", "system", `main window ${winid} closed — ${remaining.length} main process(es) remain`)
    }
  }
}

/** The layout disturbance signal (suppressed while the plugin is busy). */
function onLayoutChanged(_tag: string): void {
  if (Date.now() < layout.busyUntil) return
  layout.dirty = true
  layout.since = new Date().toISOString()
}

async function dispatchReport(report: EngageReport): Promise<void> {
  const storage = registryStorage()
  switch (report.kind) {
    case "console-exit": {
      // the MINI PROCESS exited while its terminal client may remain —
      // process-exit status, reported over the socket
      await dismissConsoleSession(storage, String(report.node))
      const { loadState, saveState } = await import("../infra/state")
      const state = await loadState(storage)
      await saveState(storage, state)
      emitEvent("operator", "note", "system", `mini process for ${report.node} exited (status ${report.status}) — node left the session`)
      return
    }
    case "layout-busy":
      layout.busyUntil = Date.now() + 2500
      return
    case "layout-clean":
      layout.dirty = false
      layout.since = new Date().toISOString()
      layout.busyUntil = 0
      return
    case "refresh":
    case "config-changed":
      // the plugin changed the STORE — re-read and broadcast
      return
  }
}

/** The node-status poller: the DAEMON serves the readouts (it inherits the
 * serving environment; the panel's spawned terminal does not) — the panel
 * becomes purely event-driven over the socket. */
async function pollStatuses(): Promise<Record<string, { reachable: boolean; latencyMs: number | null; modelCount: number; loadedCount: number }>> {
  const stored = readStoredConfig()
  const statuses: Record<string, { reachable: boolean; latencyMs: number | null; modelCount: number; loadedCount: number }> = {}
  for (const machine of stored?.machines ?? []) {
    const node = `${machine.address}:${machine.port}`
    const started = Date.now()
    try {
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      void execFileSync
      const probe = await probeNode(machine.address, machine.port, resolveToken(machine.token))
      let loadedCount = 0
      if (probe.reachable) {
        const loaded = (await (async () => {
          try {
            const res = await fetch(`http://${machine.address}:${machine.port}/api/inference/loaded-models`, {
              headers: resolveToken(machine.token) ? { Authorization: `Bearer ${resolveToken(machine.token)}` } : {},
              signal: AbortSignal.timeout(4000),
            })
            if (!res.ok) return []
            const body = await res.json() as { models?: unknown[] } | unknown[]
            return Array.isArray(body) ? body : (body.models ?? [])
          } catch { return [] }
        })())
        loadedCount = loaded.length
      }
      statuses[node] = {
        reachable: probe.reachable,
        latencyMs: probe.reachable ? Date.now() - started : null,
        modelCount: probe.models.length,
        loadedCount,
      }
    } catch {
      statuses[node] = { reachable: false, latencyMs: null, modelCount: 0, loadedCount: 0 }
    }
  }
  return statuses
}

async function listen(): Promise<void> {
  const { loadState, saveState } = await import("../infra/state")
  const storage = registryStorage()
  const child = nodeSpawn("herbstclient", ["-i"], { stdio: ["ignore", "pipe", "ignore"] })
  if (!child.stdout) return

  const snapshot = async () => {
    const { consoles, mains } = await currentSnapshot()
    return { consoles, mains, layout: { dirty: layout.dirty, since: layout.since } }
  }
  const broadcastSnapshot = async (): Promise<void> => {
    if (!server) return
    const snap = await snapshot()
    server.broadcast({ kind: "snapshot", ...snap })
  }
  const server = startEngageSocket({
    snapshot: () => snapshot(),
    onReport: async (report) => {
      await dispatchReport(report)
      await broadcastSnapshot()
    },
  })

  let buffer = ""
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8")
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf("\n")
      // hooks arrive TAB-separated: `destroy\t0x900003`
      const parts = line.split("\t")
      if (parts[0] === "destroy" && parts[1]?.startsWith("0x")) {
        void onWindowDestroyed(parts[1])
          .then(() => broadcastSnapshot())
          .catch((e) => {
            logger.error("daemon", `destroy dispatch failed for ${parts[1]}`, { error: String(e) })
          })
      }
      if (parts[0] === "layout_changed" && parts[1]) {
        onLayoutChanged(parts[1])
        void broadcastSnapshot()
      }
      if (parts[0] === "focus_changed" && parts[1]?.startsWith("0x")) {
        server?.broadcast({ kind: "focus", winid: parts[1] })
      }
    }
  })
  // the status cadence lives in the daemon; the panel only listens
  const statusTimer = setInterval(() => {
    if (!server) return
    void pollStatuses().then((statuses) => {
      server.broadcast({ kind: "status", statuses })
    }).catch((e) => {
      logger.warn("daemon", "status poll failed", { error: String(e) })
    })
  }, 2000)
  // the daemon lives until the hook stream closes (hlwm gone) or the
  // registry's cleanup handler terminates it
  await new Promise<void>((resolve) => {
    child.on("exit", () => resolve())
  })
  clearInterval(statusTimer)
  server?.stop()
  try {
    rmSync(listenerFile(), { force: true })
  } catch {
    /* best-effort */
  }
}

if (import.meta.main) {
  await listen()
}
