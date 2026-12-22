/** The fleet consoles: the plugin spawns one `opencode mini` instance per
 * configured inference node AFTER the workspace is prepared, tiles it into
 * a frame adjacent to the controlling opencode TUI, and tracks the hlwm
 * client + placement. The same registry (fleet.json) feeds the
 * fleet-manager panel. */
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { execFileSync, spawn as nodeSpawn } from "node:child_process"
import { readStoredConfig, resolveToken } from "../node/machines"
import { socketPath, reportToDaemon } from "../ipc/socket"
import type { EngageConfig } from "../config"
import { emitEvent } from "../infra/events"
import { log, type EngageState, type JsonStorage } from "../infra/state"
import { hc, clientAlive, clientPid, clientTitle, resolvePlacement, terminate, terminateClient, findClientsByTitle, pidAlive } from "../registry/placement"
import { logger } from "../infra/log"
import { readMonitorRegistration } from "../panel/window"
import { makeDescriptor, runCleanup, registerCleanupHandler, type CleanupResult, type ResourceDescriptor } from "../registry/resources"
import { addResource, listResources, patchResource } from "../registry/store"
import type { AgentWindow, FleetState } from "../fleet"
import { apply as applyLayout, fleetSpecFor, type TagRoles } from "../layout/bst"

