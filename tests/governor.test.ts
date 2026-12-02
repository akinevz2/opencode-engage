import { describe, expect, test } from "bun:test"
import { budgetFor, isBigTurn, needsCompaction, outputBuffer, projectedTokens, type Plan } from "../src/engine/governor"

const small: Plan = { target: "ws-minifridge", title: "t", description: "short", steps: ["one"] }
const large: Plan = { target: "ws-minifridge", title: "t", description: "x".repeat(500), steps: ["a", "b", "c"] }

describe("isBigTurn", () => {
  test("small plan by default", () => {
    expect(isBigTurn(small)).toBe(false)
  })
  test("large when three or more steps", () => {
    expect(isBigTurn(large)).toBe(true)
  })
  test("large when explicitly flagged", () => {
    expect(isBigTurn({ ...small, expected_size: "large" })).toBe(true)
  })
  test("large when the description is long", () => {
    expect(isBigTurn({ ...small, steps: ["a"], description: "y".repeat(401) })).toBe(true)
  })
})

describe("predictive budget", () => {
  test("long turns tighten the budget before they begin", () => {
    expect(budgetFor(16384, true)).toBeLessThan(budgetFor(16384, false))
    expect(budgetFor(16384, false)).toBe(12288)
    expect(budgetFor(16384, true)).toBe(7372.8)
  })
  test("long turns reserve a larger output buffer", () => {
    expect(outputBuffer(true)).toBe(3500)
    expect(outputBuffer(false)).toBe(1400)
  })
})

describe("projected tokens", () => {
  test("combines thread usage, plan size and output buffer", () => {
    const projected = projectedTokens(5000, "z".repeat(350), false)
    expect(projected).toBe(5000 + 100 + 1400)
  })
  test("unknown usage stays unknown (never compacts on a guess)", () => {
    expect(projectedTokens(null, "z".repeat(350), false)).toBeNull()
    expect(needsCompaction(null, 1000)).toBe(false)
  })
  test("compaction triggers past the budget", () => {
    expect(needsCompaction(13000, 12288)).toBe(true)
    expect(needsCompaction(12000, 12288)).toBe(false)
  })
})
