import type { UsageRecord } from "./unsloth"
import type { TaskMeta } from "./tasks"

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
  project: { name: string; tag: string; startedAt: string; winid?: string } | null
  sessionId?: string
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
    project: null,
  }
}

export async function loadState(storage: JsonStorage): Promise<EngageState> {
  const raw = await storage.get(STATE_KEY)
  return raw && typeof raw === "object" ? (raw as EngageState) : emptyState()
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
  return state
}
