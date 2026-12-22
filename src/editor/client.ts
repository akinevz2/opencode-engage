/** The EDITOR resource: the controlling opencode client — its hlwm identity,
 * the session-focus guard, and focusing helpers. */
import { readFileSync } from "node:fs"
import { emitEvent } from "../infra/events"
import { notifyProposal } from "../infra/notify"
import { hc, focusedWinid } from "../registry/placement"
import { acquireOrchestrator, type OrchestratorAcquisition } from "./orchestrator"

/** the orchestrator ACQUISITION (the preamble identity): the focused
 *  client at submit, verified against THIS session's OPENCODE title —
 *  the module lives in ./orchestrator (an identity acquisition is not
 *  a utility surface; it binds the plugin's tool boundary). This
 *  delegate keeps the async call shape the begin/join paths use. */
export type { OrchestratorAcquisition } from "./orchestrator"

export async function acquireSessionWindow(
  sessionID?: string,
): Promise<OrchestratorAcquisition> {
  return acquireOrchestrator(sessionID)
}

export interface SessionIdentity {
  winid: string
  title: string
}

/** The running session's chat window: the notification machinery's capture
 * (the plugin writes it) + the hlwm client title. */
export function sessionIdentity(): SessionIdentity | null {
  try {
    const winid = readFileSync("/tmp/opencode/notifications/chat-winid", "utf8").trim()
    if (!winid) return null
    const title = hc(["attr", `clients.${winid}.title`])
    if (!title) return null
    return { winid, title }
  } catch {
    return null
  }
}

/** The FOCUS identity at a trigger boundary: the focused client when it is
 *  an opencode chat window — THE authoritative "this session's window" the
 *  instant the user submitted (they typed into it). Persisted session
 *  window ids are cross-session state and must never be trusted over the
 *  focus at the boundary. Null when focus is not an opencode window
 *  (headless/degraded — callers fall back). */
export function focusedOpencodeClient(): string | null {
  const focused = focusedWinid()
  if (!focused) return null
  const title = hc([`attr`, `clients.${focused}.title`]) ?? ""
  return /^OC /.test(title) ? focused : null
}

/**
 * Pre-setup guard: when an opencode window holds focus whose title does not
 * match the running session's chat window, a different session is on screen —
 * announce that politely before the setup moves windows around.
 */
export function checkSessionFocus(): string {
  const identity = sessionIdentity()
  const focused = hc(["attr", "clients.focus.winid"])
  const focusedTitle = focused ? hc(["attr", `clients.${focused}.title`]) : null
  if (!identity || !focusedTitle || !/^OC /.test(focusedTitle)) {
    return "no opencode window focused; proceeding"
  }
  if (focused === identity.winid || focusedTitle === identity.title) {
    return "focused opencode window matches the running session"
  }
  notifyProposal(
    "engaging the workspace",
    `Polite notice: the focused window belongs to "${focusedTitle.replace(/^OC \| /, "")}", not this session ("${identity.title.replace(/^OC \| /, "")}"). Workspace setup proceeds and moves this session's window beside the observer.`,
  )
  emitEvent("operator", "note", "system", `session mismatch: focused "${focusedTitle}" vs session "${identity.title}" — setup proceeded after notice`)
  return `mismatch notified (focused "${focusedTitle}")`
}

/** Finds the opencode chat client's winid: the CALLER's session window first
 * (authoritative), then the global capture (last-typed-in session), then the
 * first "OC |" title — a heuristic, not an identity.
 * Scans every tag — the chat may live on a hidden one. */
export function findOpencodeClient(preferred?: string | null): string | null {
  const winids = new Set<string>()
  for (const name of listTagNames()) {
    const dump = hc(["dump", name]) ?? ""
    for (const match of dump.match(/0x[0-9a-f]+/g) ?? []) winids.add(match)
  }
  const viewedDump = hc(["dump"]) ?? ""
  for (const match of viewedDump.match(/0x[0-9a-f]+/g) ?? []) winids.add(match)
  let capture: string | null = null
  try {
    capture = readFileSync("/tmp/opencode/notifications/chat-winid", "utf8").trim() || null
  } catch {
    capture = null
  }
  const ocClients: string[] = []
  for (const winid of winids) {
    const title = hc(["attr", `clients.${winid}.title`])
    if (title && /^OC /.test(title)) ocClients.push(winid)
  }
  if (preferred && ocClients.includes(preferred)) return preferred
  if (capture && ocClients.includes(capture)) return capture
  return ocClients[0] ?? null
}

/** OC-titled clients other than the running session's chat window. */
export function otherOpencodeClients(except: string | null): string[] {
  const winids = new Set<string>()
  for (const name of listTagNames()) {
    const dump = hc(["dump", name]) ?? ""
    for (const match of dump.match(/0x[0-9a-f]+/g) ?? []) winids.add(match)
  }
  const out: string[] = []
  for (const winid of winids) {
    if (winid === except) continue
    const title = hc(["attr", `clients.${winid}.title`])
    if (title && /^OC /.test(title)) out.push(winid)
  }
  return out
}

/** Enumerates tag names (this hlwm build exposes tags as indexed attrs).
 * Shared with the workspace module — defined here, imported there. */
export function listTagNames(): string[] {
  const out: string[] = []
  for (let i = 1; i <= 30; i++) {
    const name = hc(["attr", `tags.${i}.name`])
    if (!name) break
    out.push(name)
  }
  return out
}

/** Focus the engage session's opencode chat window (the client on the
 * project tag that is not the companion; falls back to the session capture). */
export function focusSessionChat(): string {
  const { monitorRecord } = require("../panel/window") as typeof import("../panel/window")
  const record = monitorRecord()
  if (record?.winid) {
    const tag = hc(["attr", `clients.${record.winid}.tag`])
    if (tag) {
      const dump = hc(["dump", tag]) ?? ""
      for (const winid of dump.match(/0x[0-9a-f]+/g) ?? []) {
        if (winid === record.winid) continue
        if (hc(["attr", `clients.${winid}.winid`]) === winid) {
          if (hc(["jumpto", winid]) !== null) return `session chat ${winid} focused`
        }
      }
    }
  }
  try {
    const chatWin = readFileSync("/tmp/opencode/notifications/chat-winid", "utf8").trim()
    if (chatWin && hc(["jumpto", chatWin]) !== null) return `session chat ${chatWin} focused (capture fallback)`
  } catch {
    /* no capture */
  }
  return "session chat window not found"
}
