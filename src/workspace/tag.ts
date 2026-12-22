/** The WORKSPACE resource: the project tag — allocation, layout restore,
 * the begin/close lifecycle, and its cleanup handler.
 *
 * Ordering contract: initialisation BEGINS with moving the active opencode
 * editor to the newly created tag, followed by focusing the tag (`use`) —
 * the editor arrives before the view switches, never the reverse. The whole
 * sequence is meant to run under the workspace lock (atomicity; the lock
 * wraps the composed window operations). */
import { emitEvent } from "../infra/events"
import { ensureMonitor } from "../panel/window"
import { log, type EngageState, type JsonStorage } from "../infra/state"
import { WORKAREA_INDEX } from "../layout/bst"
import { makeDescriptor, runCleanup, registerCleanupHandler, type CleanupReport, type ResourceDescriptor, type CleanupResult } from "../registry/resources"
import { addResource, listResources, saveResources } from "../registry/store"
import { clearLegacyRegistrationFiles, readMonitorRegistration } from "../panel/window"
import {
  hc,
  focusedWinid,
  tagExists,
} from "../registry/placement"

import { emptyFleetState } from "../fleet"
import type { EngageConfig } from "../config"
import {
  checkSessionFocus,
  acquireSessionWindow,
  findOpencodeClient,
  otherOpencodeClients,
} from "../editor/client"
import { assertFleetLayout, mainsList, pruneConsoles, ensureFleetConsoles, cleanseTag } from "../console/mini"

// re-exported so the close flow's consolidation uses the same editor lookup
export { findOpencodeClient }

// ── the workspace resource's cleanup handler ────────────────────────────────
registerCleanupHandler("project-tag", (descriptor: ResourceDescriptor): CleanupResult => {
  const tag = descriptor.tag ?? ""
  if (!tag) return { ok: false, detail: "workspace handle carries no tag" }
  if (!tagExists(tag)) return { ok: true, detail: `tag "${tag}" already gone` }
  // destination: the default tag (or the first other tag) — the project tag
  // CANNOT be merged while viewed, so switch to the destination first
  let destination = hc(["attr", "tags.by-name.default.name"])
  if (!destination) {
    // the default tag is gone (removed or renamed) — the consolidation
    // goes to the FIRST other tag; no loop: otherTagNames is already
    // ranked (tag indices ascending), the first one is the destination
    destination = otherTagNames(tag)[0]
  }
  if (!destination) return { ok: false, detail: `no destination tag to merge "${tag}" into` }
  const prevView = hc(["attr", "tags.focus.name"])
  if (prevView === tag) hc(["use", destination])
  // the WORK-AREA rule leaves with the workspace (a named rule — the
  // removal is unconditional: even a stale label from a crashed owner
  // must not keep eating new windows)
  hc(["unrule", "engage-workarea"])
  // the consolidation contract: the main opencode editor leaves the project
  // tag BEFORE the tag collapses — the working state is clean, the editor
  // never rides through the merge
  const mainWinid = findOpencodeClient(null)
  if (mainWinid && hc(["attr", `clients.${mainWinid}.tag`]) === tag) {
    hc(["jumpto", mainWinid])
    if (hc(["move", destination]) === null) {
      hc(["use", destination])
      hc(["bring", mainWinid])
    }
  }
  if (hc(["merge_tag", tag, destination]) === null) {
    if (prevView && prevView !== tag) hc(["use", prevView])
    return { ok: false, detail: `merge_tag "${tag}" -> "${destination}" failed` }
  }
  if (prevView && prevView !== tag && prevView !== destination) hc(["use", prevView])
  return { ok: true, detail: `workspace tag "${tag}" merged into "${destination}" (clients preserved)` }
})

