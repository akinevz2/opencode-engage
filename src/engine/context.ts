import type { EngageConfig } from "../config"
import { countTokens, modelWindow, type ChatMessage } from "../node/api"
import type { EngageState } from "../infra/state"

export type ContextStrategy = "frontload" | "budget"

export interface PayloadMeta {
  strategy: ContextStrategy
  coreTokens: number | null
  finalTokens: number | null
  deferred: string[]
  injected: string[]
}

/** Relevance of a source to the task: shared tokens between task text and path. */
export function scoreSource(taskText: string, path: string): number {
  const words = new Set(
    String(taskText).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2),
  )
  const pathWords = String(path).toLowerCase().split(/[^a-z0-9]+/)
  let score = 0
  for (const word of pathWords) {
    if (words.has(word)) score += 2
  }
  return score
}

export interface Source {
  path: string
  snippet: string
}

export function rankSources(taskText: string, sources: Source[]): Source[] {
  return [...sources]
    .map((s) => ({ ...s, score: scoreSource(taskText, s.path) }))
    .sort((a, b) => b.score - a.score)
    .map(({ path, snippet }) => ({ path, snippet }))
}

function trim(content: string, cap = 1500): string {
  return String(content).slice(0, cap)
}

const INLINE_THREAD = 2
const INLINE_SOURCES = 10
const SNIPPET_CORE = 1200

export interface TaskPayloadInput {
  task: string
  workdir: string
  sources: Source[]
}

/**
 * Budget-gated task context: a minimal core (implementer system + operator
 * constraints, the last two thread exchanges, the task, the most relevant
 * sources), then optional blocks — older thread exchanges, remaining sources,
 * deeper snippets — are injected ONLY while the real tokenizer count stays
 * under the serving-window budget. Context arrives as it is needed.
 */
export async function buildTaskMessages(
  config: EngageConfig,
  state: EngageState,
  input: TaskPayloadInput,
  opts: {
    strategy: ContextStrategy
    systemContent: string
    measure?: (messages: ChatMessage[]) => Promise<number | null>
    budgetFraction?: number
    outputBuffer?: number
    windowTokens?: number
  },
): Promise<{ messages: ChatMessage[]; meta: PayloadMeta }> {
  const measure = opts.measure ?? ((messages) => countTokens(config.minifridge, state.active, messages))
  const budgetFraction = opts.budgetFraction ?? 0.8
  const outputBuffer = opts.outputBuffer ?? 3500
  const taskText = `${input.task} ${input.workdir}`
  const ranked = rankSources(taskText, input.sources)
  const deferred: string[] = []
  const injected: string[] = []

  const coreSources = ranked.slice(0, INLINE_SOURCES).map((s) => ({
    path: s.path,
    snippet: trim(s.snippet, SNIPPET_CORE),
  }))
  const coreThread = state.thread.slice(-INLINE_THREAD).map((m) => ({ role: m.role, content: trim(m.content) }))
  const core: ChatMessage[] = [
    { role: "system", content: opts.systemContent },
    ...coreThread,
    { role: "user", content: JSON.stringify({ task: input.task, workdir: input.workdir, sources: coreSources }) },
  ]

  if (opts.strategy === "frontload") {
    const messages: ChatMessage[] = [
      { role: "system", content: opts.systemContent },
      ...state.thread.map((m) => ({ role: m.role, content: trim(m.content, 4000) })),
      { role: "user", content: JSON.stringify({ task: input.task, workdir: input.workdir, sources: ranked.slice(0, 24).map((s) => ({ path: s.path, snippet: trim(s.snippet, SNIPPET_CORE) })) }) },
    ]
    return { messages, meta: { strategy: "frontload", coreTokens: null, finalTokens: await measure(messages), deferred, injected: ["full thread", "sources 24"] } }
  }

  const coreTokens = await measure(core)
  injected.push(`thread last ${coreThread.length}`, `sources ${coreSources.length}x${SNIPPET_CORE}`)

  const windowTokens =
    opts.windowTokens ?? (await modelWindow(config.minifridge, state.active))?.contextLength ?? config.maxSeqLength
  const promptBudget = Math.round(windowTokens * budgetFraction) - outputBuffer
  const messages: ChatMessage[] = [...core]

  const fits = async (candidate: ChatMessage[]): Promise<boolean> => {
    const t = await measure(candidate)
    return t == null ? false : t <= promptBudget
  }

  // older thread exchanges, two at a time
  const backlog = state.thread.slice(0, Math.max(0, state.thread.length - INLINE_THREAD))
  for (let i = backlog.length - 2; i >= 0; i -= 2) {
    const chunk = backlog.slice(Math.max(0, i), i + 2).map((m) => ({ role: m.role, content: trim(m.content) }))
    const candidate: ChatMessage[] = [messages[0], ...chunk, ...messages.slice(1)]
    if (await fits(candidate)) {
      messages.splice(1, 0, ...chunk)
      injected.push(`thread +${chunk.length}`)
    } else {
      deferred.push(`thread x${chunk.length}`)
      break
    }
  }

  // remaining sources, four at a time
  const remaining = ranked.slice(INLINE_SOURCES)
  for (let i = 0; i < remaining.length; i += 4) {
    const chunk = remaining.slice(i, i + 4).map((s) => ({ path: s.path, snippet: trim(s.snippet, SNIPPET_CORE) }))
    const current = currentSources(messages)
    const candidate: ChatMessage[] = [
      ...messages.slice(0, -1),
      { role: "user", content: JSON.stringify({ task: input.task, workdir: input.workdir, sources: [...current, ...chunk] }) },
    ]
    if (await fits(candidate)) {
      messages[messages.length - 1] = candidate[candidate.length - 1]
      injected.push(`sources +${chunk.length}`)
    } else {
      deferred.push(`sources x${chunk.length}`)
      break
    }
  }

  // deepen core-source snippets if the window still allows
  const deepSources = currentSources(messages).map((s) => {
    const full = ranked.find((r) => r.path === s.path)
    return full && ranked.indexOf(full) < INLINE_SOURCES
      ? { ...s, snippet: trim(full.snippet, 2500) }
      : s
  })
  const deepMessages: ChatMessage[] = [
    ...messages.slice(0, -1),
    { role: "user", content: JSON.stringify({ task: input.task, workdir: input.workdir, sources: deepSources }) },
  ]
  if (await fits(deepMessages)) {
    messages[messages.length - 1] = deepMessages[deepMessages.length - 1]
    injected.push("snippets 2500")
  } else {
    deferred.push("snippets 2500")
  }

  const finalTokens = await measure(messages)
  return { messages, meta: { strategy: "budget", coreTokens, finalTokens, deferred, injected } }
}

function currentSources(messages: ChatMessage[]): Source[] {
  try {
    return JSON.parse(messages[messages.length - 1].content).sources ?? []
  } catch {
    return []
  }
}

/** Kept for API-oriented flows; observations are just sources with a bundle wrapper. */
