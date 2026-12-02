import { readFileSync, writeFileSync } from "node:fs"
import { emitEvent } from "./events"
import { ensureMonitor, hc } from "./monitor"
import { notifyProposal } from "./notify"
import { log, type EngageState } from "./state"

interface SessionIdentity {
  winid: string
  title: string
}

function sessionIdentity(): SessionIdentity | null {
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

/**
 * Pre-setup guard: when an opencode window holds focus whose title does not
 * match the running session's chat window, a different session is on screen —
 * announce that politely before the setup moves windows around.
 */
function checkSessionFocus(): string {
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

/** Project tag names: a 2-word combination (worst case 3, when the first
 * two are too short to be memorable) derived from the summary — short,
 * dash-joined, lowercase. */
export function sanitizeTag(name: string): string {
  const words = String(name ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1)
  if (words.length === 0) return "engage"
  let picked = words.slice(0, 2)
  if (picked.join("").length < 6 && words.length >= 3) picked = words.slice(0, 3)
  const cleaned = picked.join("-").slice(0, 40).replace(/-+$/g, "")
  return cleaned || "engage"
}

/** Enumerates tag names (this hlwm build exposes tags as indexed attrs). */
export function listTags(): string[] {
  const out: string[] = []
  for (let i = 1; i <= 30; i++) {
    const name = hc(["attr", `tags.${i}.name`])
    if (!name) break
    out.push(name)
  }
  return out
}

/** Finds the opencode chat client's winid: prefers the session's captured
 * chat window (notification machinery), falls back to the first "OC |" title.
 * Scans every tag — the chat may live on a hidden one. */
export function findOpencodeClient(preferred?: string | null): string | null {
  const winids = new Set<string>()
  for (const name of listTags()) {
    const dump = hc(["dump", name]) ?? ""
    for (const match of dump.match(/0x[0-9a-f]+/g) ?? []) winids.add(match)
  }
  const viewedDump = hc(["dump"]) ?? ""
  for (const match of viewedDump.match(/0x[0-9a-f]+/g) ?? []) winids.add(match)
  let capture: string | null = null
  try {
    preferred = readFileSync("/tmp/opencode/notifications/chat-winid", "utf8").trim() || null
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
function otherOpencodeClients(except: string | null): string[] {
  const winids = new Set<string>()
  for (const name of listTags()) {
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

/**
 * Collapses all tags into the currently viewed one (merge_tag preserves
 * every client; the viewed tag cannot be merged away). Returns the merged
 * count.
 */
export function collapseTags(): number {
  const viewed = hc(["attr", "tags.focus.name"]) ?? listTags()[0]
  let merged = 0
  for (const name of listTags()) {
    if (name === viewed) continue
    if (hc(["merge_tag", name, viewed]) !== null) merged++
  }
  return merged
}

/**
 * Allocates a fresh tag with the given name, switches to it, moves the
 * opencode client there, and re-runs the monitor routine so the observer is
 * tiled side by side. Finally focuses opencode for continued input.
 */
export async function beginProject(
  name?: string,
  sessionWinid?: string | null,
): Promise<{
  tag: string
  opencode: string | null
  merged: number
  detail: string
}> {
  const guard = checkSessionFocus()
  // the session's OWN agent window: the recorded project winid wins over the
  // capture heuristic — a newly launched opencode project is NOT this session
  const opencode = findOpencodeClient(sessionWinid ?? null)
  const merged = collapseTags()
  const base = hc(["attr", "tags.focus.name"]) ?? listTags()[0]
  const tag = sanitizeTag(name || "engage")
  if (hc(["add", tag]) === null) {
    // a tag with this name survived the collapse (it was the viewed tag) —
    // set it aside so the fresh allocation succeeds
    const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(-6)
    hc(["rename", tag, `${tag}-old-${stamp}`])
    if (hc(["add", tag]) === null) {
      return {
        tag,
        opencode,
        merged,
        detail: `${guard}; could not allocate a fresh tag "${tag}"`,
      }
    }
  }
  hc(["use", tag])
  // RESTORE the tag to a clean layout: load collapses every split in the
  // tiling tree back to a single leaf frame (unmentioned clients fall back
  // into it), so the correct layout is always recreated from scratch
  resetTagLayout(tag)
  const monitor = await ensureMonitor(name)
  const layoutClients = [opencode, monitor.winid].filter(Boolean) as string[]
  if (layoutClients.length >= 1) {
    // one atomic load places both clients on the tag, side by side in a
    // single horizontal frame — no bring/floating dance needed
    hc(["load", tag, `(clients horizontal:0 ${layoutClients.join(" ")})`])
  } else if (opencode) {
    // clients.<winid>.tag is read-only in this build; bring re-tags the
    // client to the currently viewed tag and focuses it.
    hc(["bring", opencode])
  }
  // the opencode agent window takes 1/3 of the width; the observer the rest.
  // hlwm's split moves the FOCUSED client into the new frame — focus the
  // observer, split, and the OBSERVER goes right at 2/3, opencode left 1/3.
  if (opencode && monitor.winid) {
    hc(["jumpto", monitor.winid])
    hc(["split", "horizontal", "0.3333"])
    const fraction = hc(["attr", "tags.focus.tiling.root.fraction"])
    if (fraction !== "0.3333") hc(["attr", "tags.focus.tiling.root.fraction", "0.3333"])
    // the split creates an EMPTY neighbour frame: focus then shift moves the
    // observer into it, leaving opencode left at 1/3
    hc(["shift", "right"])
    hc(["jumpto", opencode])
  } else if (opencode) {
    hc(["jumpto", opencode])
  }

  // stash other opencode-session windows that the setup pulled onto the tag
  for (const winid of otherOpencodeClients(opencode)) {
    const tag = hc(["attr", `clients.${winid}.tag`])
    const viewed = hc(["attr", "tags.focus.name"])
    if (tag && tag === viewed && winid !== monitor.winid) {
      hc(["attr", `clients.${winid}.minimized`, "true"])
    }
  }
  const detail = `${guard}; fresh tag "${tag}" (merged ${merged} tag(s)); observer: ${monitor.detail}; opencode ${opencode ?? "?"} focused`
  emitEvent("operator", "note", "system", detail)
  return { tag, opencode, merged, detail }
}

/** RESTORES a tag to a clean single-frame layout: `load` replaces the whole
 * tiling tree, removing every split; clients already on the tag fall back
 * into the one leaf frame. */
export function resetTagLayout(tag: string): void {
  hc(["load", tag, "(clients grid:0)"])
}

/**
 * Post-first-prompt adoption: runs only when no project has been started.
 * Sets the brief from the prompt summary and renames the fresh tag to match.
 */
export async function adoptPrompt(
  state: EngageState,
  save: (state: EngageState) => Promise<void>,
  summary: string,
): Promise<{ started: boolean; detail: string }> {
  if (state.project) {
    return { started: false, detail: `project "${state.project.name}" already started` }
  }
  const summaryText = String(summary ?? "").trim()
  if (!summaryText) {
    return { started: false, detail: "empty prompt; nothing to adopt" }
  }
  const tag = sanitizeTag(summaryText)
  // adopt only runs when no project exists yet, so the fresh tag is focused
  const current = hc(["attr", "tags.focus.name"]) ?? "engage"
  let verified = current
  if (current && hc(["rename", current, tag]) !== null) {
    verified = hc(["attr", "tags.focus.name"]) ?? current
    if (verified === current) {
      // rename did not stick (invalid name) — keep the computed tag only if
      // the wm confirmed it
      emitEvent("operator", "note", "system", `tag rename to "${tag}" did not stick; keeping "${current}"`)
    } else {
      emitEvent("operator", "note", "system", `project tag renamed: ${current} -> ${verified}`)
    }
  }
  state.project = { name: summaryText.slice(0, 80), tag: verified, startedAt: new Date().toISOString(), winid: state.sessionAgentWinid }
  state.brief = { goal: summaryText.slice(0, 300), systems: [], constraints: [] }
  log(state, `project started: ${state.project.name} (tag ${tag})`)
  emitEvent("operator", "note", "system", `project adopted: ${state.project.name}`)
  await save(state)
  return { started: true, detail: `project "${state.project.name}" started on tag "${state.project.tag}"` }
}

/** Reads the registered monitor record (shared with the monitor routine). */
export function monitorRecord(): { pid: number; winid: string } | null {
  try {
    return JSON.parse(readFileSync(`${process.env.HOME}/.local/state/opencode-engage/monitor.json`, "utf8"))
  } catch {
    return null
  }
}

export function writeMonitorRecord(record: { pid: number; winid: string; ts?: string }): void {
  try {
    const dir = `${process.env.HOME}/.local/state/opencode-engage`
    writeFileSync(`${dir}/monitor.json`, JSON.stringify(record))
  } catch {
    /* best-effort */
  }
}

/** Focus the project's companion terminal (the observer TUI). */
export function focusCompanion(): string {
  const record = monitorRecord()
  if (!record?.winid) return "no companion registered"
  if (hc(["jumpto", record.winid]) !== null) return `companion ${record.winid} focused`
  return "companion focus failed"
}

/** Focus the engage session's opencode chat window (the client on the
 * project tag that is not the companion; falls back to the session capture). */
export function focusSessionChat(): string {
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