function otherTagNames(except: string): string[] {
  const out: string[] = []
  for (let i = 1; i <= 30; i++) {
    const name = hc(["attr", `tags.${i}.name`])
    if (!name) break
    if (name !== except) out.push(name)
  }
  return out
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

/**
 * Collapses all tags into the currently viewed one (merge_tag preserves
 * every client; the viewed tag cannot be merged away). Returns the merged
 * count. NOT part of beginProject anymore — a fresh tag is clean by
 * construction, and the collapse was the step that dragged unrelated
 * windows into the project view.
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
 * Allocates a fresh tag and OPENS the workspace on it, in the mandated
 * order: allocate → focus the opencode editor → MOVE it to the fresh tag →
 * `use` the tag → restore a clean layout → spawn/place the fleet-manager
 * panel → focus the editor for continued input.
 */
export async function beginProject(
  name?: string,
  sessionWinid?: string | null,
  storage?: JsonStorage,
): Promise<{
  tag: string
  opencode: string | null
  detail: string
}> {
  const guard = checkSessionFocus()
  // the session's OWN agent window: the caller-provided session winid wins
  // over the capture heuristic — the capture names the last session the user
  // typed into, not necessarily this one; a newly launched opencode project
  // is NOT this session
  const opencode = findOpencodeClient(sessionWinid ?? null)
  const tag = sanitizeTag(name || "engage")
  if (hc(["add", tag]) === null) {
    // a tag with this name already exists — set it aside so the fresh
    // allocation succeeds
    const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(-6)
    hc(["rename", tag, `${tag}-old-${stamp}`])
    if (hc(["add", tag]) === null) {
      return { tag, opencode, detail: `${guard}; could not allocate a fresh tag "${tag}"` }
    }
  }
  // THE ORDERING CONTRACT: move the editor first, then focus the tag.
  // The WM sequence runs under the SCREEN lock (hlwm monitors_locked —
  // the rofi-script convention): the operator's bindings cannot race
  // the moves, and the release is failure-safe (finally)
  hc(["lock"])
  try {
    if (opencode) {
      hc(["jumpto", opencode]) // focus is authoritative for `move`
      if (hc(["move", tag]) === null) {
        // this hlwm build lacks `move <tag>`: fall back to bring-after-use
        hc(["use", tag])
        hc(["bring", opencode])
      } else {
        hc(["use", tag]) // the view follows the editor
      }
    } else {
      hc(["use", tag]) // no editor found: just open the tag
    }
    // RESTORE the tag to a clean layout: load collapses every split in the
    // tiling tree back to a single leaf frame (unmentioned clients fall back
    // into it), so the correct layout is always recreated from scratch
    resetTagLayout(tag)
    // THE WORK-AREA RULE: any client newly opened on this tag lands in the
    // work-area frame (1.1 — the workers' tabbed frame under the panel) —
    // a fresh window can never open as a background tab behind the
    // orchestrator's sidebar or the control panel. The named rule is
    // removed by the project-tag cleanup on workspace close.
    hc(["rule", "label=engage-workarea", `tag=${tag}`, `index=${WORKAREA_INDEX}`, "focus=off"])
    if (opencode) hc(["jumpto", opencode])
  } finally {
    hc(["unlock"])
  }
  const monitor = await ensureMonitor(name)
  const layoutClients = [opencode, monitor.winid].filter(Boolean) as string[]
  if (layoutClients.length >= 1) {
    // ONE atomic load establishes the fleet's frame contract immediately:
    //   left 1/3: the main agent window(s) as max tabs (a fresh begin has
    //   one; a join adds more)
    //   right 2/3: the control panel in a `max` frame — the frame that will
    //   hold the mini consoles as background tabs (see console/mini.ts)
    const right = monitor.winid ? `(clients max:0 ${monitor.winid})` : null
    const left = opencode ? `(clients max:0 ${opencode})` : null
    const layout = right && left
      ? `(split horizontal:0.3333:0 ${left} ${right})`
      : `(clients horizontal:0 ${layoutClients.join(" ")})`
    // the layout load is its own locked region (same guards)
    hc(["lock"])
    try {
      hc(["load", tag, layout])
      if (right && left) hc(["attr", "tags.focus.tiling.root.1.selection", "0"])
      // the opencode agent window takes 1/3 of the width; the panel frame the
      // rest — no split dance: the layout above already fixed the geometry
      if (opencode) hc(["jumpto", opencode])
    } finally {
      hc(["unlock"])
    }
  }

  // stash other opencode-session windows that the setup pulled onto the tag
  for (const winid of otherOpencodeClients(opencode)) {
    const clientTag = hc(["attr", `clients.${winid}.tag`])
    const viewed = hc(["attr", "tags.focus.name"])
    if (clientTag && clientTag === viewed && winid !== monitor.winid) {
      hc(["attr", `clients.${winid}.minimized`, "true"])
    }
  }
  const detail = `${guard}; fresh tag "${tag}"; observer: ${monitor.detail}; opencode ${opencode ?? "?"} focused`
  emitEvent("operator", "note", "system", detail)
  // the workspace + the fleet-manager window are registered in the durable
  // resource registry the moment they exist (crash-recoverable teardown);
  // the WM event listener arms with the workspace (its death dispatcher)
  if (storage) {
    try {
      const { ensureWmListener } = await import("../panel/watchdog")
      emitEvent("operator", "note", "system", await ensureWmListener(storage))
    } catch {
      /* listener arming is best-effort */
    }
    const workspaceDescriptor = makeDescriptor({
      kind: "workspace",
      component: "project-tag",
      tag,
      description: `project workspace tag "${tag}" (${name || "unnamed"})`,
    })
    await addResource(storage, workspaceDescriptor)
    const registration = readMonitorRegistration()
    if (monitor.winid) {
      await addResource(
        storage,
        makeDescriptor({
          kind: "window",
          component: "fleet-monitor",
          winid: monitor.winid,
          pid: registration?.pid ?? 0,
          // the panel DEPENDS ON the workspace: dismissing the workspace
          // cascades the panel (and through it, the consoles)
          dependsOn: [workspaceDescriptor.id],
          description: `engage control panel on tag "${tag}"`,
        }),
      )
    }
  }
  return { tag, opencode, detail }
}

/** RESTORES a tag to a clean single-frame layout: `load` replaces the whole
 * tiling tree, removing every split; clients already on the tag fall back
 * into the one leaf frame. */
export function resetTagLayout(tag: string): void {
  hc(["load", tag, "(clients grid:0)"])
}

/**
 * Closes the workspace: the COMPOSITION of every registered cleanup handler
 * (windows first, then the workspace tag, then ipc channels). The durable
 * registry records the outcome of each handler.
 */
export async function closeWorkspace(state: EngageState, storage: JsonStorage): Promise<CleanupReport[]> {
  const handles = await listResources(storage)
  const report = await runCleanup(handles)
  await saveResources(storage, handles)
  // the runtime fleet view resets; the registry keeps the history
  state.fleet = emptyFleetState()
  state.project = null
  clearLegacyRegistrationFiles()
  const failed = report.filter((r) => !r.ok).length
  log(state, `workspace closed: ${report.length} handle(s), ${failed} failure(s)`)
  emitEvent("operator", "note", "system", `workspace closed: ${report.length} handle(s) released, ${failed} failure(s)`)
  return report
}

/**
 * JOIN: this session joins an EXISTING project workspace. Its window moves
 * to the project tag as a tab OVER the original main agent window (the
 * newest main is the visible tab), the panel and consoles are SHARED (no
 * rename, no reallocation), and the session binds to the delegate
 * machinery through the shared store. Runs under the workspace lock.
 */
export async function joinWorkspace(
  state: EngageState,
  storage: JsonStorage,
  config: EngageConfig | null,
  sessionID: string,
  _name?: string,
): Promise<string> {
  const tag = state.project?.tag ?? ""
  if (!tag) return "no workspace recorded"
  // the pre-flight: existing sessions and leftovers on the tag are
  // considered FIRST (duplicates terminated, dead records dropped, mains
  // adopted) — the join never flies into an aliased tree
  const cleansed = await cleanseTag(tag, state, storage)
  log(state, `join pre-flight cleanse: ${cleansed}`)
  // THIS session's window: the ACQUISITION verdict (focused, title-
  // verified by herbctl against the OPENCODE session identity) — a
  // refusal is terminal: nothing moves, no tab adopted
  const acquisition = await acquireSessionWindow(sessionID)
  if (!acquisition.verified) {
    return `workspace join refused — orchestrator acquisition: ${acquisition.reason} (no windows were moved)`
  }
  const myWinid = acquisition.client!.wid
  // move FIRST, then focus the tag (the ordering contract, join edition)
  // — under the SCREEN lock, failure-safe, like the fresh begin
  hc(["lock"])
  try {
    hc(["jumpto", myWinid])
    if (hc(["move", tag]) === null) {
      hc(["use", tag])
      hc(["bring", myWinid])
    } else {
      hc(["use", tag])
    }
  } finally {
    hc(["unlock"])
  }
  // the join binds this session to the delegate machinery: the shared
  // state (rotation, queue, availability) IS the binding
  state.fleet.mains[myWinid] = { sessionID, lastFocusedAt: new Date().toISOString() }
  log(state, `session ${sessionID.slice(0, 8)} joined workspace "${tag}" (window ${myWinid})`)
  emitEvent("operator", "note", "system", `session joined: ${myWinid} over the existing main (shared panel + consoles)`)
  // the panel is guaranteed (a fresh WM session may have none): the
  // registration reuses a live panel or spawns one, daemon armed either way
  const monitor = await ensureMonitor(state.project?.name)
  if (monitor.winid) {
    const { addResource, listResources } = await import("../registry/store")
    const handles = await listResources(storage)
    if (!handles.some((h) => h.component === "fleet-monitor" && h.winid === monitor.winid && h.state === "live")) {
      const { makeDescriptor } = await import("../registry/resources")
      await addResource(
        storage,
        makeDescriptor({
          kind: "window",
          component: "fleet-monitor",
          winid: monitor.winid,
          pid: readMonitorRegistration()?.pid ?? 0,
          description: `engage control panel on tag "${tag}" (join-adopted)`,
        }),
      )
    }
  }
  // the layout contract re-asserts with the new main tab list; the panel
  // and consoles are shared — ensure passes are no-ops for live resources
  const consoles = Object.values(state.fleet.consoles).map((w) => w.winid)
  assertFleetLayout(tag, mainsList(state), monitor.winid ?? null, consoles)
  await pruneConsoles(state, storage)
  if (config) await ensureFleetConsoles(config, state, storage)
  return [
    `joined workspace "${tag}" — this session's window ${myWinid} is now the visible main tab`,
    `shared: the control panel, the consoles, the rotation and the job queue`,
    `focus: this session's window`,
  ].join("\n")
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

// the focus helper re-exported for the fleet view (single definition lives
// in the panel module)
export { focusedWinid }
