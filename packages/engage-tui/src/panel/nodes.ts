/** The fleet: the configured inference nodes, their live connection/load/
 * resource status polled over the Unsloth/OpenAI-compatible HTTP surface,
 * and the hlwm clients hosting each node's `opencode mini` instance.
 *
 * Registry reads open a FRESH readonly SQLite handle per call — the plugin's
 * stale long-lived handle is exactly the bug this avoids. */
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { execFileSync, spawn as nodeSpawn } from "node:child_process"
import { resolveToken, readStoredConfig, type MachineConfig } from "../../../../src/node/machines"
import { clientAlive } from "./hlwm"

const STATE_DIR = () =>
  process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`

/** A machine entry as persisted by the configure flow, plus the optional
 * opencode binding: `miniModel` is the `provider/model` reference the
 * node's `opencode mini` instance launches with (requires the node to be
 * registered as an opencode provider; when absent the instance launches
 * unbound). */
export interface FleetMachine extends MachineConfig {
  miniModel?: string
  /** The operator's runtime role assignment (the static role list — never
   * VRAM-derived). */
  assignedRole?: string
  assignedModel?: string
}

export interface NodeStatus {
  reachable: boolean
  latencyMs: number | null
  modelCount: number
  loadedModels: string[]
  inferenceState: string | null
  gpuName: string | null
  vramTotalGb: number | null
  vramUsedGb: number | null
  error: string | null
  polledAt: string | null
}

/** Stable per-node key: `address:port`. */
export function nodeKey(machine: FleetMachine): string {
  return `${machine.address}:${machine.port}`
}


const emptyStatus = (): NodeStatus => ({
  reachable: false,
  latencyMs: null,
  modelCount: 0,
  loadedModels: [],
  inferenceState: null,
  gpuName: null,
  vramTotalGb: null,
  vramUsedGb: null,
  error: null,
  polledAt: null,
})

async function getJson(url: string, token: string, timeoutMs = 4000): Promise<unknown | null> {
  try {
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return (await res.json()) as unknown
  } catch {
    return null
  }
}

/** One poll round for a node: connection (/v1/models), load
 * (/api/inference/status + /api/inference/loaded-models) and resources
 * (/api/system/gpu-visibility). Every endpoint is optional — whatever the
 * serving build exposes fills the card, the rest renders as "—". */
export async function pollNode(machine: FleetMachine): Promise<NodeStatus> {
  const base = `http://${machine.address}:${machine.port}`
  const token = resolveToken(machine.token)
  const status = emptyStatus()
  const started = Date.now()
  status.polledAt = new Date().toISOString()

  const models = (await getJson(`${base}/v1/models`, token)) as
    | { data?: { id: string }[] }
    | null
  if (models) {
    status.reachable = true
    status.latencyMs = Date.now() - started
    status.modelCount = Array.isArray(models.data) ? models.data.length : 0
  } else {
    status.error = "unreachable"
    return status
  }

  const loaded = (await getJson(`${base}/api/inference/loaded-models`, token)) as
    | { models?: unknown[] }
    | unknown[]
    | null
  if (Array.isArray(loaded)) status.loadedModels = loaded.map(String)
  else if (loaded && Array.isArray((loaded as { models?: unknown[] }).models))
    status.loadedModels = (loaded as { models: unknown[] }).models.map(String)

  const inf = (await getJson(`${base}/api/inference/status`, token)) as
    | { state?: unknown; status?: unknown }
    | null
  if (inf) {
    const raw = inf.state ?? inf.status
    status.inferenceState = raw == null ? null : String(raw)
  }

  const gpus = (await getJson(`${base}/api/system/gpu-visibility`, token)) as
    | { devices?: { name?: string; memory_total_gb?: number; memory_used_gb?: number }[] }
    | null
  if (gpus?.devices?.length) {
    status.gpuName = gpus.devices
      .map((d) => d.name ?? "")
      .filter(Boolean)
      .join(", ")
    const total = gpus.devices.reduce((n, d) => n + (d.memory_total_gb ?? 0), 0)
    const used = gpus.devices.reduce((n, d) => n + (d.memory_used_gb ?? 0), 0)
    if (total > 0) status.vramTotalGb = Math.round(total * 100) / 100
    if (used > 0) status.vramUsedGb = Math.round(used * 100) / 100
  }

  return status
}


// ---- the engage socket client (snapshot + live updates; no files) ----

export interface MiniWindow {
  winid: string
  pid: number
  model: string | null
  title?: string
}

