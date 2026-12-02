/** The engage control panel: an interactive WM-level element — LARGE BUTTONS
 * for the fleet's inference nodes (one per node); interacting with a node
 * focuses its engage-console window. The panel never spawns windows (the
 * plugin owns the console lifecycle).
 *
 * JSX discipline: EVERY <text> has a SINGLE-expression child — mixing
 * expressions with literal children breaks the Solid universal template
 * ("orphan text" crash kills the reactive tree and with it all input).
 *
 * Focusing a console spawns a dunstify notification whose DEFAULT action —
 * plain click, no context menu — returns focus to the MOST RECENTLY USED
 * main agent window. Feedback is transient dunstify only; no keybind bar. */
import { createSignal, For, onCleanup, onMount, onError, Show } from "solid-js"
import { useRenderer } from "@opentui/solid"
import { logger } from "../../../../src/infra/log"
import { nodeKey, readMachines, connectEngageSocket, liveState, subscribeLive, type FleetMachine, type FleetRecord, type MainsRecord } from "./nodes"
import { clientAlive, emitHook, focusClient, findMainAgentCandidates } from "./hlwm"
import { ConfigModal } from "./config-modal"

type Entry = {
  machine: FleetMachine
  key: string
}

const COLORS = {
  ok: "#73d216",
  down: "#ef2929",
  dim: "#555753",
  fg: "#eeeeec",
  accent: "#729fcf",
  role: "#ad7fa8",
  warn: "#fce94f",
}

function roleText(machine: FleetMachine): string {
  if (machine.assignedRole) return `${machine.assignedRole} · ${machine.assignedModel ?? "no model"}`
  if (machine.role === "planner") return "planner/reviewer (legacy)"
  if (machine.role === "implementer") return "implementer (legacy)"
  return "unassigned"
}

function statusText(entry: Entry): string {
  const s = liveState().statuses[entry.key]
  if (!s) return "…"
  if (!s.reachable) return "DOWN"
  return [s.latencyMs != null ? `${s.latencyMs}ms` : "", s.loadedCount > 0 ? `${s.loadedCount} loaded` : `${s.modelCount} models`]
    .filter(Boolean)
    .join(" · ")
}

/** The console record for a node (written by the plugin's console module). */
function consoleWinid(record: () => FleetRecord, key: string): string | null {
  const rec = record()[key]
  return rec && clientAlive(rec.winid) ? rec.winid : null
}

/** dunstify fire-and-forget (transient feedback; no keybind bar). */
function notify(summary: string, body: string, ms = 5000): void {
  const { spawn } = require("node:child_process") as typeof import("node:child_process")
  const child = spawn("dunstify", ["-t", String(ms), summary, body], { detached: true, stdio: "ignore" })
  child.unref()
}

/** The focus-back notification: ONE instance (dunstify replace-id — a
 * second console click replaces the first, never stacks). It AUTO-DISMISSES
 * when the destination is manually refocused: the daemon relays hlwm's
 * focus_changed hook over the socket; focus moving away from the notified
 * console closes it. */
let notifId: string | null = null
let notifiedConsole: string | null = null

function notifyFocusBack(node: string, winid: string, onFocusBack: () => void): void {
  const { spawn } = require("node:child_process") as typeof import("node:child_process")
  const args = [
    ...(notifId ? ["-r", notifId] : []),
    "-p", "-t", "0",
    "-A", "default,Back to the main agent",
    "engage control panel",
    `${node} console focused — click to return to the main agent`,
  ]
  const child = spawn("dunstify", args, { stdio: ["ignore", "pipe", "ignore"] })
  child.stdout?.on("data", (chunk: Buffer) => {
    notifId = chunk.toString("utf8").trim() || null
  })
  child.unref()
  notifiedConsole = winid
  void onFocusBack
}

/** The daemon's focus relay: focus moving to a DIFFERENT window (manual
 * refocus anywhere) dismisses the outstanding notification. */
function onFocusRelay(winid: string): void {
  if (!notifId || !notifiedConsole) return
  if (winid === notifiedConsole) return
  const { spawn } = require("node:child_process") as typeof import("node:child_process")
  const child = spawn("dunstctl", ["close", notifId], { detached: true, stdio: "ignore" })
  child.unref()
  notifId = null
  notifiedConsole = null
}

