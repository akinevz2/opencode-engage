import type { UsageRecord } from "../node/api"
import type { TaskMeta } from "../engine/tasks"
import { emptyFleetState, type FleetState, type QueuedJob } from "../fleet"

export interface EngageState {
  rotation: string[]
  active: string
  stats: Record<string, { recent: number[]; fails: number; oks: number }>
  tasks: TaskMeta[]
  thread: { role: "system" | "user" | "assistant"; content: string }[]
  summary: string
  log: string[]
  operatorNotes: string[]
  usage: UsageRecord[]
  brief: { goal: string; systems: string[]; constraints: string[] } | null
  steering: { ts: string; directive: string }[]
  feedback: { ts: string; feature: string; note: string }[]
  spec: { invariants: string[] }
  sessionAgentWinid?: string
  project: { name: string; tag: string; startedAt: string; winid?: string; workdir?: string } | null
  sessionId?: string
  /** The runtime fleet view (windows + assignments + votes). The DURABLE
   * handle registry lives separately, under its own SQLite kv key. */
  fleet: FleetState
  /** The independent-job queue: submitted by a session, executed when the
   * session's agents are idle AND the required node (if any) is reachable —
   * entries block until then. */
  queue: QueuedJob[]
}

export interface JsonStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export const STATE_KEY = "state"
export const LOCK_KEY = "lock"

export function emptyState(): EngageState {
  return {
    rotation: [], active: "", stats: {}, tasks: [], thread: [], summary: "", log: [],
    operatorNotes: [], usage: [], brief: null, steering: [], feedback: [], spec: { invariants: [] },
    project: null, fleet: emptyFleetState(), queue: [],
  }
}

export async function loadState(storage: JsonStorage): Promise<EngageState> {
  const raw = await storage.get(STATE_KEY)
  const state = raw && typeof raw === "object" ? (raw as EngageState) : emptyState()
  // the fleet view normalizes on EVERY load: the daemon and the CLI read the
  // state WITHOUT the rotation wrapper — an old stored shape (no mains, no
  // availability) must never surface as undefined there
  return normalizeFleet(state)
}

/** Repairs the fleet view's collections in place (idempotent). */
export function normalizeFleet(state: EngageState): EngageState {
  if (!state.fleet || typeof state.fleet !== "object") state.fleet = emptyFleetState()
  if (!state.fleet.consoles || typeof state.fleet.consoles !== "object") state.fleet.consoles = {}
  if (!state.fleet.assignments || typeof state.fleet.assignments !== "object") state.fleet.assignments = {}
  if (!Array.isArray(state.fleet.votes)) state.fleet.votes = []
  if (!state.fleet.availability || typeof state.fleet.availability !== "object") state.fleet.availability = {}
  if (!state.fleet.mains || typeof state.fleet.mains !== "object") state.fleet.mains = {}
  if (!Array.isArray(state.queue)) state.queue = []
  return state
}

export async function saveState(storage: JsonStorage, state: EngageState): Promise<void> {
  await storage.set(STATE_KEY, state)
}

export function log(state: EngageState, line: string): void {
  state.log.push(`${new Date().toISOString()} ${line}`)
  if (state.log.length > 50) state.log = state.log.slice(-50)
}

/** Fresh state merged with the config's rotation (recovers from option changes). */
export function normalize(state: EngageState, rotation: string[], threadLimit: number): EngageState {
  if (!Array.isArray(state.rotation) || state.rotation.length === 0) state.rotation = rotation
  if (!rotation.includes(state.active)) state.active = rotation[0]
  if (!Array.isArray(state.thread)) state.thread = []
  if (state.thread.length > threadLimit) state.thread = state.thread.slice(-threadLimit)
  if (!Array.isArray(state.tasks)) state.tasks = []
  if (typeof state.summary !== "string") state.summary = ""
  if (!state.stats || typeof state.stats !== "object") state.stats = {}
  if (!Array.isArray(state.log)) state.log = []
  if (!Array.isArray(state.operatorNotes)) state.operatorNotes = []
  if (!Array.isArray(state.usage)) state.usage = []
  if (state.brief === undefined) state.brief = null
  if (!Array.isArray(state.steering)) state.steering = []
  if (!Array.isArray(state.feedback)) state.feedback = []
  if (!state.spec || !Array.isArray(state.spec.invariants)) state.spec = { invariants: [] }
  if (state.project === undefined) state.project = null
  return normalizeFleet(state)
}