export interface FleetRecord {
  [nodeKey: string]: MiniWindow
}

export interface MainsRecord {
  [winid: string]: { sessionID?: string; lastFocusedAt?: string }
}

export interface LayoutState {
  dirty: boolean
  since: string
}

export interface NodeStatusLive {
  reachable: boolean
  latencyMs: number | null
  modelCount: number
  loadedCount: number
}

export interface EngageLiveState {
  consoles: FleetRecord
  mains: MainsRecord
  layout: LayoutState
  connected: boolean
  statuses: Record<string, NodeStatusLive>
  focusedWinid: string | null
}

const live: EngageLiveState = {
  consoles: {},
  mains: {},
  layout: { dirty: true, since: new Date().toISOString() },
  connected: false,
  statuses: {},
  focusedWinid: null,
}

type Listener = (kind?: string) => void
const listeners: Listener[] = []

export function subscribeLive(fn: Listener): void {
  listeners.push(fn)
}

function apply(message: Record<string, unknown>): void {
  // validate-before-prune: an entry whose hlwm client no longer exists is
  // dropped BEFORE it reaches the cache — the render never touches a dead
  // winid, and the prune is silent data hygiene, not an error path
  const validWinid = (winid: unknown): boolean =>
    typeof winid === "string" && winid.startsWith("0x") && clientAlive(winid)
  const pruneConsoles = (raw: unknown): FleetRecord => {
    const out: FleetRecord = {}
    for (const [node, entry] of Object.entries((raw ?? {}) as FleetRecord)) {
      if (validWinid(entry?.winid)) out[node] = entry
    }
    return out
  }
  const pruneMains = (raw: unknown): MainsRecord => {
    const out: MainsRecord = {}
    for (const [winid, entry] of Object.entries((raw ?? {}) as MainsRecord)) {
      if (validWinid(winid)) out[winid] = entry
    }
    return out
  }
  if (message.kind === "snapshot" || message.kind === "consoles") {
    if (message.consoles) live.consoles = pruneConsoles(message.consoles)
  }
  if (message.kind === "snapshot" || message.kind === "mains") {
    if (message.mains) live.mains = pruneMains(message.mains)
  }
  if (message.kind === "snapshot" || message.kind === "layout") {
    if (message.layout) live.layout = message.layout as LayoutState
  }
  if (message.kind === "snapshot" || message.kind === "status") {
    if (message.statuses) live.statuses = message.statuses as Record<string, NodeStatusLive>
  }
  if (message.kind === "focus") {
    live.focusedWinid = typeof message.winid === "string" ? message.winid : null
  }
  // the STORE changed — the listeners re-read it (the store, not IPC)
  for (const fn of listeners) fn(message.kind as string)
}

/** Connects to the engage daemon's named socket. One connection per call;
 * the daemon pushes snapshot + updates. Reconnect happens on demand ([r] /
 * focus), never on a timer. */
export async function connectEngageSocket(): Promise<boolean> {
  try {
    const socketPath = join(STATE_DIR(), "ipc", "engage.sock")
    await Bun.connect({
      unix: socketPath,
      socket: {
        data(_socket, chunk) {
          for (const line of chunk.toString("utf8").split("\n")) {
            if (!line.trim()) continue
            try { apply(JSON.parse(line) as Record<string, unknown>) } catch { /* partial line */ }
          }
        },
        close() {
          live.connected = false
          for (const fn of listeners) fn()
        },
        error() {
          live.connected = false
        },
      },
    })
    live.connected = true
    for (const fn of listeners) fn()
    return true
  } catch {
    live.connected = false
    for (const fn of listeners) fn()
    return false
  }
}

export function liveState(): EngageLiveState {
  return live
}

export function readMachines(): FleetMachine[] {
  try {
    const stored = readStoredConfig(join(STATE_DIR(), "engage.db"))
    if (!stored?.machines?.length) return []
    const assignments = stored.assignments ?? {}
    return stored.machines.map((machine) => {
      const key = `${machine.address}:${machine.port}`
      const assigned = assignments[key]
      return {
        ...machine,
        assignedRole: assigned?.role,
        assignedModel: assigned?.model,
      }
    })
  } catch (e) {
    // fail loud: a silent [] here renders an empty fleet with no reason
    try {
      process.stderr.write(`engage control panel: readMachines failed: ${(e as Error).message}\n`)
    } catch {
      /* no stderr (alt-screen) */
    }
    return []
  }
}
