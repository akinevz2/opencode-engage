/** The durable resource registry: handles live under a DEDICATED kv key
 * (the engage SQLite store), independent of the session state — a crash or
 * restart must not lose them. On setup, reconcile() heals the registry
 * against reality: windows that died are marked closed; windows the plugin
 * spawned that the registry lost (crash before the write) are ADOPTED back
 * in, so close_workspace still owns everything on screen. */
import type { JsonStorage } from "../infra/state"
import type { CleanupReport, ResourceDescriptor } from "./resources"
import { makeDescriptor, runCleanup } from "./resources"
import {
  clientAlive,
  clientPid,
  clientTitle,
  findClientsByTitle,
  pidAlive,
  tagExists,
} from "./placement"
import { clearLegacyRegistrationFiles } from "../panel/window"

const REGISTRY_KEY = "resources"

export async function listResources(storage: JsonStorage): Promise<ResourceDescriptor[]> {
  const raw = await storage.get(REGISTRY_KEY)
  if (!raw || typeof raw !== "object") return []
  const list = (raw as { handles?: ResourceDescriptor[] }).handles
  return Array.isArray(list) ? list : []
}

export async function saveResources(storage: JsonStorage, handles: ResourceDescriptor[]): Promise<void> {
  await storage.set(REGISTRY_KEY, { handles })
}

export async function addResource(storage: JsonStorage, descriptor: ResourceDescriptor): Promise<void> {
  const handles = await listResources(storage)
  if (handles.some((h) => h.id === descriptor.id)) return
  handles.push(descriptor)
  await saveResources(storage, handles)
}

export async function patchResource(
  storage: JsonStorage,
  id: string,
  patch: Partial<ResourceDescriptor>,
): Promise<void> {
  const handles = await listResources(storage)
  const index = handles.findIndex((h) => h.id === id)
  if (index < 0) return
  handles[index] = { ...handles[index], ...patch }
  await saveResources(storage, handles)
}

export interface ReconcileResult {
  /** Descriptors the registry flipped to closed (their resource died). */
  deadMarked: string[]
  /** Orphans adopted as live handles (crash recovery). */
  adopted: string[]
  /** Descriptors that are live and verified. */
  live: string[]
}

/** The control panel's alacritty titles mirror its identity. */
const MONITOR_TITLE_PREFIXES = ["engage-control-panel", "opencode-engage-panel", "engage-fleet-panel", "opencode-engage-fleet", "opencode-engage-tui"]
const CONSOLE_TITLE_PREFIX = "engage-console"

export async function reconcileResources(storage: JsonStorage): Promise<ReconcileResult> {
  const result: ReconcileResult = { deadMarked: [], adopted: [], live: [] }
  const handles = await listResources(storage)
  let mutated = false

  // 1. heal live descriptors whose resource died
  for (const handle of handles) {
    if (handle.state !== "live") continue
    let alive: boolean
    if (handle.kind === "window") {
      alive = !!handle.winid && clientAlive(handle.winid)
      // a handle with no winid (crash between spawn and capture) is only
      // alive while its recorded pid lives
      if (!handle.winid) alive = !!handle.pid && pidAlive(handle.pid)
    } else if (handle.kind === "workspace") {
      alive = !!handle.tag && tagExists(handle.tag)
    } else if (handle.kind === "watchdog") {
      alive = !!handle.pid && pidAlive(handle.pid)
    } else {
      // ipc: alive while the socket file exists
      alive = !!handle.path && fileExists(handle.path)
    }
    if (!alive) {
      handle.state = "closed"
      handle.lastCleanup = { ts: new Date().toISOString(), detail: "resource died (reconciled)", ok: true }
      result.deadMarked.push(handle.id)
      mutated = true
    } else {
      result.live.push(handle.id)
    }
  }
  if (mutated) await saveResources(storage, handles)

  // 2. the dependency cascade: an owner's death deallocateS its dependents
  // (console → panel → workspace tag), each through its own handler
  const cascade = await cascadeDeadOwners(storage)
  result.deadMarked.push(...cascade.map((r) => r.id))

  // 3. adopt orphans: windows on screen that belong to the plugin but have
  // no live handle (a crash between spawn and registration)
  const handles2 = await listResources(storage)
  const trackedWinids = new Set(
    handles2.filter((h) => h.kind === "window" && h.state === "live").map((h) => h.winid ?? ""),
  )
  for (const prefix of MONITOR_TITLE_PREFIXES) {
    for (const winid of findClientsByTitle(prefix)) {
      if (trackedWinids.has(winid)) continue
      handles2.push(
        makeDescriptor({
          kind: "window",
          component: "fleet-monitor",
          winid,
          pid: clientPid(winid),
          description: `adopted control panel window ${winid} (crash recovery)`,
        }),
      )
      result.adopted.push(winid)
      mutated = true
    }
  }
  for (const winid of findClientsByTitle(CONSOLE_TITLE_PREFIX)) {
    if (trackedWinids.has(winid)) continue
    const title = clientTitle(winid) ?? ""
    const node = title.replace(`${CONSOLE_TITLE_PREFIX} `, "") || "unknown"
    handles2.push(
      makeDescriptor({
        kind: "window",
        component: "fleet-consoles",
        winid,
        pid: clientPid(winid),
        description: `adopted console ${node} ${winid} (crash recovery)`,
      }),
    )
    result.adopted.push(winid)
    mutated = true
  }

  if (mutated) await saveResources(storage, handles2)
  // the legacy registration files are superseded by the registry: once a
  // registry write has happened, clear them so stale records can't spawn
  // phantom companions
  if (handles2.length > 0) clearLegacyRegistrationFiles()
  return result
}

/**
 * The dependency cascade: every LIVE handle whose `dependsOn` owner is no
 * longer live is deallocated THROUGH ITS OWN HANDLER and marked closed
 * (detail: "owner deallocated"). Recurses — dismissing the panel cascades
 * to the consoles; dismissing the workspace cascades to everything.
 */
export async function cascadeDeadOwners(storage: JsonStorage): Promise<CleanupReport[]> {
  const handles = await listResources(storage)
  const report: CleanupReport[] = []
  // iterate to a fixed point (a cascade can orphan the next tier)
  for (let pass = 0; pass < 4; pass++) {
    const dead = new Set(
      handles.filter((h) => h.state !== "live").map((h) => h.id),
    )
    const orphans = handles.filter(
      (h) => h.state === "live" && (h.dependsOn ?? []).some((dep) => dead.has(dep)),
    )
    if (orphans.length === 0) break
    const ownerReport = await runCleanup(orphans)
    report.push(...ownerReport)
    for (const handle of orphans) {
      handle.state = handle.state === "live" ? "closed" : handle.state
      if (handle.lastCleanup?.detail && !handle.lastCleanup.detail.includes("owner")) {
        handle.lastCleanup = {
          ...handle.lastCleanup,
          detail: `owner deallocated — ${handle.lastCleanup.detail}`,
        }
      }
    }
    await saveResources(storage, handles)
  }
  return report
}

/** The live handle of a component (single expected instance). */
export async function findLiveByComponent(storage: JsonStorage, component: string): Promise<ResourceDescriptor | null> {
  const handles = await listResources(storage)
  return handles.find((h) => h.component === component && h.state === "live") ?? null
}

function fileExists(path: string): boolean {
  try {
    return require("node:fs").existsSync(path)
  } catch {
    return false
  }
}

/** The cleanup report shape re-exported for callers composing teardowns. */
export type { CleanupReport }
