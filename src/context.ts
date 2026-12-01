import type { TandemConfig } from "./config"
import { countTokens, modelWindow, type ChatMessage } from "./unsloth"
import type { Plan } from "./governor"
import type { ReconBundle } from "./recon"
import type { TandemState } from "./state"

export type ContextStrategy = "frontload" | "budget"

export interface PayloadMeta {
  strategy: ContextStrategy
  coreTokens: number | null
  finalTokens: number | null
  deferred: string[]
  injected: string[]
}

/**
 * Relevance of an observation to the task: shared tokens between the plan text
 * and the observation path (length > 2 to skip noise).
 */
export function scoreObservation(planText: string, path: string): number {
  const words = new Set(
    String(planText).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2),
  )
  const pathWords = String(path).toLowerCase().split(/[^a-z0-9]+/)
  let score = 0
  for (const word of pathWords) {
    if (words.has(word)) score += 2
  }
  return score
}

export function rankObservations(
  planText: string,
  bundles: ReconBundle[],
): { path: string; status: number; snippet: string }[] {
  const ranked: { path: string; status: number; snippet: string; score: number }[] = []
  for (const bundle of bundles) {
    for (const observation of bundle.observations) {
      ranked.push({ ...observation, score: scoreObservation(planText, observation.path) })
    }
  }
  ranked.sort((a, b) => b.score - a.score)
  return ranked
}

function trimThread(content: string, cap = 1500): string {
  return String(content).slice(0, cap)
}

const INLINE_THREAD = 2 // core payload keeps only the last two exchanges
const INLINE_OBSERVATIONS = 8
const SNIPPET_CORE = 500

/**
 * Builds the implementer messages.
 *
 * frontload: everything at once (thread up to the state cap, top observations,
 *            full 500-char snippets) — the pre-feature behavior.
 * budget:    a minimal core (summary, last INLINE_THREAD exchanges, plan, the
 *            most relevant observations), then optional blocks are added only
 *            while the REAL tokenizer count stays under the serving budget —
 *            context is augmented as it is needed, not initialised up front.
 */
