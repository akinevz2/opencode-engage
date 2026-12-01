import { describe, expect, test } from "bun:test"
import { executeOperations, guardOperations } from "../src/executor"
import type { Operation } from "../src/prompts"
import type { TandemConfig } from "../src/config"

const cfg: TandemConfig = {
  rarebox: { base: "http://ws-rarebox.test:11434", key: "k1" },
  minifridge: { base: "http://minifridge.test:11434", key: "k2" },
  planner: "p",
  rotation: ["p"],
  summarizer: "p",
  maxSeqLength: 16384,
  reasoningBudget: 3072,
  schedule: { enabled: false, intervalMinutes: 120 },
  maxPendingProposals: 3,
  stateThreadLimit: 12,
  reconDbPath: ":memory:",
  contextStrategy: "frontload",
}

const op = (method: string, path: string): Operation => ({ method, path })

describe("operation guard", () => {
  test("read-only GETs anywhere on the API are allowed", () => {
    expect(guardOperations([op("GET", "/api/settings/upload-limit")]).ok).toBe(true)
    expect(guardOperations([op("GET", "/api/system/hardware")]).ok).toBe(true)
  })
  test("allowlisted mutations pass", () => {
    expect(guardOperations([op("PUT", "/api/settings/upload-limit")]).ok).toBe(true)
    expect(guardOperations([op("POST", "/api/settings/sandbox/prepare")]).ok).toBe(true)
    expect(guardOperations([op("PUT", "/api/settings/vram-budget")]).ok).toBe(true)
  })
  test("unknown mutation paths are rejected", () => {
    expect(guardOperations([op("PUT", "/api/settings/hugging-face-cache")]).ok).toBe(false)
    expect(guardOperations([op("POST", "/api/export/export/gguf")]).ok).toBe(false)
  })
  test("DELETE is never allowed", () => {
    expect(guardOperations([op("DELETE", "/api/models/delete-cached")]).ok).toBe(false)
  })
  test("credential/token/shutdown surfaces are rejected by substring", () => {
    expect(guardOperations([op("PUT", "/api/settings/hugging-face-token")]).ok).toBe(false)
    expect(guardOperations([op("POST", "/api/shutdown")]).ok).toBe(false)
    expect(guardOperations([op("PUT", "/api/providers/p/oauth/start")]).ok).toBe(false)
  })
  test("paths outside the API are rejected", () => {
    expect(guardOperations([op("GET", "/etc/passwd")]).ok).toBe(false)
    expect(guardOperations([op("PUT", "http://evil/.well-known")]).ok).toBe(false)
  })
  test("non-shell, non-HTTP methods are rejected", () => {
    expect(guardOperations([op("PATCH", "/api/settings/upload-limit")]).ok).toBe(false)
  })
})

// No live-network execution test: WSL2 networking delays connection refusals,
// so any real fetch test would be slow/flaky. Execution is thin (one fetch per
// operation, abort on first failure) and covered by review + the guard above.
