import { describe, expect, test } from "bun:test"
import { openReconDb, jsonStorage, seedIfEmpty } from "../src/recondb"
import { loadState, normalize, saveState, getProposal, saveProposal, LOCK_KEY } from "../src/state"
import { migrateLegacy } from "../src/recondb"

describe("kv storage over sqlite", () => {
  test("state round-trips through the kv table", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    expect(await storage.get("missing")).toBeUndefined()
    await storage.set("some-key", { nested: [1, 2, 3] })
    expect(await storage.get("some-key")).toEqual({ nested: [1, 2, 3] })
  })
  test("tandem state functions work unchanged over kv storage", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    seedIfEmpty(db)
    let state = await loadState(storage)
    expect(state.rotation).toEqual([])
    state = normalize(state, ["m1", "m2"], 12)
    state.active = "m2"
    await saveState(storage, state)
    const reloaded = normalize(await loadState(storage), ["m1", "m2"], 12)
    expect(reloaded.active).toBe("m2")
    await storage.set(LOCK_KEY, { since: 12345 })
    expect(await storage.get(LOCK_KEY)).toEqual({ since: 12345 })
  })
  test("proposals persist through the kv store", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    const proposal = {
      id: "p1",
      ts: "t",
      target: "ws-rarebox",
      title: "t",
      implementer: "m",
      requiresUi: false,
      compaction: "none",
      status: "proposed" as const,
      plan: { target: "ws-rarebox", title: "t", description: "d", steps: [] },
      implementation: { operations: [] },
      review: { verdict: "approved", reason: "r" },
      govern: { ctx: 1, budget: 1, used: 1, acted: "none" },
    }
    await saveProposal(storage, proposal as unknown as Parameters<typeof saveProposal>[1])
    const fetched = await getProposal(storage, "p1")
    expect(fetched?.title).toBe("t")
  })
  test("legacy storage migrates once into the kv store", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    const legacyState = { rotation: ["m"], active: "m", stats: {}, proposals: [], thread: [], summary: "", log: [], operatorNotes: [] }
    let called = 0
    const legacy = {
      get: async (key: string) => (key === "state" ? legacyState : undefined),
      set: async () => {
        called++
      },
      scan: async () => ({ entries: [{ key: "proposals/p9", value: { id: "p9" } }] }),
    }
    expect(await migrateLegacy(legacy, storage)).toBe(2)
    expect((await loadState(storage) as { active: string }).active).toBe("m")
    expect((await getProposal(storage, "p9")) as { id: string } | undefined).toEqual({ id: "p9" })
    // second migration is a no-op
    expect(await migrateLegacy(legacy, storage)).toBe(0)
    expect(called).toBe(0)
  })
})
