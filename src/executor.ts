import type { TandemConfig } from "./config"
import type { Operation } from "./prompts"

const OP_TIMEOUT_MS = 60_000

/** Hard allowlist of mutating paths (defense in depth beyond the prompts). */
const MUTABLE_PREFIXES = [
  "/api/settings/upload-limit",
  "/api/settings/first-token-timeout",
  "/api/settings/tool-result-limit",
  "/api/settings/ml-warmup",
  "/api/settings/download-transport",
  "/api/settings/download-speed-limit",
  "/api/settings/model-sampling-defaults",
  "/api/settings/model-aliases",
  "/api/settings/multi-model",
  "/api/settings/pinned-models",
  "/api/settings/embedding-model",
  "/api/settings/vram-budget",
  "/api/settings/model-memory",
  "/api/settings/chat-preferences",
  "/api/settings/client-preferences",
  "/api/settings/personalization",
  "/api/settings/onboarding",
  "/api/settings/sandbox",
  "/api/settings/hub",
  "/api/settings/developer-mode",
  "/api/settings/openai-auto-switch",
  "/api/settings/chat-image-swap",
  "/api/inference/load",
  "/api/inference/unload",
  "/api/inference/cancel",
]

/** Substrings that disqualify an operation regardless of the allowlist. */
const FORBIDDEN_SUBSTRINGS = [
  "token",
  "credential",
  "oauth",
  "github",
  "shutdown",
  "delete",
  "purge",
  "revoke",
  "password",
  "secret",
]

export interface GuardResult {
  ok: boolean
  rejected: { index: number; reason: string }[]
}

/** Validates operations before execution; DELETE is never allowed. */
export function guardOperations(operations: Operation[]): GuardResult {
  const rejected: { index: number; reason: string }[] = []
  operations.forEach((op, index) => {
    const method = String(op.method ?? "").toUpperCase()
    const path = String(op.path ?? "")
    if (!path.startsWith("/api/") && !path.startsWith("/v1/")) {
      rejected.push({ index, reason: `path outside the API: ${path}` })
      return
    }
    const lower = path.toLowerCase()
    const forbidden = FORBIDDEN_SUBSTRINGS.find((s) => lower.includes(s))
    if (forbidden) {
      rejected.push({ index, reason: `path contains forbidden substring "${forbidden}"` })
      return
    }
    if (method === "GET") return
    if (method !== "PUT" && method !== "POST") {
      rejected.push({ index, reason: `method not allowed: ${method}` })
      return
    }
    if (!MUTABLE_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix + "/") || lower.startsWith(prefix + "?"))) {
      rejected.push({ index, reason: `path not on the mutating allowlist: ${path}` })
    }
  })
  return { ok: rejected.length === 0, rejected }
}

export interface OperationResult {
  op: Operation
  status: number
  response: string
}

export interface ExecutionResult {
  executed: OperationResult[]
  failed: { op: Operation; status: number; response: string } | null
}

function endpointFor(config: TandemConfig, target: string): { base: string; key: string } {
  return target === "ws-rarebox" ? config.rarebox : config.minifridge
}

/** Executes guarded operations over the Unsloth API; aborts the chain on the first failure. */
export async function executeOperations(
  config: TandemConfig,
  target: string,
  operations: Operation[],
): Promise<ExecutionResult> {
  const endpoint = endpointFor(config, target)
  const executed: OperationResult[] = []
  for (const op of operations) {
    const method = String(op.method).toUpperCase()
    try {
      const res = await fetch(`${endpoint.base}${op.path}`, {
        method,
        headers: {
          Authorization: `Bearer ${endpoint.key}`,
          "Content-Type": "application/json",
        },
        body: op.body === undefined ? undefined : JSON.stringify(op.body),
        signal: AbortSignal.timeout(OP_TIMEOUT_MS),
      })
      const text = (await res.text()).slice(0, 2000)
      if (!res.ok) {
        return { executed, failed: { op, status: res.status, response: text } }
      }
      executed.push({ op, status: res.status, response: text })
    } catch (e) {
      return { executed, failed: { op, status: 0, response: (e as Error).message } }
    }
  }
  return { executed, failed: null }
}
