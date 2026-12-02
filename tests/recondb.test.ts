import { describe, expect, test } from "bun:test"
import {
  openReconDb,
  seedIfEmpty,
  listPaths,
  addPath,
  removePath,
  recordResult,
} from "../src/infra/recondb"

describe("sqlite probe catalog", () => {
  test("seeds once and lists ranked paths", () => {
    const db = openReconDb(":memory:")
    expect(seedIfEmpty(db)).toBeGreaterThan(0)
    expect(seedIfEmpty(db)).toBe(0)
    const paths = listPaths(db)
    expect(paths.length).toBeGreaterThan(10)
    expect(paths.every((p) => p.startsWith("/"))).toBe(true)
  })
  test("model-proposed paths are added and guard-rejected ones are not persisted by callers", () => {
    const db = openReconDb(":memory:")
    seedIfEmpty(db)
    expect(addPath(db, "/api/settings/new-endpoint", "model")).toBe(true)
    expect(listPaths(db)).toContain("/api/settings/new-endpoint")
    expect(addPath(db, "http://evil", "model")).toBe(false)
    expect(addPath(db, "not-a-path", "model")).toBe(false)
  })
  test("success ranking beats failure ranking", () => {
    const db = openReconDb(":memory:")
    seedIfEmpty(db)
    const [good, bad] = listPaths(db)
    for (let i = 0; i < 5; i++) {
      recordResult(db, good, true)
      recordResult(db, bad, false)
    }
    const ranked = listPaths(db)
    expect(ranked.indexOf(good)).toBeLessThan(ranked.indexOf(bad))
  })
  test("removal is destructive and idempotent-safe", () => {
    const db = openReconDb(":memory:")
    seedIfEmpty(db)
    const first = listPaths(db)[0]
    expect(removePath(db, first)).toBe(true)
    expect(removePath(db, first)).toBe(false)
    expect(listPaths(db)).not.toContain(first)
  })
})
