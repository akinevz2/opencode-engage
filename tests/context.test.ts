import { describe, expect, test } from "bun:test"
import { buildImplementerMessages, scoreObservation, rankObservations } from "../src/context"
import type { ChatMessage } from "../src/unsloth"
import type { Plan } from "../src/governor"
import type { ReconBundle } from "../src/recon"
import { emptyState, normalize, type TandemState } from "../src/state"
import type { TandemConfig } from "../src/config"

const plan: Plan = {
  target: "ws-rarebox",
  title: "Tune vram budget",
  description: "Check the vram budget setting for the inference host",
  steps: ["read vram-budget", "set vram-budget"],
}

function bundle(paths: string[]): ReconBundle {
  return {
    target: "ws-rarebox",
    at: "t",
    observations: paths.map((path) => ({ path, status: 200, snippet: "x".repeat(2000) })),
    failed: [],
  }
}

function fakeCounter(perMessage: (messages: ChatMessage[]) => number) {
  return { measure: async (messages: ChatMessage[]) => perMessage(messages) }
}

const config = {
  rarebox: { base: "http://x", key: "k" },
  minifridge: { base: "http://x", key: "k" },
  planner: "p",
  rotation: ["m"],
  summarizer: "m",
  maxSeqLength: 16384,
  reasoningBudget: 3072,
  schedule: { enabled: false, intervalMinutes: 120 },
  maxPendingProposals: 3,
  stateThreadLimit: 12,
  reconDbPath: ":memory:",
  contextStrategy: "frontload" as const,
} as TandemConfig

function stateWithThread(n: number): TandemState {
  const state = normalize({ ...emptyState(), thread: Array.from({ length: n }, (_, i) => ({ role: "user" as const, content: `msg ${i} ${"y".repeat(1500)}` })) }, ["m"], 12)
  return state
}

describe("relevance ranking", () => {
  test("observations sharing plan tokens rank first", () => {
    const ranked = rankObservations("tune vram budget", [
      bundle(["/api/settings/vram-budget", "/api/settings/upload-limit"]),
    ])
    expect(ranked[0].path).toBe("/api/settings/vram-budget")
    expect(scoreObservation("tune vram budget", "/api/settings/vram-budget")).toBeGreaterThan(
      scoreObservation("tune vram budget", "/api/settings/upload-limit"),
    )
  })
})

describe("frontload strategy (pre-feature behavior)", () => {
  test("inlines the full thread and a 12-observation cap", async () => {
    const state = stateWithThread(6)
    const { messages, meta } = await buildImplementerMessages(config, state, plan, [bundle(["/api/settings/vram-budget"])], {
      strategy: "frontload",
      measure: async (messages) => messages.reduce((n, m) => n + Math.ceil(m.content.length / 3.5), 0),
    })
    expect(meta.strategy).toBe("frontload")
    expect(messages.filter((m) => m.role !== "system").length).toBeGreaterThanOrEqual(6)
    const payload = JSON.parse(messages[messages.length - 1].content)
    expect(payload.observations.length).toBe(1)
  })
})

describe("budget strategy (lazy augmentation)", () => {
  test("core payload stays minimal; deferred blocks recorded when the budget is tight", async () => {
    const state = stateWithThread(8)
    // tiny budget: everything beyond the core must be deferred, not inlined
    const { messages, meta } = await buildImplementerMessages(config, state, plan, [bundle(Array.from({ length: 20 }, (_, i) => `/api/settings/setting-${i}`))], {
      strategy: "budget",
      budgetFraction: 0.02,
      outputBuffer: 100,
      measure: async (messages) => messages.reduce((n, m) => n + Math.ceil(m.content.length / 3.5), 0),
    })
    expect(meta.strategy).toBe("budget")
    expect(meta.coreTokens).not.toBeNull()
    const nonSystem = messages.filter((m) => m.role !== "system")
    expect(nonSystem.length).toBeLessThanOrEqual(3) // system excluded: last-2 thread + task
    expect(meta.deferred.length).toBeGreaterThan(0)
  })
  test("generous budget augments: backlog thread and observations get injected", async () => {
    const state = stateWithThread(8)
    const { messages, meta } = await buildImplementerMessages(config, state, plan, [bundle(Array.from({ length: 20 }, (_, i) => `/api/settings/setting-${i}`))], {
      strategy: "budget",
      budgetFraction: 0.95,
      outputBuffer: 100,
      measure: async (messages) => messages.reduce((n, m) => n + Math.ceil(m.content.length / 3.5), 0),
    })
    expect(meta.injected.some((i) => i.startsWith("thread +"))).toBe(true)
    expect(meta.injected.some((i) => i.startsWith("observations +"))).toBe(true)
    const payload = JSON.parse(messages[messages.length - 1].content)
    expect(payload.observations.length).toBeGreaterThan(8)
  })
})
