import type { Plan } from "./governor"
import type { ImplementerOutput, ReviewOutput } from "./prompts"
import type { UsageRecord } from "./unsloth"

export type ProposalStatus = "proposed" | "approved" | "executed" | "rejected"

export interface ProposalMeta {
  id: string
  ts: string
  target: string
  title: string
  implementer: string
  requiresUi: boolean
  compaction: string
  status: ProposalStatus
}

export interface Proposal extends ProposalMeta {
  plan: Plan
  implementation: ImplementerOutput
  review: ReviewOutput
  govern: { ctx: number; budget: number; used: number | null; acted: string }
}

export interface TandemState {
  rotation: string[]
  active: string
  stats: Record<string, { recent: number[]; fails: number; oks: number }>
  proposals: ProposalMeta[]
  thread: { role: "system" | "user" | "assistant"; content: string }[]
  summary: string
  log: string[]
  operatorNotes: string[]
  usage: UsageRecord[]
  brief: { goal: string; systems: string[]; constraints: string[] } | null
  steering: { ts: string; directive: string }[]
  feedback: { ts: string; feature: string; note: string }[]
  spec: { invariants: string[] }
  sessionId?: string
}

export interface JsonStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export const STATE_KEY = "state"
export const PROPOSAL_PREFIX = "proposals/"
export const LOCK_KEY = "lock"

export function emptyState(): TandemState {
  return {
    rotation: [], active: "", stats: {}, proposals: [], thread: [], summary: "", log: [],
    operatorNotes: [], brief: null, steering: [], feedback: [], spec: { invariants: [] }, usage: [],
  }
}

export async function loadState(storage: JsonStorage): Promise<TandemState> {
  const raw = await storage.get(STATE_KEY)
  return raw && typeof raw === "object" ? (raw as TandemState) : emptyState()
}

export async function saveState(storage: JsonStorage, state: TandemState): Promise<void> {
  await storage.set(STATE_KEY, state)
}

export async function saveProposal(storage: JsonStorage, proposal: Proposal): Promise<void> {
  await storage.set(PROPOSAL_PREFIX + proposal.id, proposal)
}

export async function getProposal(storage: JsonStorage, id: string): Promise<Proposal | undefined> {
  const raw = await storage.get(PROPOSAL_PREFIX + id)
  return raw && typeof raw === "object" ? (raw as Proposal) : undefined
}

export async function markProposal(
  storage: JsonStorage,
  state: TandemState,
  id: string,
  status: ProposalStatus,
): Promise<boolean> {
  const proposal = await getProposal(storage, id)
  if (!proposal) return false
  proposal.status = status
  await saveProposal(storage, proposal)
  const meta = state.proposals.find((p) => p.id === id)
  if (meta) meta.status = status
  await saveState(storage, state)
  return true
}

export function log(state: TandemState, line: string): void {
  state.log.push(`${new Date().toISOString()} ${line}`)
  if (state.log.length > 50) state.log = state.log.slice(-50)
}

/** Fresh state merged with the config's rotation (recovers from option changes). */
export function normalize(state: TandemState, rotation: string[], threadLimit: number): TandemState {
  if (!Array.isArray(state.rotation) || state.rotation.length === 0) state.rotation = rotation
  if (!rotation.includes(state.active)) state.active = rotation[0]
  if (!Array.isArray(state.thread)) state.thread = []
  if (state.thread.length > threadLimit) state.thread = state.thread.slice(-threadLimit)
  if (!Array.isArray(state.proposals)) state.proposals = []
  if (typeof state.summary !== "string") state.summary = ""
  if (!state.stats || typeof state.stats !== "object") state.stats = {}
  if (!Array.isArray(state.log)) state.log = []
  if (!Array.isArray(state.operatorNotes)) state.operatorNotes = []
  if (state.brief === undefined) state.brief = null
  if (!Array.isArray(state.steering)) state.steering = []
  if (!Array.isArray(state.feedback)) state.feedback = []
  if (!state.spec || !Array.isArray(state.spec.invariants)) state.spec = { invariants: [] }
  if (!Array.isArray(state.usage)) state.usage = []
  return state
}