/** The plugin CLI (for panel-invoked verbs like heal / session-close). */
function cliCandidates(): string[] {
  const env = process.env.OPENCODE_ENGAGE_REPO
  return [
    ...(env ? [`${env}/src/cli.ts`] : []),
    `${process.env.HOME}/dots/opencode/.local/share/opencode-engage/src/cli.ts`,
    `${process.env.HOME}/development/system/opencode-engage/src/cli.ts`,
  ]
}

/** Spawns a plugin CLI verb detached (fire-and-forget; the CLI logs to the
 * event stream). */
function runCliVerb(verb: string, ...args: string[]): void {
  const { spawn } = require("node:child_process") as typeof import("node:child_process")
  const { existsSync } = require("node:fs") as typeof import("node:fs")
  const cli = cliCandidates().find((p) => existsSync(p))
  if (!cli) {
    notify("engage control panel", "plugin CLI not found")
    return
  }
  // stderr/stdout collect into the engage log — a dead verb is observable
  const { openSync } = require("node:fs") as typeof import("node:fs")
  const { logger } = require("../../../../src/infra/log") as typeof import("../../../../src/infra/log")
  const logFd = logger.logStderrFd()
  const child = spawn("bun", ["run", cli, verb, ...args], { detached: true, stdio: ["ignore", logFd, logFd] })
  child.unref()
}

/** The heal button: a NOOP when the workspace is undisturbed since the last
 * setup/tidy — the dirty flag arrives over the engage socket (the daemon
 * keeps it; the plugin reports busy/clean around its own loads). */
function healIfDisturbed(dirty: boolean, since: string): void {
  if (!dirty) {
    notify("engage control panel", `workspace undisturbed since ${since.slice(11, 19)} — nothing to heal`)
    return
  }
  runCliVerb("heal")
}

/** Focus-back target: the MOST RECENTLY USED main agent window — the mains
 * registry arrives over the engage socket; falls back to any OC window. */
function mainAgentMru(mains: MainsRecord): string | null {
  const ranked = Object.entries(mains)
    .filter(([winid]) => clientAlive(winid))
    .sort((a, b) => (b[1].lastFocusedAt ?? "").localeCompare(a[1].lastFocusedAt ?? ""))
  if (ranked[0]) return ranked[0][0]
  return findMainAgentCandidates()[0] ?? null
}