export async function buildImplementerMessages(
  config: TandemConfig,
  state: TandemState,
  plan: Plan,
  bundles: ReconBundle[],
  opts: {
    strategy: ContextStrategy
    measure?: (messages: ChatMessage[]) => Promise<number | null>
    budgetFraction?: number
    outputBuffer?: number
    /** Fixed window basis (tests/bench); live runs auto-detect from the model. */
    windowTokens?: number
  },
): Promise<{ messages: ChatMessage[]; meta: PayloadMeta }> {
  const measure = opts.measure ?? ((messages) => countTokens(config, state.active, messages))
  const budgetFraction = opts.budgetFraction ?? 0.8
  const outputBuffer = opts.outputBuffer ?? 3500
  const planText = JSON.stringify(plan)
  const systemContent = IMPLEMENTER_CONTENT(state)
  const ranked = rankObservations(planText, bundles)
  const deferred: string[] = []
  const injected: string[] = []

  if (opts.strategy === "frontload") {
    const messages: ChatMessage[] = [
      { role: "system", content: systemContent },
      ...state.thread,
      { role: "user", content: JSON.stringify({ plan, observations: ranked.slice(0, 12).map((o) => ({ path: o.path, status: o.status, snippet: o.snippet.slice(0, SNIPPET_CORE) })) }) },
    ]
    return { messages, meta: { strategy: "frontload", coreTokens: null, finalTokens: await measure(messages), deferred, injected: ["full thread", "observations 12x500"] } }
  }

  // ---- core payload: as small as viable ----
  const coreObservations = ranked.slice(0, INLINE_OBSERVATIONS).map((o) => ({
    path: o.path,
    status: o.status,
    snippet: o.snippet.slice(0, SNIPPET_CORE),
  }))
  const coreThread = state.thread.slice(-INLINE_THREAD).map((m) => ({ role: m.role, content: trimThread(m.content) }))
  const core: ChatMessage[] = [
    { role: "system", content: systemContent },
    ...coreThread,
    { role: "user", content: JSON.stringify({ plan, observations: coreObservations }) },
  ]
  const coreTokens = await measure(core)
  injected.push(`thread last ${coreThread.length}`, `observations ${coreObservations.length}x${SNIPPET_CORE}`)

  // ---- budget-gated augmentation: add blocks while the window allows ----
  const windowTokens =
    opts.windowTokens ?? (await modelWindow(config, state.active))?.contextLength ?? config.maxSeqLength
  const promptBudget = Math.round(windowTokens * budgetFraction) - outputBuffer
  const messages: ChatMessage[] = [...core]
  let tokens = coreTokens
  void tokens

  const fits = async (candidate: ChatMessage[]): Promise<boolean> => {
    const t = await measure(candidate)
    return t == null ? false : t <= promptBudget
  }

  // older thread exchanges, two at a time, oldest-first from the cut point
  const backlog = state.thread.slice(0, Math.max(0, state.thread.length - INLINE_THREAD))
  for (let i = backlog.length - 2; i >= 0; i -= 2) {
    const chunk = backlog.slice(Math.max(0, i), i + 2).map((m) => ({ role: m.role, content: trimThread(m.content) }))
    const candidate = [messages[0], ...chunk, ...messages.slice(1)]
    if (await fits(candidate)) {
      messages.splice(1, 0, ...chunk)
      injected.push(`thread +${chunk.length}`)
    } else {
      deferred.push(`thread x${chunk.length}`)
      break
    }
  }

  // remaining observations, four at a time
  const remaining = ranked.slice(INLINE_OBSERVATIONS)
  for (let i = 0; i < remaining.length; i += 4) {
    const chunk = remaining.slice(i, i + 4).map((o) => ({ path: o.path, status: o.status, snippet: o.snippet.slice(0, SNIPPET_CORE) }))
    const candidate = [...messages.slice(0, -1), { role: "user" as const, content: JSON.stringify({ plan, observations: [...currentObservations(messages), ...chunk] }) }]
    if (await fits(candidate)) {
      messages[messages.length - 1] = candidate[candidate.length - 1]
      injected.push(`observations +${chunk.length}`)
    } else {
      deferred.push(`observations x${chunk.length}`)
      break
    }
  }

  // deepen snippets for the top observations if the window still allows,
  // preserving every observation already injected
  const deepObservations = currentObservations(messages).map((o) => {
    const full = ranked.find((r) => r.path === o.path)
    return full && ranked.indexOf(full) < INLINE_OBSERVATIONS
      ? { ...o, snippet: full.snippet.slice(0, 1500) }
      : o
  })
  const deepMessages: ChatMessage[] = [...messages.slice(0, -1), {
    role: "user",
    content: JSON.stringify({ plan, observations: deepObservations }),
  }]
  if (await fits(deepMessages)) {
    messages[messages.length - 1] = deepMessages[deepMessages.length - 1]
    injected.push("snippets 1500")
  } else {
    deferred.push("snippets 1500")
  }

  const finalTokens = await measure(messages)
  return { messages, meta: { strategy: "budget", coreTokens, finalTokens, deferred, injected } }
}

function currentObservations(messages: ChatMessage[]): { path: string; status: number; snippet: string }[] {
  try {
    const last = messages[messages.length - 1]
    return JSON.parse(last.content).observations ?? []
  } catch {
    return []
  }
}


function IMPLEMENTER_CONTENT(state: TandemState): string {
  return state.summary
    ? `You are the IMPLEMENTER for a hardening/development pipeline that configures systems through their HTTP API. Ground every operation in the observation bundle. Summary of earlier work:\n${state.summary}`
    : "You are the IMPLEMENTER for a hardening/development pipeline that configures systems through their HTTP API. Ground every operation in the observation bundle."
}
