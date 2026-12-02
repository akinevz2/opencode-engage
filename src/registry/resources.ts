/** The plugin's resource registry: EVERY window, workspace tag, and IPC
 * channel the plugin creates is registered as a handle, and each owning
 * subcomponent contributes its own cleanup handler. close_workspace is the
 * COMPOSITION of those handlers — nothing else tears a resource down.
 *
 * Descriptors are serializable (they persist in EngageState); the handlers
 * live in the code-side table keyed by component. Handlers are idempotent:
 * running one on a dead resource reports "already gone", never fails. */

export type ResourceKind = "window" | "workspace" | "ipc" | "watchdog"

/** A registered resource. `payload` carries the kind-specific identity:
 * window → winid/pid, workspace → tag, ipc → path/channel, watchdog → pid. */
export interface ResourceDescriptor {
  /** Stable id: `<kind>:<component>:<identity>`. */
  id: string
  kind: ResourceKind
  /** The owning subcomponent ("fleet-consoles", "fleet-monitor",
   * "project-tag", "ipc-<channel>", "panel-watchdog"). */
  component: string
  description: string
  registeredAt: string
  winid?: string
  pid?: number
  tag?: string
  /** ipc handles: the named socket path + channel name. */
  path?: string
  channel?: string
  /** The dependency pattern: ids of handles this resource DEPENDS ON. When
   * an owner is deallocated (or dies), the dependents cascade-close through
   * their own handlers — dismissal is automatic, never manual bookkeeping. */
  dependsOn?: string[]
  state: "live" | "closed" | "failed"
  lastCleanup?: { ts: string; detail: string; ok: boolean }
}

/** What a cleanup handler returns: what it did, whether the resource is
 * verifiably released. */
export interface CleanupResult {
  ok: boolean
  detail: string
}

export type CleanupHandler = (descriptor: ResourceDescriptor) => Promise<CleanupResult> | CleanupResult

/** The code-side handler table: one handler per component. */
const handlers = new Map<string, CleanupHandler>()

/** Registers (or replaces) a component's cleanup handler. */
export function registerCleanupHandler(component: string, handler: CleanupHandler): void {
  handlers.set(component, handler)
}

export function hasCleanupHandler(component: string): boolean {
  return handlers.has(component)
}

/** Builds a descriptor with a canonical id. */
export function makeDescriptor(
  input: Omit<ResourceDescriptor, "id" | "registeredAt" | "state"> &
    Partial<Pick<ResourceDescriptor, "id" | "registeredAt" | "state">>,
): ResourceDescriptor {
  const identity =
    input.winid ?? input.tag ?? input.path ?? input.channel ?? input.pid ?? "anonymous"
  return {
    id: input.id ?? `${input.kind}:${input.component}:${identity}`,
    kind: input.kind,
    component: input.component,
    description: input.description,
    registeredAt: input.registeredAt ?? new Date().toISOString(),
    winid: input.winid,
    pid: input.pid,
    tag: input.tag,
    path: input.path,
    channel: input.channel,
    dependsOn: input.dependsOn,
    state: input.state ?? "live",
  }
}

export interface CleanupReport {
  id: string
  component: string
  kind: ResourceKind
  ok: boolean
  detail: string
}

/** Runs the cleanup handlers for the given descriptors (live ones first,
 * windows before workspaces before ipc unless already ordered by the
 * caller). Marks each descriptor closed/failed and returns the report. */
export async function runCleanup(
  descriptors: ResourceDescriptor[],
  opts: { only?: ResourceKind[] } = {},
): Promise<CleanupReport[]> {
  const order: ResourceKind[] = ["window", "workspace", "ipc"]
  const sorted = [...descriptors].sort(
    (a, b) => order.indexOf(a.kind) - order.indexOf(b.kind),
  )
  const report: CleanupReport[] = []
  for (const descriptor of sorted) {
    if (opts.only && !opts.only.includes(descriptor.kind)) continue
    if (descriptor.state === "closed") {
      report.push({ id: descriptor.id, component: descriptor.component, kind: descriptor.kind, ok: true, detail: "already closed" })
      continue
    }
    const handler = handlers.get(descriptor.component)
    if (!handler) {
      report.push({ id: descriptor.id, component: descriptor.component, kind: descriptor.kind, ok: false, detail: `no cleanup handler registered for component "${descriptor.component}"` })
      descriptor.state = "failed"
      descriptor.lastCleanup = { ts: new Date().toISOString(), detail: "no handler", ok: false }
      continue
    }
    try {
      const result = await handler(descriptor)
      descriptor.state = result.ok ? "closed" : "failed"
      descriptor.lastCleanup = { ts: new Date().toISOString(), detail: result.detail, ok: result.ok }
      report.push({ id: descriptor.id, component: descriptor.component, kind: descriptor.kind, ok: result.ok, detail: result.detail })
    } catch (e) {
      const detail = `handler threw: ${(e as Error).message}`
      descriptor.state = "failed"
      descriptor.lastCleanup = { ts: new Date().toISOString(), detail, ok: false }
      report.push({ id: descriptor.id, component: descriptor.component, kind: descriptor.kind, ok: false, detail })
    }
  }
  return report
}
