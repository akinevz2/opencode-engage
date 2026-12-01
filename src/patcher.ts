import { readFile, writeFile, mkdir, unlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import type { FileOperation, OperationPreview } from "./operations"

/** Resolves a relative path inside the workdir; null when it escapes (or is absolute). */
export function resolveSafe(workdir: string, relPath: string): string | null {
  if (typeof relPath !== "string" || relPath.length === 0) return null
  if (isAbsolute(relPath)) return null
  const base = resolve(workdir)
  const target = resolve(base, relPath)
  if (target !== base && !target.startsWith(base + sep)) return null
  return target
}

const SNIPPET_AROUND = 200

function contextSnippet(content: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_AROUND)
  const end = Math.min(content.length, index + length + SNIPPET_AROUND)
  return (start > 0 ? "…" : "") + content.slice(start, end) + (end < content.length ? "…" : "")
}

/**
 * Dry-run validation and diff preview for the operations; nothing is written.
 * Every path must resolve inside the workdir (code-level guard).
 */
export async function previewOperations(
  workdir: string,
  operations: FileOperation[],
): Promise<OperationPreview[]> {
  const previews: OperationPreview[] = []
  for (const op of operations) {
    const target = resolveSafe(workdir, String(op.path ?? ""))
    const base: OperationPreview = { op, ok: false }
    if (!target) {
      previews.push({ ...base, error: "path escapes the workdir or is absolute" })
      continue
    }
    const action = String(op.action ?? "")
    if (action === "create") {
      if (!op.content || typeof op.content !== "string") {
        previews.push({ ...base, error: "create requires content" })
        continue
      }
      previews.push({ ...base, ok: true, after: String(op.content).slice(0, 1200) })
      continue
    }
    if (action === "delete") {
      try {
        const before = await readFile(target, "utf8")
        previews.push({ ...base, ok: true, before: before.slice(0, 800) })
      } catch (e) {
        previews.push({ ...base, error: `unreadable: ${(e as Error).message}` })
      }
      continue
    }
    if (action === "edit") {
      if (typeof op.search !== "string" || typeof op.replace !== "string") {
        previews.push({ ...base, error: "edit requires search and replace" })
        continue
      }
      let current: string
      try {
        current = await readFile(target, "utf8")
      } catch (e) {
        previews.push({ ...base, error: `unreadable: ${(e as Error).message}` })
        continue
      }
      const count = current.split(op.search).length - 1
      if (count === 0) {
        previews.push({ ...base, error: "search text not found in file" })
        continue
      }
      if (count > 1) {
        previews.push({ ...base, error: `search text matches ${count} times; must be unique` })
        continue
      }
      const index = current.indexOf(op.search)
      previews.push({
        ...base,
        ok: true,
        before: contextSnippet(current, index, op.search.length),
        after: contextSnippet(current.replace(op.search, op.replace), index, op.replace.length),
      })
      continue
    }
    previews.push({ ...base, error: `unknown action: ${action}` })
  }
  return previews
}

/**
 * Applies validated operations. Callers must have previewed first (propose ->
 * approve); each write is permission-gated by the caller's assert hook.
 */
export async function applyOperations(
  workdir: string,
  operations: FileOperation[],
  previews: OperationPreview[],
  assert?: (absPath: string) => Promise<void>,
): Promise<{ applied: string[]; failed: { path: string; error: string } | null }> {
  const applied: string[] = []
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]
    const preview = previews[i]
    if (!preview?.ok) {
      return { applied, failed: { path: String(op.path), error: preview?.error ?? "not previewed" } }
    }
    const target = resolveSafe(workdir, String(op.path))
    if (!target) {
      return { applied, failed: { path: String(op.path), error: "path escapes the workdir" } }
    }
    try {
      // symlink escape check: the resolved real path must stay under the workdir
      const realBase = await realpath(workdir)
      const realParent = await realpath(dirname(target)).catch(() => realBase)
      if (!realParent.startsWith(realBase)) {
        return { applied, failed: { path: String(op.path), error: "symlink escapes the workdir" } }
      }
      await assert?.(target)
      const action = String(op.action)
      if (action === "create") {
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, String(op.content), "utf8")
      } else if (action === "delete") {
        await unlink(target)
      } else if (action === "edit") {
        const current = await readFile(target, "utf8")
        await writeFile(target, current.replace(String(op.search), String(op.replace)), "utf8")
      }
      applied.push(String(op.path))
    } catch (e) {
      return { applied, failed: { path: String(op.path), error: (e as Error).message } }
    }
  }
  return { applied, failed: null }
}
