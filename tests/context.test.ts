import { describe, expect, test } from "bun:test"
import { buildTaskMessages, scoreSource, rankSources } from "../src/engine/context"
import { operatorContext } from "../src/engine/delegate"
import type { ChatMessage } from "../src/node/api"
import { emptyState, normalize, type EngageState } from "../src/infra/state"
import type { EngageConfig } from "../src/config"

const task = "add a reload button to the polybar config"

function config(): EngageConfig {
  return {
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
    engageDbPath: ":memory:",
    contextStrategy: "budget",
  }
}

function sources(n: number): { path: string; snippet: string }[] {
  return Array.from({ length: n }, (_, i) => ({
    path: `/src/file-${i}.ts`,
    snippet: "y".repeat(2000),
  }))
}

function stateWithThread(n: number): EngageState {
  return normalize(
    {
      ...emptyState(),
      thread: Array.from({ length: n }, (_, i) => ({
        role: i % 2 ? ("assistant" as const) : ("user" as const),
        content: `msg ${i} ${"z".repeat(1500)}`,
      })),
    },
    ["m"],
    12,
  )
}

const charCounter = async (messages: ChatMessage[]) =>
  messages.reduce((n, m) => n + Math.ceil(m.content.length / 3.5), 0)

describe("source relevance", () => {
  test("paths sharing task tokens rank first", () => {
    const ranked = rankSources(task, [
      { path: "/src/polybar-config.ini", snippet: "s" },
      { path: "/src/unrelated.txt", snippet: "s" },
    ])
    expect(ranked[0].path).toBe("/src/polybar-config.ini")
    expect(scoreSource(task, "/src/polybar-config.ini")).toBeGreaterThan(
      scoreSource(task, "/src/unrelated.txt"),
    )
  })
})

describe("budget-gated task payload", () => {
  test("core stays minimal; tight budget defers backlog", async () => {
    const state = stateWithThread(8)
    const { messages, meta } = await buildTaskMessages(
      config(),
      state,
      { task, workdir: "/repo", sources: sources(20) },
      { strategy: "budget", systemContent: "SYS", measure: charCounter, budgetFraction: 0.02, outputBuffer: 100, windowTokens: 16384 },
    )
    expect(meta.strategy).toBe("budget")
    expect(meta.coreTokens).not.toBeNull()
    expect(messages.filter((m) => m.role !== "system").length).toBeLessThanOrEqual(3)
    expect(meta.deferred.length).toBeGreaterThan(0)
  })
  test("generous budget augments thread backlog and sources", async () => {
    const state = stateWithThread(8)
    const { messages, meta } = await buildTaskMessages(
      config(),
      state,
      { task, workdir: "/repo", sources: sources(20) },
      { strategy: "budget", systemContent: "SYS", measure: charCounter, budgetFraction: 0.95, outputBuffer: 100, windowTokens: 16384 },
    )
    expect(meta.injected.some((i) => i.startsWith("thread +"))).toBe(true)
    expect(meta.injected.some((i) => i.startsWith("sources +"))).toBe(true)
    const payload = JSON.parse(messages[messages.length - 1].content)
    expect(payload.sources.length).toBeGreaterThan(10)
  })
  test("frontload keeps the pre-feature behavior available", async () => {
    const state = stateWithThread(6)
    const { messages, meta } = await buildTaskMessages(
      config(),
      state,
      { task, workdir: "/repo", sources: sources(30) },
      { strategy: "frontload", systemContent: "SYS", measure: charCounter },
    )
    expect(meta.strategy).toBe("frontload")
    expect(messages.filter((m) => m.role !== "system").length).toBeGreaterThanOrEqual(6)
    expect(JSON.parse(messages[messages.length - 1].content).sources.length).toBe(24)
  })
})

describe("operator context contract", () => {
  test("invariants, steering and feedback bind every delegation", () => {
    const state = normalize(
      {
        ...emptyState(),
        spec: { invariants: ["no destructive deletes"] },
        steering: [{ ts: "t", directive: "prefer read-only work" }],
        feedback: [{ ts: "t", feature: "menus", note: "keep them snappy" }],
      },
      ["m"],
      12,
    )
    const context = operatorContext(state)
    expect(context).toContain("no destructive deletes")
    expect(context).toContain("prefer read-only work")
    expect(context).toContain("keep them snappy")
  })
})
