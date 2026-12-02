import { describe, expect, test } from "bun:test"
import { resolveSafe, previewOperations, applyOperations } from "../src/engine/patcher"
import type { FileOperation } from "../src/engine/operations"
import { mkdtemp, writeFile, mkdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("workdir guard", () => {
  const workdir = "/repo"
  test("relative paths inside resolve", () => {
    expect(resolveSafe(workdir, "src/a.ts")).toBe("/repo/src/a.ts")
    expect(resolveSafe(workdir, ".")).toBe("/repo")
  })
  test("escapes are rejected", () => {
    expect(resolveSafe(workdir, "../outside")).toBeNull()
    expect(resolveSafe(workdir, "a/../../b")).toBeNull()
    expect(resolveSafe(workdir, "/etc/passwd")).toBeNull()
    expect(resolveSafe(workdir, "")).toBeNull()
  })
})

describe("operation preview and apply", () => {
  test("create/edit/delete round-trip with unique-search enforcement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engage-patch-"))
    try {
      await mkdir(join(dir, "src"), { recursive: true })
      await writeFile(join(dir, "src", "a.ts"), "export const x = 1\nexport const y = 2\n")
      await writeFile(join(dir, "src", "old.txt"), "obsolete")
      const ops: FileOperation[] = [
        { action: "edit", path: "src/a.ts", search: "const x = 1", replace: "const x = 42" },
        { action: "create", path: "src/new.txt", content: "created" },
        { action: "delete", path: "src/old.txt" },
      ]
      const previews = await previewOperations(dir, ops)
      expect(previews.map((p) => p.ok)).toEqual([true, true, true])
      expect(previews[0].before).toContain("const x = 1")

      const dup: FileOperation[] = [{ action: "edit", path: "src/dup.txt", search: "a", replace: "b" }]
      await writeFile(join(dir, "src", "dup.txt"), "a a a")
      const dupPreview = await previewOperations(dir, dup)
      expect(dupPreview[0].ok).toBe(false)
      expect(dupPreview[0].error).toContain("3 times")

      const missing: FileOperation[] = [{ action: "edit", path: "src/nope.txt", search: "a", replace: "b" }]
      expect((await previewOperations(dir, missing))[0].ok).toBe(false)

      const result = await applyOperations(dir, ops, previews)
      expect(result.failed).toBeNull()
      expect(await readFile(join(dir, "src", "new.txt"), "utf8")).toBe("created")
      expect(await readFile(join(dir, "src", "a.ts"), "utf8")).toBe("export const x = 42\nexport const y = 2\n")
      await expect(readFile(join(dir, "src", "old.txt"), "utf8")).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  test("apply stops at the first unpreviewed or failed operation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engage-patch-"))
    try {
      const ops: FileOperation[] = [
        { action: "create", path: "ok.txt", content: "1" },
        { action: "edit", path: "nope.txt", search: "a", replace: "b" },
      ]
      const previews = await previewOperations(dir, ops)
      const result = await applyOperations(dir, ops, previews)
      expect(result.applied).toEqual(["ok.txt"])
      expect(result.failed?.path).toBe("nope.txt")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
