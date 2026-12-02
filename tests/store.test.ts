import { describe, expect, test } from "bun:test"
import { openReconDb, jsonStorage, seedIfEmpty } from "../src/infra/recondb"
import { loadState, normalize, saveState, LOCK_KEY } from "../src/infra/state"
import { saveTask, getTask, markTask } from "../src/engine/tasks"
import { migrateLegacy } from "../src/infra/recondb"
import type { TaskRecord } from "../src/engine/operations"

function record(id: string): TaskRecord {
  return {
    id,
    ts: "t",
    task: "do a thing",
    workdir: "/repo",
    status: "implemented",
    implementer: "m",
    operations: [{ action: "create", path: "a.txt", content: "hi" }],
    summary: "s",
    questions: [],
    answers: [],
    preview: [{ op: { action: "create", path: "a.txt", content: "hi" }, ok: true }],
    meta: { injected: [], deferred: [], coreTokens: 1, finalTokens: 2 },
  }
}

describe("kv storage over sqlite", () => {
  test("state round-trips through the kv table", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    expect(await storage.get("missing")).toBeUndefined()
    await storage.set("some-key", { nested: [1, 2, 3] })
    expect(await storage.get("some-key")).toEqual({ nested: [1, 2, 3] })
  })
  test("engage state functions work unchanged over kv storage", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    seedIfEmpty(db)
    let state = await loadState(storage)
    state = normalize(state, ["m1", "m2"], 12)
    state.active = "m2"
    await saveState(storage, state)
    const reloaded = normalize(await loadState(storage), ["m1", "m2"], 12)
    expect(reloaded.active).toBe("m2")
    await storage.set(LOCK_KEY, { since: 12345 })
    expect(await storage.get(LOCK_KEY)).toEqual({ since: 12345 })
  })
  test("tasks persist through the kv store and mark cleanly", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    const state = normalize(await loadState(storage), ["m"], 12)
    await saveTask(storage, record("t1"))
    expect((await getTask(storage, "t1"))?.task).toBe("do a thing")
    await markTask(storage, state.tasks, "t1", "applied")
    expect((await getTask(storage, "t1"))?.status).toBe("applied")
    expect(await markTask(storage, state.tasks, "missing", "applied")).toBe(false)
  })
  test("legacy storage migrates once into the kv store", async () => {
    const db = openReconDb(":memory:")
    const storage = jsonStorage(db)
    const legacyState = { rotation: ["m"], active: "m", stats: {}, tasks: [], thread: [], summary: "", log: [] }
    const legacy = {
      get: async (key: string) => (key === "state" ? legacyState : undefined),
      set: async () => {},
      scan: async () => ({ entries: [{ key: "tasks/t9", value: { id: "t9" } }] }),
    }
    expect(await migrateLegacy(legacy, storage)).toBe(2)
    expect((await loadState(storage) as { active: string }).active).toBe("m")
    expect((await getTask(storage, "t9")) as { id: string } | undefined).toEqual({ id: "t9" })
    expect(await migrateLegacy(legacy, storage)).toBe(0)
  })
})