const STATE_DIR = () =>
  process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`

export interface ConsoleSpawn {
  node: string
  spawned: boolean
  window?: AgentWindow
  detail: string
}


/** The console's exit-status transport: the spawn wrapper pipes the MINI
 * PROCESS's exit status to the plugin's named socket when it dies — the
 * terminal client itself may remain. The socket report is the event; no
 * files, no polling. */
function consoleExitReport(node: string): string {
  const socket = socketPath()
  return [
    `st=$?`,
    `printf '{"kind":"console-exit","node":"${node}","status":'"$st"'}\\n' | nc -U ${JSON.stringify(socket)} 2>/dev/null`,
    `true`,
  ].join("; ")
}

/** The tag cleanse: BEFORE a join (and after spawn passes) the project tag
 * is checked for existing sessions and leftovers:
 *   - OC-titled windows are adopted as mains (dead ones dropped)
 *   - duplicate control panels: the NEWEST registered one is kept, the
 *     others are terminated (owned windows, pid read fresh from hlwm)
 *   - duplicate consoles per node: newest kept, older terminated
 *   - engage-titled windows with a DEAD pid are leftovers → logged
 *   - anything else on the tag belongs to the operator → untouched
 * This keeps hlwm's tree sane: no aliased winids, no zombie panels. */
export async function cleanseTag(
  tag: string,
  state: EngageState,
  storage: JsonStorage,
): Promise<string> {
  const dump = hc(["dump", tag]) ?? ""
  const winids = [...new Set(dump.match(/0x[0-9a-f]+/g) ?? [])]
  const actions: string[] = []

  // the CURRENT registered panel (monitor.json) wins any duplication
  const registeredPanel = readMonitorRegistration()?.winid ?? null
  const panelCandidates: { winid: string; pid: number }[] = []
  const consoleCandidates = new Map<string, { winid: string; pid: number }[]>()

  for (const winid of winids) {
    const pid = clientPid(winid)
    const title = clientTitle(winid) ?? ""
    if (title.startsWith("OC |")) {
      if (!state.fleet.mains[winid]) {
        // R11: adopt with the REAL session id — the window title is
        // "OC | <session title>"; the opencode server resolves it
        const sessionTitle = title.replace(/^OC \| /, "")
        const sessionID = resolveSessionID(sessionTitle)
        state.fleet.mains[winid] = { sessionID, lastFocusedAt: new Date().toISOString() }
        actions.push(`adopted main ${winid}${sessionID ? "" : " (session unresolved)"}`)
      }
      continue
    }
    if (title.startsWith("engage-control-panel") || title.startsWith("opencode-engage-")) {
      if (pidAlive(pid)) panelCandidates.push({ winid, pid })
      else actions.push(`panel leftover ${winid}: pid ${pid} dead`)
      continue
    }
    if (title.startsWith("engage-console ")) {
      const node = title.replace("engage-console ", "")
      if (pidAlive(pid)) {
        const list = consoleCandidates.get(node) ?? []
        list.push({ winid, pid })
        consoleCandidates.set(node, list)
      } else {
        actions.push(`console leftover ${winid}: pid ${pid} dead`)
      }
      continue
    }
    // anything else: the operator's window — untouched
  }

  // R11: resolves an opencode session id from its title (the store records
  // what the WM shows; the server holds the mapping). hlwm TRUNCATES long
  // titles with an ellipsis — match by the untruncated prefix.
  function resolveSessionID(sessionTitle: string): string | undefined {
    try {
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      const raw = execFileSync("opencode", ["api", "get", "/api/session"], {
        encoding: "utf8",
        timeout: 10_000,
      })
      const sessions = (JSON.parse(raw) as { data?: { id: string; title?: string }[] }).data ?? []
      const prefix = sessionTitle.replace(/…$/, "").trim()
      return sessions.find((s) => (s.title ?? "").startsWith(prefix))?.id
    } catch {
      return undefined
    }
  }

  // duplicate panels: the registered one first, else the newest of the rest
  const keepPanels = new Set<string>()
  if (registeredPanel && panelCandidates.some((p) => p.winid === registeredPanel)) {
    keepPanels.add(registeredPanel)
  }
  const unregistered = panelCandidates.filter((p) => !keepPanels.has(p.winid))
  if (unregistered.length > 0 && keepPanels.size === 0) {
    keepPanels.add(unregistered[unregistered.length - 1].winid)
  }
  for (const candidate of panelCandidates) {
    if (keepPanels.has(candidate.winid)) continue
    terminate(candidate.pid)
    actions.push(`terminated duplicate panel ${candidate.winid}`)
    const handles = await listResources(storage)
    for (const handle of handles) {
      if (handle.winid === candidate.winid && handle.state === "live") {
        await patchResource(storage, handle.id, {
          state: "closed",
          lastCleanup: { ts: new Date().toISOString(), detail: "duplicate panel (cleansed)", ok: true },
        })
      }
    }
  }

  // duplicate consoles: newest per node (largest pid ≈ youngest)
  for (const [node, candidates] of consoleCandidates) {
    const keep = candidates.reduce((a, b) => (b.pid > a.pid ? b : a))
    for (const candidate of candidates) {
      if (candidate.winid === keep.winid) continue
      terminate(candidate.pid)
      actions.push(`terminated duplicate console ${candidate.winid} (${node})`)
    }
    const existing = state.fleet.consoles[node]
    state.fleet.consoles[node] = {
      ...(existing ?? {
        kind: "mini",
        model: null,
        node,
        spawnedAt: new Date().toISOString(),
      }),
      winid: keep.winid,
      pid: keep.pid,
      title: `engage-console ${node}`,
      placement: resolvePlacement(keep.winid, null),
    }
  }

  // drop dead mains records AND zero-pid placeholders (hlwm's load creates
  // empty stub windows for unknown ids — they are not agent sessions) — and
  // re-resolve adopted/unresolved session ids (R11)
  for (const winid of Object.keys(state.fleet.mains)) {
    const pid = clientPid(winid)
    if (!clientAlive(winid) || pid === 0) {
      delete state.fleet.mains[winid]
      actions.push(`dropped dead/placeholder main ${winid} (pid ${pid})`)
      continue
    }
    const entry = state.fleet.mains[winid]
    if (!entry.sessionID || entry.sessionID === "adopted") {
      const sessionTitle = (clientTitle(winid) ?? "").replace(/^OC \| /, "")
      const resolved = resolveSessionID(sessionTitle)
      if (resolved) {
        entry.sessionID = resolved
        actions.push(`resolved session for main ${winid}`)
      }
    }
  }

  const { loadState, saveState } = await import("../infra/state")
  const fresh = await loadState(storage)
  fresh.fleet.consoles = state.fleet.consoles
  fresh.fleet.mains = state.fleet.mains
  await saveState(storage, fresh)
  state.fleet = fresh.fleet

  if (actions.length) {
    logger.info("cleanse", `tag "${tag}" cleansed`, { actions })
    emitEvent("operator", "note", "system", `tag cleansed: ${actions.length} action(s) — ${actions.slice(0, 3).join("; ")}`)
  }
  return actions.join("; ") || "clean"
}

/** Dismisses one node: its window handle closes through the registry, the
 * node leaves the session. Triggered by the WM destroy hook OR the
 * console-exit socket report (mini process death, terminal remaining). */
export async function dismissConsoleSession(storage: JsonStorage, node: string): Promise<void> {
  const { loadState, saveState } = await import("../infra/state")
  const state = await loadState(storage)
  const win = state.fleet.consoles[node]
  const handles = await listResources(storage)
  const descriptor = win
    ? handles.find((h) => h.kind === "window" && h.winid === win.winid && h.state === "live")
    : undefined
  if (descriptor) {
    await runCleanup([descriptor])
    await patchResource(storage, descriptor.id, {
      state: descriptor.state,
      lastCleanup: descriptor.lastCleanup,
    })
  }
  delete state.fleet.consoles[node]
  delete state.fleet.assignments[node]
  await saveState(storage, state)
  emitEvent("operator", "note", "system", `console for ${node} dismissed — node left the session`)
}

// ── the console resource's cleanup handler ──────────────────────────────────
registerCleanupHandler("fleet-consoles", (descriptor: ResourceDescriptor): CleanupResult => {
  const winid = descriptor.winid ?? ""
  let closed = false
  if (winid && clientAlive(winid)) {
    closed = terminateClient(winid)
    if (!closed) return { ok: false, detail: `close failed for ${winid}` }
  }
  terminate(descriptor.pid)
  const verified = !winid || !clientAlive(winid)
  return {
    ok: verified,
    detail: verified
      ? closed
        ? `console ${winid} closed`
        : `console ${winid} already gone`
      : `window ${winid} still alive after close`,
  }
})

/** Spawns one console bound to `model` (provider/model when assigned),
 * captures the client, tiles it into a frame adjacent to the opencode
 * client, and records it. */
/** The console mode: --mini is the MONITOR ONLY console (the read-only
 *  `opencode mini` TUI bound to the node); interact is a FULL opencode
 *  session the engage agent manages and submits additional context to
 *  (its sessionID is captured right after spawn). */
export type ConsoleMode = "mini" | "interact"

export function spawnConsole(
  node: string,
  address: string,
  port: number,
  model: string | null,
  mainWinid: string | null,
  opts: { mode?: ConsoleMode; workdir?: string; initialPrompt?: string } = {},
): AgentWindow | null {
  const mode = opts.mode ?? "mini"
  const interact = mode === "interact"
  if (!process.env.DISPLAY) return null
  // focus discipline: the spawn must NOT steal the editor's focus — a
  // once-rule keeps the new window unfocused; the layout re-assert (by the
  // caller) then files it into the fleet-manager's frame as a background tab
  hc(["rule", "once", "focus=off"])
  // the wrapper records the MINI PROCESS's exit status over the named
  // socket: the terminal client itself may remain after the mini dies —
  // the socket report is the event (no files, no polling)
  const prefix = opts.workdir ? `cd ${JSON.stringify(opts.workdir)} 2>/dev/null; ` : ""
  // the interact spawn BOOTSTRAPS its session with the workload: a bare
  // `opencode` TUI has NO SESSION until a first message exists, so the
  // IPC (fleet_prompt) has nothing to address until the operator types —
  // `--prompt` opens the session at spawn (the capture window then
  // finds it), the workload riding IN on the first message
  const inner = interact
    ? `${prefix}opencode${opts.initialPrompt ? ` -p ${JSON.stringify(opts.initialPrompt)}` : ""}; ${consoleExitReport(node)}`
    : model
        ? `opencode mini -m ${JSON.stringify(model)}; ${consoleExitReport(node)}`
        : `opencode mini; ${consoleExitReport(node)}`
  const constTitle = interact ? "engage-interact" : "engage-console"
  const args = [
    "spawn",
    "alacritty",
    "--title",
    `${constTitle} ${node}`,
    "-e",
    "sh",
    "-c",
    inner,
  ]
  const child = nodeSpawn("herbstclient", args, { detached: true, stdio: "ignore" })
  void child
  try {
    execFileSync("sleep", ["1.3"], { timeout: 4000 })
  } catch {
    /* settle wait */
  }
  // capture by TITLE (the spawn sets it): with focus=off the new window is
  // not the focused one, so clients.focus is useless here
  const candidates = findClientsByTitle(`${constTitle} ${node}`)
  const winid = candidates[candidates.length - 1] ?? null
  if (!winid) return null
  const window: AgentWindow = {
    winid,
    pid: Number(child.pid) || clientPid(winid),
    title: clientTitle(winid) ?? `${constTitle} ${node}`,
    kind: mode,
    model: model ?? undefined,
    node,
    spawnedAt: new Date().toISOString(),
    placement: resolvePlacement(winid, mainWinid),
  }
  return window
}

/** The binding model for a node: the operator's assignment wins, then the
 * machine's preferred model. */
export function bindingModelFor(node: string, state: EngageState): string | null {
  const assigned = state.fleet.assignments[node]
  if (assigned?.model) return assigned.model
  const stored = readStoredConfig()
  const machine = stored?.machines.find((m) => `${m.address}:${m.port}` === node)
  return machine?.preferredModel || null
}

/** The opencode session ids of the CURRENT project, newest first — the
 *  interact-spawn capture reads it: a sid that appears right after the
 *  spawn IS the new session. Captures the cli's project scope — an
 *  interact console started in a DIFFERENT workdir resolves no sid (the
 *  capture stays best-effort; the record notes it). */
export async function topSessionIDs(): Promise<string[]> {
  try {
    const proc = Bun.spawnSync(["opencode", "api", "session.list"])
    const body = JSON.parse(proc.stdout.toString()) as { data?: { id?: string }[] }
    return (body.data ?? []).map((s) => s.id ?? "").filter(Boolean)
  } catch {
    return []
  }
}

/**
 * Re-asserts the whole fleet layout ATOMICALLY on the workspace tag — the
 * fleet's frame contract:
 *
 *   left frame (1/3):  the controlling opencode editor, alone
 *   right frame (2/3): the engage control panel FIRST, then every mini
 *                      console as a background TAB, then any ADDITIONAL
 *                      clients collected from the workspace (inspect/
 *                      verify/troubleshoot windows the operator or agents
 *                      opened), `max` layout — only the panel is visible in
 *                      that frame; everything else is a background tab
 *
 * `load` replaces the tiling tree in one shot: no incremental splits, no
 * window displacement, no focus races. The panel frame's selection is set
 * to the panel (index 0 — the visible tab), and global focus returns to the
 * editor. Nothing is ever closed by this — extras are COLLECTED, not killed.
 */
export function assertFleetLayout(
  tag: string,
  mains: string[],
  panel: string | null,
  consoleWinids: string[],
  extraWinids: string[] = [],
): boolean {
  if (!panel || !clientAlive(panel)) return false
  // our own load must not read as a disturbance
  suppressLayoutEvents()
  // THE CONTRACT (src/layout/bst.ts): the panel row on TOP (full width),
  // beneath it the main agent (left 1/3) tabbed against every console and
  // collected window (right 2/3). Composed + applied by the helper — no
  // hand-built load strings at call sites.
  const spec = fleetSpecFor({
    tag,
    mains,
    panel,
    interact: [],
    consoles: [...consoleWinids, ...extraWinids],
    extra: [],
  })
  const ok = applyLayout(tag, spec)
  // completion contract: global focus lands on the MOST RECENT main window
  if (ok && mains[0] && clientAlive(mains[0])) hc(["jumpto", mains[0]])
  markLayoutClean()
  return ok
}

/** All clients on the tag that are NOT part of the fleet contract (the
 * editor, the panel, the consoles) — the additional windows to collect. */
function extraClientsOnTag(tag: string, keep: Set<string>): string[] {
  const dump = hc(["dump", tag]) ?? ""
  const all = dump.match(/0x[0-9a-f]+/g) ?? []
  return [...new Set(all)].filter((w) => !keep.has(w) && clientAlive(w))
}

/**
 * HEAL: restores the default workspace layout and sweeps every additional
 * window on the project tag into the control panel's frame as background
 * tabs. The workspace stays permissive while it is being used — this is the
 * "put it back" verb, never destructive.
 */
export async function healLayout(state: EngageState, storage: JsonStorage): Promise<string> {
  const mainWinid = state.fleet.main?.winid ?? state.sessionAgentWinid ?? null
  const tag = state.project?.tag ?? mainTag()
  if (!tag) return "no workspace open"
  const panel = readMonitorRegistration()?.winid ?? null
  const consoles = Object.values(state.fleet.consoles).map((w) => w.winid)
  const mains = Object.keys(state.fleet.mains).filter((w) => clientAlive(w))
  const keep = new Set<string>([...mains, mainWinid ?? "", panel ?? "", ...consoles].filter(Boolean))
  const extras = extraClientsOnTag(tag, keep)
  const mainList = mains.length > 0 ? mains : mainWinid ? [mainWinid] : []
  const ok = assertFleetLayout(tag, mainList, panel, consoles, extras)
  if (!ok) return `heal failed: could not assert the fleet layout on "${tag}"`
  for (const win of Object.values(state.fleet.consoles)) {
    win.placement = resolvePlacement(win.winid, mainWinid)
  }
  void reportToDaemon({ kind: "refresh" })
  emitEvent("operator", "note", "system", `workspace healed: ${extras.length} additional window(s) collected into the panel frame`)
  log(state, `heal: layout restored, ${extras.length} extra window(s) collected`)
  return [
    `layout restored on "${tag}"`,
    extras.length ? `collected into the panel frame: ${extras.join(", ")}` : "no additional windows to collect",
    "focus: the main opencode window",
  ].join("\n")
}

/** The panel's winid: the registration record written at panel spawn. */
export function panelWinid(): string | null {
  const record = readMonitorRegistration()
  return record?.winid && clientAlive(record.winid) ? record.winid : null
}

/** Ensures every configured node has a live console window; spawns the
 * missing ones as tabs inside the fleet-manager's frame, re-asserting the
 * fleet layout after each so nothing displaces the editor. `onlyNode` scopes
 * the pass to one node (mid-project join). Every spawned window is
 * registered in the durable resource registry. */
export async function ensureFleetConsoles(
  config: EngageConfig | null,
  state: EngageState,
  storage: JsonStorage,
  onlyNode?: string,
): Promise<ConsoleSpawn[]> {
  if (!config) return []
  // EVERY launch cleans up first: the spawn pass opens with the tag cleanse
  // (duplicates terminated, dead records dropped, mains adopted) — a new
  // node joining must never inherit a chaotic tree
  if (state.project?.tag) {
    await cleanseTag(state.project.tag, state, storage)
  }
  const stored = readStoredConfig(config.engageDbPath)
  const machines = (stored?.machines ?? []).filter(
    (m) => !onlyNode || `${m.address}:${m.port}` === onlyNode,
  )
  if (machines.length === 0) return onlyNode ? [] : []
  const mainWinid = state.fleet.main?.winid ?? state.sessionAgentWinid ?? null
  const tag = state.project?.tag ?? mainTag()
  const panel = panelWinid()
  const results: ConsoleSpawn[] = []
  const consoleWinids = (): string[] =>
    Object.values(state.fleet.consoles).map((w) => w.winid)
  for (const machine of machines) {
    const node = `${machine.address}:${machine.port}`
    const existing = state.fleet.consoles[node]
    if (existing && clientAlive(existing.winid)) {
      // refresh placement each pass; the layout contract re-asserts below
      existing.placement = resolvePlacement(existing.winid, mainWinid)
      results.push({ node, spawned: false, window: existing, detail: "console already live" })
      continue
    }
    const window = spawnConsole(
      node,
      machine.address,
      machine.port,
      bindingModelFor(node, state),
      mainWinid,
    )
    if (!window) {
      results.push({ node, spawned: false, detail: "spawn failed (no DISPLAY or no window detected)" })
      continue
    }
    state.fleet.consoles[node] = window
    // the console DEPENDS ON the control panel: dismissing the panel
    // cascades the consoles (dependency pattern, not manual bookkeeping)
    const { findLiveByComponent } = await import("../registry/store")
    const owner =
      (await findLiveByComponent(storage, "fleet-monitor")) ??
      (await findLiveByComponent(storage, "project-tag"))
    await addResource(
      storage,
      makeDescriptor({
        kind: "window",
        component: "fleet-consoles",
        winid: window.winid,
        pid: window.pid,
        dependsOn: owner ? [owner.id] : undefined,
        description: `opencode mini console for ${node}${window.model ? ` (${window.model})` : " (unbound)"}`,
      }),
    )
    // the console joins the fleet-manager's frame immediately — before the
    // next spawn, so the mid-sequence screen never shows a displaced editor
    assertFleetLayout(tag, mainsList(state), panel, consoleWinids())
    window.placement = resolvePlacement(window.winid, mainWinid)
    log(state, `console spawned for ${node}: ${window.winid} (tab in the fleet-manager frame, ${window.placement.relativeToMain} of main)`)
    emitEvent("operator", "note", "system", `fleet console ${node}: ${window.winid} spawned as a fleet tab`)
    results.push({ node, spawned: true, window, detail: `spawned ${window.winid} as a tab in the fleet frame (${window.placement.relativeToMain} of main)` })
  }
  // final layout contract: panel visible in its frame, editor focused
  assertFleetLayout(tag, mainsList(state), panel, consoleWinids())
  for (const win of Object.values(state.fleet.consoles)) {
    win.placement = resolvePlacement(win.winid, mainWinid)
  }
  // console deaths are dispatched by the engage daemon (WM hooks + the
  // console-exit socket reports — no file watchers, no polling)
  try {
    const { ensureWmListener } = await import("../panel/watchdog")
    await ensureWmListener(storage)
  } catch {
    /* daemon arming is best-effort */
  }
  void reportToDaemon({ kind: "refresh" })
  return results
}

/** The workspace's live main agent windows, MOST RECENTLY USED first — the
 * left frame's tab list (a joined session sits over the original main). */
export function mainsList(state: EngageState): string[] {
  const ranked = Object.entries(state.fleet.mains)
    .filter(([winid]) => clientAlive(winid))
    .sort((a, b) => (b[1].lastFocusedAt ?? "").localeCompare(a[1].lastFocusedAt ?? ""))
    .map(([winid]) => winid)
  const fallback = state.fleet.main?.winid ?? state.sessionAgentWinid
  return ranked.length > 0 ? ranked : fallback ? [fallback] : []
}

function mainTag(): string {
  return hc(["attr", "tags.focus.name"]) ?? "engage"
}

// ── layout disturbance tracking (relegated to the WM event listener) ────────
// The listener watches hlwm's `layout_changed` hook for the project tag and
// flips the dirty flag; the plugin marks the layout CLEAN around its own
// atomic loads (suppressed so our writes don't self-disturb). The heal
// button consults the flag and no-ops when the workspace is undisturbed.

// The layout-disturbance flag lives IN THE DAEMON (the WM event listener
// watches hlwm's `layout_changed` hooks for the project tag); the plugin
// reports busy/clean around its own atomic loads over the named socket.
// The heal button reads the flag from the socket snapshot. No files.

/** Called BEFORE the plugin's own atomic loads: layout_changed hooks inside
 * the window are ours, not disturbances. */
export function suppressLayoutEvents(): void {
  void reportToDaemon({ kind: "layout-busy" })
}

/** Marks the layout clean (right after a successful contract assert). */
export function markLayoutClean(): void {
  void reportToDaemon({ kind: "layout-clean" })
}

/** Closes one node's console THROUGH its cleanup handler (the registry owns
 * teardown — nothing here closes directly). */
export async function closeConsole(state: EngageState, storage: JsonStorage, node: string): Promise<string> {
  const win = state.fleet.consoles[node]
  if (!win) return `no console registered for ${node}`
  const handles = await listResources(storage)
  const descriptor = handles.find(
    (r) => r.kind === "window" && r.winid === win.winid && r.state === "live",
  )
  const report = descriptor ? await runCleanup([descriptor]) : []
  if (descriptor) {
    await patchResource(storage, descriptor.id, {
      state: descriptor.state,
      lastCleanup: descriptor.lastCleanup,
    })
  } else {
    // an untracked console: drop the tracking entry only
    delete state.fleet.consoles[node]
    void reportToDaemon({ kind: "refresh" })
    return `${node}: untracked console dropped (window ${win.winid} left alive)`
  }
  delete state.fleet.consoles[node]
  void reportToDaemon({ kind: "refresh" })
  return report.map((r) => `${r.id}: ${r.detail}`).join("; ") || `${node} closed`
}

/** Prunes dead console registrations (the operator closed a window); the
 * durable descriptors flip to closed — a dead window needs no close. */
export async function pruneConsoles(state: EngageState, storage: JsonStorage): Promise<string[]> {
  const pruned: string[] = []
  for (const [node, win] of Object.entries(state.fleet.consoles)) {
    if (!clientAlive(win.winid)) {
      delete state.fleet.consoles[node]
      pruned.push(node)
      const handles = await listResources(storage)
      for (const r of handles) {
        if (r.kind === "window" && r.winid === win.winid && r.state === "live") {
          await patchResource(storage, r.id, {
            state: "closed",
            lastCleanup: { ts: new Date().toISOString(), detail: "window already gone", ok: true },
          })
        }
      }
    }
  }
  if (pruned.length) void reportToDaemon({ kind: "refresh" })
  return pruned
}

/** Convenience for the panel-compat shape (unused by the plugin itself). */
export function readFleetRegistry(): Record<string, { pid: number; winid: string; model: string | null; ts: string }> {
  try {
    return JSON.parse(readFileSync(join(STATE_DIR(), "fleet.json"), "utf8"))
  } catch {
    return {}
  }
}

export function tokenOf(machine: { token?: string }): string {
  return resolveToken(machine.token)
}

export type { FleetState }
