import { describe, expect, test } from "bun:test"
import { extractJson } from "../src/unsloth"
import { normalizeTarget, compactObservations, type ReconBundle } from "../src/recon"

describe("tolerant JSON extraction", () => {
  test("parses well-formed replies", () => {
    expect(extractJson<{ a: number }>('x {"a":1} y').a).toBe(1)
  })
  test("repairs truncated objects", () => {
    const truncated = '{"operations":[{"method":"GET","path":"/api/x"},{"method":"PUT","path":"/api/y","body":{"a'
    const parsed = extractJson<{ operations: { method: string }[] }>(truncated)
    expect(parsed.operations.length).toBe(2)
  })
  test("repairs truncation inside strings", () => {
    const parsed = extractJson<{ s: string }>('{"s":"hello wor')
    expect(parsed.s).toBe("hello wor")
  })
  test("repairs truncated arrays at top level containers", () => {
    const parsed = extractJson<{ list: string[] }>('{"list":["a","b')
    expect(parsed.list).toEqual(["a", "b"])
  })
})

describe("target normalization", () => {
  test("combined names collapse to a single host", () => {
    expect(normalizeTarget("ws-rarebox,ws-minifridge")).toBe("ws-rarebox")
    expect(normalizeTarget("minifridge")).toBe("ws-minifridge")
    expect(normalizeTarget("")).toBe("ws-minifridge")
  })
})

describe("observation payload compaction", () => {
  test("caps count and snippet length", () => {
    const bundle: ReconBundle = {
      target: "ws-rarebox",
      at: "now",
      observations: Array.from({ length: 30 }, (_, i) => ({
        path: `/p${i}`,
        status: 200,
        snippet: "x".repeat(2000),
      })),
      failed: [],
    }
    const compact = compactObservations([bundle], 5, 100) as {
      observations: { snippet: string }[]
    }[]
    expect(compact[0].observations.length).toBe(5)
    expect(compact[0].observations[0].snippet.length).toBe(100)
  })
})
