// src/layout/bst.ts — the BINARY-SPACE-TREE frame layout helper: the
// producers/subscribers + observers seam for the WM.
//
// One event PRODUCER (the module's own `herbstclient -i` loop) emits
// typed events; everything else SUBSCRIBES. Layouts are composed
// declaratively (compose/apply) and healed verbosely (heal: the live
// windows of a tag are classified by role and the contract is
// recomposed — never hand-load strings at call sites).
import { clientAlive, clientTitle } from "../registry/placement"

// ── the composer (spec → hlwm load string) ───────────────────────────

export type LayoutSpec =
  | { kind: "clients"; max?: boolean; clients: string[] }
  | { kind: "split"; split: "horizontal" | "vertical"; fraction: number; focus?: 0 | 1; children: [LayoutSpec, LayoutSpec] }

export function compose(spec: LayoutSpec): string {
  if (spec.kind === "clients") {
    return `(clients ${spec.max ? "max:0" : "horizontal:0"} ${[...new Set(spec.clients)].join(" ")})`
  }
  const focus = spec.focus ?? 0
  return `(split ${spec.split}:${spec.fraction}:${focus} ${compose(spec.children[0])} ${compose(spec.children[1])})`
}

/** apply: one atomic load + the recorded selection paths. Returns false
 *  when the load failed (the caller heals from the failure). */
export function apply(tag: string, spec: LayoutSpec, selections: string[] = []): boolean {
  if (hc(["load", tag, compose(spec)]) === null) return false
  for (const path of selections) hc(["attr", `tags.focus.tiling.${path}.selection`, "0"])
  return true
}

// ── the role classifier (the verbosely-typed heal input) ────────────

const PANEL_TITLE = "engage-control-panel"
const INTERACT_PREFIX = "engage-interact "
const CONSOLE_PREFIX = "engage-console "

export interface TagRoles {
  tag: string
  mains: string[]
  panel: string | null
  consoles: string[]
  interact: string[]
  extra: string[]
}

/** classify the tag's live windows by role (title-based; the interact
 *  and console titles are fleet-owned, the OC main is the agent). */
export function rolesOf(tag: string, knownMains: Iterable<string> = []): TagRoles {
  const roles: TagRoles = { tag, mains: [], panel: null, consoles: [], interact: [], extra: [] }
  const dump = hc(["dump", tag]) ?? ""
  const all = [...new Set(dump.match(/0x[0-9a-f]+/g) ?? [])].filter((w) => clientAlive(w))
  const known = new Set(knownMains)
  for (const w of all) {
    const title = clientTitle(w) ?? ""
    if (title === PANEL_TITLE) roles.panel = w
    else if (title.startsWith(INTERACT_PREFIX)) roles.interact.push(w)
    else if (title.startsWith(CONSOLE_PREFIX)) roles.consoles.push(w)
    else if (title.startsWith("OC ") || known.has(w)) roles.mains.push(w)
    else roles.extra.push(w)
  }
  return roles
}

/** the fleet layout spec for the tag's LIVE windows (the heal's input)
 *  — the panel row on top, main left + the interact/console tabs right
 *  beneath it; the root's focus marker lands in the bottom row, the
 *  bottom split's in the main frame (the completion contract: global
 *  focus back on the agent). */
export function fleetSpecFor(roles: TagRoles, panelFraction = 0.18): LayoutSpec {
  const tabs = [...roles.interact, ...roles.consoles].map((w) => w.trim())
  const mains = roles.mains.map((w) => w.trim())
  const top: LayoutSpec = { kind: "clients", max: true, clients: roles.panel ? [roles.panel] : [] }
  const bottom: LayoutSpec = {
    kind: "split",
    split: "horizontal",
    fraction: 0.3333,
    focus: 0,
    children: [
      { kind: "clients", max: true, clients: mains },
      { kind: "clients", max: true, clients: tabs },
    ],
  }
  return { kind: "split", split: "vertical", fraction: panelFraction, focus: 1, children: [top, bottom] }
}

/** The WORKER-TUI composition: when the workspace runs one or more
 *  interact consoles (the delegate worker-agent TUIs), they leave the
 *  hidden tab stack and take their OWN VISIBLE frame, adjacent to the
 *  main agent's — the delegation surface lives in front of the
 *  operator (send over the IPC, watch the screen). The read-only mini
 *  consoles stay as hidden tabs in the leftover frame. */
