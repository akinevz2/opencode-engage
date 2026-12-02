import { readFileSync } from "node:fs"
import { homedir } from "node:os"

export interface MachineConfig {
  address: string
  port: number
  /** raw token, or an "env:NAME" reference resolved at runtime */
  token?: string
  vramGb?: number
  gpuName?: string
  role: "planner" | "implementer"
  preferredModel: string
  models: string[]
}

export interface EngageConfigStore {
  machines: MachineConfig[]
}

const CONFIG_KEY = "config"

/** Reads the machine configuration persisted by the configure flow in the
 * singleton SQLite store (the engage kv table). */
export function readStoredConfig(dbPath?: string): EngageConfigStore | null {
  try {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
    const file = dbPath ?? `${homedir()}/.local/state/opencode-engage/engage.db`
    const db = new Database(file, { readonly: true })
    const row = db.query("SELECT value FROM kv WHERE key = ?").get(CONFIG_KEY) as
      | { value: string }
      | null
    db.close()
    if (!row) return null
    const parsed = JSON.parse(row.value) as EngageConfigStore
    return Array.isArray(parsed?.machines) && parsed.machines.length > 0 ? parsed : null
  } catch {
    return null
  }
}

export function saveStoredConfig(store: EngageConfigStore, dbPath?: string): void {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
  const file = dbPath ?? `${homedir()}/.local/state/opencode-engage/engage.db`
  const db = new Database(file)
  db.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    CONFIG_KEY,
    JSON.stringify(store),
  )
  db.close()
}

/** "env:NAME" resolves against the process environment; "file:PATH" reads
 * the first line of a token file. Raw values pass through. */
export function resolveToken(token?: string): string {
  if (!token) return ""
  if (token.startsWith("env:")) return process.env[token.slice(4)] ?? ""
  if (token.startsWith("file:")) {
    try {
      return readFileSync(token.slice(5).replace(/^~/, homedir()), "utf8").trim()
    } catch {
      return ""
    }
  }
  return token
}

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
  const stored = readStoredConfig(options.engageDbPath)
  const rareKey =
    process.env[options.rarebox?.apiKeyEnv ?? "RAREBOX_API_KEY"] ?? ""
  const minifridgeToken =
    process.env[options.minifridge?.tokenEnv ?? "UNSLOTH_MINIFRIDGE_TOKEN"] ??
    readTokenFile(options.minifridge?.tokenFile)

  let plannerBase = options.rarebox?.baseURL ?? DEFAULTS.rareboxBase
  let plannerKey = rareKey
  let plannerModel = options.planner ?? DEFAULTS.planner
  let implementerBase = options.minifridge?.baseURL ?? DEFAULTS.minifridgeBase
  let implementerKey = minifridgeToken
  let rotation = options.rotation?.length ? options.rotation : DEFAULTS.rotation

  // the persisted machine configuration (from the configure flow) wins over
  // env/defaults: the biggest-VRAM node is the planner, the rest implement
  if (stored) {
    const planner = stored.machines.find((m) => m.role === "planner") ?? stored.machines[0]
    const implementers = stored.machines.filter((m) => m !== planner)
    plannerBase = `http://${planner.address}:${planner.port}`
    plannerKey = resolveToken(planner.token) || plannerKey
    if (planner.preferredModel) plannerModel = planner.preferredModel
    if (implementers.length > 0) {
      implementerBase = `http://${implementers[0].address}:${implementers[0].port}`
      implementerKey = resolveToken(implementers[0].token) || implementerKey
      const perNode = implementers.flatMap((m) =>
        [m.preferredModel, ...m.models.filter((x) => x !== m.preferredModel)].filter(Boolean),
      )
      if (perNode.length > 0) rotation = [...new Set(perNode)]
    } else {
      // a single configured machine serves both roles
      implementerBase = plannerBase
      implementerKey = plannerKey
      if (planner.models.length > 0) {
        rotation = [planner.preferredModel, ...planner.models.filter((x) => x !== planner.preferredModel)]
      }
    }
  }

  if (!plannerKey) throw new Error("opencode-engage: planner API key not configured (run the configure flow)")
  if (!implementerKey) throw new Error("opencode-engage: implementer token not configured (run the configure flow)")

  return {
    rarebox: { base: plannerBase, key: plannerKey },
    minifridge: { base: implementerBase, key: implementerKey },
    planner: plannerModel,
    rotation,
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
      options.engageDbPath ?? `${homedir()}/.local/state/opencode-engage/engage.db`,
    contextStrategy: options.contextStrategy ?? DEFAULTS.contextStrategy,
  }
}
