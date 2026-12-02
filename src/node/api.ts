import type { Endpoint } from "./machines"

const CHAT_TIMEOUT_MS = 150_000
const META_TIMEOUT_MS = 30_000

type Role = "system" | "user" | "assistant"

export interface ChatMessage {
  role: Role
  content: string
}

function headers(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }
}

export interface UsageRecord {
  model: string
  prompt: number
  completion: number
  ms: number
}

let usageSink: ((usage: UsageRecord) => void) | null = null

export function setUsageSink(sink: ((usage: UsageRecord) => void) | null): void {
  usageSink = sink
}

export async function chat(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  temperature = 0.2,
): Promise<string> {
  const started = Date.now()
  const res = await fetch(`${endpoint.base}/v1/chat/completions`, {
    method: "POST",
    headers: headers(endpoint.key),
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = (await res.json()) as {
    choices?: { message?: { content?: string | null } }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const content = body.choices?.[0]?.message?.content
  if (!content || !content.trim()) throw new Error("empty reply")
  usageSink?.({
    model,
    prompt: body.usage?.prompt_tokens ?? 0,
    completion: body.usage?.completion_tokens ?? 0,
    ms: Date.now() - started,
  })
  return content
}

/**
 * Streaming chat: SSE deltas are forwarded to onDelta as they arrive
 * (content and reasoning separately), the accumulated content is returned.
 */
export async function chatStream(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  onDelta: (delta: { content?: string; reasoning?: string }) => void,
  temperature = 0.2,
): Promise<string> {
  const started = Date.now()
  const res = await fetch(`${endpoint.base}/v1/chat/completions`, {
    method: "POST",
    headers: headers(endpoint.key),
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, stream: true }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let content = ""
  let completionTokens = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      try {
        const chunk = JSON.parse(payload) as {
          choices?: { delta?: { content?: string | null; reasoning_content?: string | null } }[]
          usage?: { completion_tokens?: number }
        }
        const delta = chunk.choices?.[0]?.delta
        if (delta?.reasoning_content) onDelta({ reasoning: delta.reasoning_content })
        if (delta?.content) {
          content += delta.content
          onDelta({ content: delta.content })
        }
        if (chunk.usage?.completion_tokens) completionTokens = chunk.usage.completion_tokens
      } catch {
        /* keep-alive or partial line */
      }
    }
  }
  if (!content.trim()) throw new Error("empty reply")
  usageSink?.({ model, prompt: 0, completion: completionTokens, ms: Date.now() - started })
  return content
}

export function extractJson<T>(text: string): T {
  const source = String(text ?? "")
  const start = source.indexOf("{")
  if (start < 0) throw new Error("no JSON in reply")
  const base = source.slice(start)
  const attempts: string[] = [base]
  const lastBrace = base.lastIndexOf("}")
  if (lastBrace >= 0 && lastBrace < base.length - 1) {
    attempts.unshift(base.slice(0, lastBrace + 1)) // trailing prose candidate first
  }
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt) as T
    } catch {
      /* try the next shape */
    }
  }
  // Tolerate truncation (finish_reason=length): close open containers.
  const closers: string[] = []
  let inString = false
  let escaped = false
  for (const ch of base) {
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"') inString = !inString
    if (inString) continue
    if (ch === "{") closers.push("}")
    else if (ch === "[") closers.push("]")
    else if (ch === "}" || ch === "]") closers.pop()
  }
  const head = base.replace(/,\s*$/, "") + (inString ? '"' : "")
  const closersJoined = closers.reverse().join("")
  try {
    return JSON.parse(head + closersJoined) as T
  } catch {
    // Dangling key (string at head end, no colon/value): null it out.
    return JSON.parse(
      head.replace(/"(?:[^"\\]|\\.)"$/, '$&: null') + closersJoined,
    ) as T
  }
}

export async function chatJson<T>(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  temperature = 0.2,
): Promise<T> {
  return extractJson<T>(await chat(endpoint, model, messages, maxTokens, temperature))
}

/** Real tokenizer counts from the Unsloth API; null when the probe fails. */
export async function countTokens(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
): Promise<number | null> {
  try {
    const res = await fetch(`${endpoint.base}/v1/chat/count_tokens`, {
      method: "POST",
      headers: headers(endpoint.key),
      body: JSON.stringify({ model, messages }),
      signal: AbortSignal.timeout(META_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { input_tokens?: number }
    return body.input_tokens ?? null
  } catch {
    return null
  }
}

export interface ModelWindowInfo {
  contextLength: number
  loaded: boolean
}

/** Serving window (not the native one) — this is what the governor must budget against. */
export async function modelWindow(
  endpoint: Endpoint,
  model: string,
): Promise<ModelWindowInfo | null> {
  try {
    const res = await fetch(
      `${endpoint.base}/v1/models/${encodeURIComponent(model)}`,
      { headers: headers(endpoint.key), signal: AbortSignal.timeout(META_TIMEOUT_MS) },
    )
    if (!res.ok) return null
    const body = (await res.json()) as {
      context_length?: number
      loaded?: boolean
    }
    if (!body.context_length) return null
    return { contextLength: body.context_length, loaded: !!body.loaded }
  } catch {
    return null
  }
}

/** Fire-and-forget warm load with a serving-window bump and a reasoning
 * budget — node-agnostic: the caller passes the node's endpoint. */
export function warmup(
  endpoint: Endpoint,
  model: string,
  opts: { alongside?: boolean; maxSeqLength?: number; reasoningBudget?: number } = {},
): void {
  fetch(`${endpoint.base}/api/inference/load`, {
    method: "POST",
    headers: headers(endpoint.key),
    body: JSON.stringify({
      model_path: model,
      alongside: opts.alongside === true,
      max_seq_length: opts.maxSeqLength ?? 16384,
      reasoning_budget: opts.reasoningBudget ?? 3072,
    }),
  }).catch(() => {})
}
