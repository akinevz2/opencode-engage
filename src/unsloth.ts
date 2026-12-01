import type { Endpoint, TandemConfig } from "./config"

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

export async function chat(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  temperature = 0.2,
): Promise<string> {
  const res = await fetch(`${endpoint.base}/v1/chat/completions`, {
    method: "POST",
    headers: headers(endpoint.key),
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = (await res.json()) as {
    choices?: { message?: { content?: string | null } }[]
  }
  const content = body.choices?.[0]?.message?.content
  if (!content || !content.trim()) throw new Error("empty reply")
  return content
}

export function extractJson<T>(text: string): T {
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) throw new Error("no JSON in reply")
  return JSON.parse(match[0]) as T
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
  config: TandemConfig,
  model: string,
  messages: ChatMessage[],
): Promise<number | null> {
  try {
    const res = await fetch(`${config.minifridge.base}/v1/chat/count_tokens`, {
      method: "POST",
      headers: headers(config.minifridge.key),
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
  config: TandemConfig,
  model: string,
): Promise<ModelWindowInfo | null> {
  try {
    const res = await fetch(
      `${config.minifridge.base}/v1/models/${encodeURIComponent(model)}`,
      { headers: headers(config.minifridge.key), signal: AbortSignal.timeout(META_TIMEOUT_MS) },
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

/** Fire-and-forget warm load with a serving-window bump and a reasoning budget. */
export function warmup(
  config: TandemConfig,
  model: string,
  opts: { alongside?: boolean; maxSeqLength?: number } = {},
): void {
  fetch(`${config.minifridge.base}/api/inference/load`, {
    method: "POST",
    headers: headers(config.minifridge.key),
    body: JSON.stringify({
      model_path: model,
      alongside: opts.alongside === true,
      max_seq_length: opts.maxSeqLength ?? config.maxSeqLength,
      reasoning_budget: config.reasoningBudget,
    }),
  }).catch(() => {})
}
