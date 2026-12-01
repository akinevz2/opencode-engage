import { readFileSync } from "node:fs"
import { homedir } from "node:os"

/** Options come from the `plugins` entry in opencode.json(c); every field optional. */
export interface EngageOptions {
  rarebox?: { baseURL?: string; apiKeyEnv?: string }
  minifridge?: { baseURL?: string; tokenEnv?: string; tokenFile?: string }
  planner?: string
  rotation?: string[]
  summarizer?: string
  maxSeqLength?: number
  reasoningBudget?: number
  schedule?: { enabled?: boolean; intervalMinutes?: number }
  maxPendingProposals?: number
  stateThreadLimit?: number
  engageDbPath?: string
  contextStrategy?: "frontload" | "budget"
}

export interface Endpoint {
  base: string
  key: string
}

export interface EngageConfig {
  rarebox: Endpoint
  minifridge: Endpoint
  planner: string
  rotation: string[]
  summarizer: string
  maxSeqLength: number
  reasoningBudget: number
  schedule: { enabled: boolean; intervalMinutes: number }
  maxPendingProposals: number
  stateThreadLimit: number
  engageDbPath: string
  contextStrategy: "frontload" | "budget"
}

export const DEFAULTS = {
  rareboxBase: "http://ws-rarebox:11434",
  minifridgeBase: "http://192.168.137.25:11434",
  planner: "unsloth/GLM-4.7-Flash-GGUF",
  rotation: [
    "poolside/Laguna-XS-2.1-GGUF",
    "unsloth/GLM-4.7-Flash-REAP-23B-A3B-GGUF",
    "LiquidAI/LFM2.5-8B-A1B-GGUF",
  ],
  summarizer: "LiquidAI/LFM2.5-8B-A1B-GGUF",
  maxSeqLength: 16384,
  reasoningBudget: 3072,
  intervalMinutes: 120,
  maxPendingProposals: 3,
  stateThreadLimit: 12,
  contextStrategy: "budget" as const,
}

function readTokenFile(path?: string): string {
  const file = path ?? `${homedir()}/token.ws-minifridge`
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}

export function resolveConfig(options: EngageOptions = {}): EngageConfig {
  const rareKey =
    process.env[options.rarebox?.apiKeyEnv ?? "RAREBOX_API_KEY"] ?? ""
  const minifridgeToken =
    process.env[options.minifridge?.tokenEnv ?? "UNSLOTH_MINIFRIDGE_TOKEN"] ??
    readTokenFile(options.minifridge?.tokenFile)
  if (!rareKey) throw new Error("unsloth-engage: RAREBOX_API_KEY (or configured env) is not set")
  if (!minifridgeToken)
    throw new Error("unsloth-engage: minifridge token not found (env or token file)")
  return {
    rarebox: {
      base: options.rarebox?.baseURL ?? DEFAULTS.rareboxBase,
      key: rareKey,
    },
    minifridge: {
      base: options.minifridge?.baseURL ?? DEFAULTS.minifridgeBase,
      key: minifridgeToken,
    },
    planner: options.planner ?? DEFAULTS.planner,
    rotation: options.rotation?.length ? options.rotation : DEFAULTS.rotation,
    summarizer: options.summarizer ?? DEFAULTS.summarizer,
    maxSeqLength: options.maxSeqLength ?? DEFAULTS.maxSeqLength,
    reasoningBudget: options.reasoningBudget ?? DEFAULTS.reasoningBudget,
    schedule: {
      enabled: options.schedule?.enabled !== false,
      intervalMinutes: options.schedule?.intervalMinutes ?? DEFAULTS.intervalMinutes,
    },
    maxPendingProposals: options.maxPendingProposals ?? DEFAULTS.maxPendingProposals,
    stateThreadLimit: options.stateThreadLimit ?? DEFAULTS.stateThreadLimit,
    engageDbPath:
      options.engageDbPath ?? `${homedir()}/.local/state/unsloth-engage/engage.db`,
    contextStrategy: options.contextStrategy ?? DEFAULTS.contextStrategy,
  }
}