export const Panel = () => {
  const renderer = useRenderer()
  // interaction + lifecycle signals COLLECT to the engage log (debug level)
  const trace = (msg: string) => logger.debug("panel", msg)
  trace("panel constructed")
  // Solid error boundary: render-effect throws surface HERE first
  onError((err) => {
    logger.error("panel", `RENDER ERROR: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  })

  const [entries, setEntries] = createSignal<Entry[]>([])
  const [record, setRecord] = createSignal<FleetRecord>(liveState().consoles)
  const [mains, setMains] = createSignal<MainsRecord>(liveState().mains)
  const [layout, setLayout] = createSignal(liveState().layout)
  const [selection, setSelection] = createSignal(0)
  const [configOpen, setConfigOpen] = createSignal(false)

  // the socket is the data channel: snapshot on connect, updates on change;
  // config-changed/refresh re-read the MACHINE STORE; focus relays dismiss
  // the outstanding notification
  let lastFocusRelay: string | null = null
  subscribeLive((kind) => {
    const focused = liveState().focusedWinid
    if (focused && focused !== lastFocusRelay) {
      lastFocusRelay = focused
      onFocusRelay(focused)
    }
    setRecord({ ...liveState().consoles })
    setMains({ ...liveState().mains })
    setLayout({ ...liveState().layout })
    if (kind === "config-changed" || kind === "refresh" || kind === "snapshot") {
      refreshRegistry()
    }
  })

  const refreshRegistry = () => {
    const machines = readMachines()
    const current = new Map(entries().map((e) => [e.key, e]))
    const next: Entry[] = machines.map((machine) => {
      const key = nodeKey(machine)
      const existing = current.get(key)
      if (existing) return { ...existing, machine }
      return { machine, key }
    })
    setEntries(next)
    if (selection() >= next.length) setSelection(Math.max(0, next.length - 1))
  }

  onMount(() => {
    trace("panel MOUNTED (onMount fired)")
    void connectEngageSocket()
    refreshRegistry()
    void connectEngageSocket()
  })

  /** The interaction verb: focus the node's engage-console. The plugin owns
   * spawning — a node without a console is a readout, not an action. */
  const focusConsole = (index: number) => {
    const entry = entries()[index]
    if (!entry) return
    setSelection(index)
    const winid = consoleWinid(record, entry.key)
    if (!winid) {
      notify("engage control panel", `${entry.key}: no console — the plugin spawns consoles on workspace prep`)
      return
    }
    emitHook("engage_panel_focus", entry.key, winid)
    if (!focusClient(winid)) {
      notify("engage control panel", `focus failed for ${winid}`)
      return
    }
    // the default action (plain click) hands focus back to the most
    // recently used main agent window
    notifyFocusBack(entry.key, winid, () => {
      const main = mainAgentMru(mains())
      if (main) focusClient(main)
    })
  }

  // NO KEYBOARD SHORTCUTS: every interaction is a focusable/clickable
  // element — focus, heal, configure, refresh and close are all buttons

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor="#0d0d0d">
      <Show when={configOpen()}>
        <ConfigModal machines={() => entries().map((e) => e.machine)} onDone={() => { setConfigOpen(false); refreshRegistry(); void connectEngageSocket() }} />
      </Show>
      <box height={3} flexDirection="row" backgroundColor="#1a1a1a" paddingLeft={1} paddingRight={1}>
        <box flexDirection="column" flexGrow={1}>
          <text fg={COLORS.accent}>engage control panel</text>
          <text fg={COLORS.dim}>{`${entries().length} node(s) — interact to focus its console`}</text>
        </box>
        <box
          onMouseDown={() => { refreshRegistry(); void connectEngageSocket() }}
          border
          borderColor={COLORS.dim}
          paddingLeft={1}
          paddingRight={1}
          alignSelf="center"
          marginRight={1}
        >
          <text fg={COLORS.dim}>refresh</text>
        </box>
        <box
          onMouseDown={() => healIfDisturbed(layout().dirty, layout().since)}
          border
          borderColor={COLORS.accent}
          paddingLeft={1}
          paddingRight={1}
          alignSelf="center"
        >
          <text fg={COLORS.accent}>heal layout</text>
        </box>
      </box>
      <box flexGrow={1} flexDirection="column" paddingTop={1} paddingBottom={1} paddingLeft={1} paddingRight={1}>
        <Show
          when={entries().length > 0}
          fallback={<text fg={COLORS.dim}>no machines configured — run the engage configure flow</text>}
        >
          <For each={entries()}>
            {(entry, index) => {
              const selected = () => selection() === index()
              const up = () => liveState().statuses[entry.key]?.reachable
              const consoleId = () => consoleWinid(record, entry.key)
              return (
                <box
                  flexDirection="column"
                  marginBottom={1}
                  paddingLeft={1}
                  paddingRight={1}
                  border
                  borderColor={selected() ? COLORS.accent : COLORS.dim}
                  onMouseDown={() => {
                    trace(`node button mousedown: ${entry.key}`)
                    focusConsole(index())
                  }}
                >
                  <box flexDirection="row" height={1}>
                    <text fg={up() ? COLORS.ok : COLORS.down}>{up() ? "●" : "○"}</text>
                    <text fg={COLORS.fg} attributes={selected() ? 1 : 0}>{`${entry.machine.address}:${entry.machine.port}`}</text>
                    <text fg={COLORS.role}>{` — ${roleText(entry.machine)}`}</text>
                  </box>
                  <box flexDirection="row" height={1}>
                    <text fg={up() ? COLORS.fg : COLORS.down}>{statusText(entry)}</text>
                    <text fg={consoleId() ? COLORS.fg : COLORS.warn}>{consoleId() ? " · console live" : " · no console"}</text>
                  </box>
                </box>
              )
            }}
          </For>
        </Show>
      </box>
      <box height={3} flexDirection="row" paddingLeft={1} paddingRight={1}>
        <box
          onMouseDown={() => setConfigOpen(true)}
          border
          borderColor={COLORS.role}
          paddingLeft={1}
          paddingRight={1}
          alignSelf="center"
        >
          <text fg={COLORS.role}>configure</text>
        </box>
        <box flexGrow={1} />
        <box
          onMouseDown={() => runCliVerb("session-close")}
          border
          borderColor={COLORS.down}
          paddingLeft={1}
          paddingRight={1}
          alignSelf="center"
        >
          <text fg={COLORS.down}>close session</text>
        </box>
      </box>
    </box>
  )
}
