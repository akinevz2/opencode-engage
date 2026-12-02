/** The engine configuration: plugin options (the `plugins` entry in
 * opencode.json(c)) and the resolved runtime config. Machine persistence
 * lives in node/machines; this module composes the delegate's endpoints
 * from the operator's assignments (never VRAM-derived). */
import { homedir } from "node:os"
import {
  readStoredConfig,
  resolveToken,
  readTokenFile,
  type Endpoint,
  type MachineConfig,
} from "./node/machines"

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
  // env/defaults: the planner/implementer split comes from the operator's
  // runtime assignment first, then the legacy role field, then (as a last
  // transitional fallback) the biggest-VRAM node
  if (stored) {
    const assignments = stored.assignments ?? {}
    const byAssignment = (role: string): MachineConfig | undefined => {
      const entry = Object.entries(assignments).find(([, a]) => a.role === role)
      if (!entry) return undefined
      return stored.machines.find((m) => `${m.address}:${m.port}` === entry[0])
    }
    const planner =
      byAssignment("planner") ??
      stored.machines.find((m) => m.role === "planner") ??
      [...stored.machines].sort((a, b) => (b.vramGb ?? 0) - (a.vramGb ?? 0))[0]
    const implementers = byAssignment("implementer")
      ? [byAssignment("implementer") as MachineConfig]
      : stored.machines.filter((m) => m !== planner && m.role === "implementer")
    plannerBase = `http://${planner.address}:${planner.port}`
    plannerKey = resolveToken(planner.token) || plannerKey
    if (planner.preferredModel) plannerModel = planner.preferredModel
    const implList = implementers.length > 0 ? implementers : []
    if (implList.length > 0) {
      implementerBase = `http://${implList[0].address}:${implList[0].port}`
      implementerKey = resolveToken(implList[0].token) || implementerKey
      // the rotation ring: each implementer node's VALID set (primary first,
      // fallbacks after) — absent, the probed model list
      const perNode = implList.flatMap((m) =>
        m.validModels?.length
          ? m.validModels
          : [m.preferredModel, ...m.models.filter((x) => x !== m.preferredModel)].filter(Boolean),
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