/** The WORKER WORKSPACE composition — the operator-encoded contract:
 *
 *   left narrow frame:  the ORCHESTRATOR, alone (the always-accessible
 *                       sidebar; the operator's focus lives here)
 *   right main area:    split in two —
 *     top frame:        the engage control panel (quick subagent
 *                       management)
 *     larger frame:     the tabbed display of every subagent worker
 *                       (the interact delegate TUIs + the read-only
 *                       mini consoles stacked as tabs)
 *
 * This is THE engage-workspace shape: freshly opened windows are
 * placed into the work-area frame (WORKAREA_INDEX) by the workspace
 * rule — they can never open as background tabs behind the orchestrator
 * or the control panel. The tree is composed with a NONEMPTY frame for
 * every role so the frame paths stay STABLE across recompositions: the
 * work-area index is 1.1 whether or not a worker has joined yet. The
 * only fallback is the degenerate case (no orchestrator, no panel, no
 * workers) where the shape cannot be formed at all. */
export const WORKAREA_INDEX = "1.1"

export function workerSpecFor(roles: TagRoles, sidebarFraction = 0.3264, panelFraction = 0.2792): LayoutSpec | null {
    const workers = [...roles.interact, ...roles.consoles, ...roles.extra].map((w) => w.trim())
    const mains = roles.mains.map((w) => w.trim())
    if (mains.length === 0 && workers.length === 0 && !roles.panel) return null
    const sidebar: LayoutSpec = { kind: "clients", max: true, clients: mains }
    const panelFrame: LayoutSpec = { kind: "clients", max: true, clients: roles.panel ? [roles.panel] : [] }
    const workerTabs: LayoutSpec = { kind: "clients", max: true, clients: workers }
    const mainArea: LayoutSpec = {
        kind: "split",
        split: "vertical",
        fraction: panelFraction,
        focus: 1,
        children: [panelFrame, workerTabs],
    }
    return {
        kind: "split",
        split: "horizontal",
        fraction: sidebarFraction,
        focus: 0,
        children: [sidebar, mainArea],
    }
}

/** HEAL: classify the tag's live windows, recompose the contract, apply
 *  it atomically. Never closes anything — displaced windows are
 *  re-framed, not killed. */
export function heal(tag: string, knownMains: Iterable<string> = []): { ok: boolean; roles: TagRoles } {
  const roles = rolesOf(tag, knownMains)
  const spec = workerSpecFor(roles)
  // the degenerate shape (no orchestrator, no panel, no workers) cannot
  // be composed — the heal reports it rather than loading nothing
  if (!spec) return { ok: false, roles }
  const ok = apply(tag, spec)
  return { ok, roles }
}

// ── the producers + observers (one `herbstclient -i` per process) ────

export interface WmEvent {
  kind: string
  args: string[]
}

type Observer = (event: WmEvent) => void

const observers = new Set<Observer>()
let started = false
let producer: Bun.Subprocess<"ignore", "pipe", "ignore"> | null = null

/** subscribe — the OBSERVERS pattern: the returned unsubscribe closes
 *  an individual observer; the producer lives as long as one does. */
export function subscribe(observer: Observer): () => void {
  observers.add(observer)
  ensureProducer()
  return () => observers.delete(observer)
}

function dispatch(event: WmEvent): void {
  for (const observer of [...observers]) {
    try {
      observer(event)
    } catch (err) {
      // an observer's failure may never break the producer or the rest
      console.error(`[bst] observer failed:`, err)
    }
  }
}

function ensureProducer(): void {
  if (started) return
  started = true
  producer = Bun.spawn(["herbstclient", "-i"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: process.env,
  })
  const decoder = new TextDecoder()
  let buffer = ""
  void (async () => {
    try {
      const stream = producer!.stdout.getReader()
      for (;;) {
        const { done, value } = await stream.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index: number
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          const [kind, ...args] = line.split("\t")
          if (kind) dispatch({ kind, args })
        }
      }
    } catch {
      /* the producer died — observers were already unsubscribed naturally */
    } finally {
      started = false
      producer = null
    }
  })()
}

/** the focus producer helper — kept for parity with the placement
 *  module (the tracker owns the richer state stream). */
export function focusedClient(): string | null {
  return hc(["attr", "clients.focus.winid"])
}

// ── the hc plumbing (the placement module's sync helper, re-bound to
//    keep this module dependency-light) ────────────────────────────────
import { spawnSync } from "node:child_process"

function hc(args: string[]): string | null {
  try {
    const { stdout, status } = spawnSync("herbstclient", args, {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    })
    if (status !== 0) return null
    return stdout
  } catch {
    return null
  }
}
