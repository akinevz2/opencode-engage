import { readdir, readFile, stat } from "node:fs/promises"
import { join, relative, extname } from "node:path"

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "target", ".cache", ".bun",
  "coverage", ".next", ".venv", "__pycache__",
])

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".md", ".txt",
  ".sh", ".bash", ".toml", ".yaml", ".yml", ".css", ".html", ".rs", ".go",
  ".c", ".h", ".cpp", ".sql", ".env", ".gitignore", ".editorconfig",
])

/** Recursively lists text-file paths (relative to the workdir). */
export async function scanWorkdir(dir: string, maxFiles = 400): Promise<string[]> {
  const out: string[] = []
  async function walk(current: string): Promise<void> {
    if (out.length >= maxFiles) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(join(current, entry.name))
        continue
      }
      const ext = extname(entry.name)
      if (TEXT_EXTENSIONS.has(ext) || entry.name === "Makefile" || entry.name === "Dockerfile") {
        out.push(relative(dir, join(current, entry.name)))
      }
    }
  }
  await walk(dir)
  return out.sort()
}

/** Reads a file as a snippet (head-biased); null when unreadable or binary-ish. */
export async function readSnippet(dir: string, relPath: string, maxChars = 1500): Promise<string | null> {
  try {
    const info = await stat(join(dir, relPath))
    if (info.size > 512 * 1024) return null
    const content = await readFile(join(dir, relPath), "utf8")
    if (content.includes("\u0000")) return null
    return content.slice(0, maxChars)
  } catch {
    return null
  }
}

/**
 * Ranks workdir paths by relevance to the task: path-token overlap first,
 * then a content-keyword pass over the top candidates.
 */
export function rankPaths(taskText: string, paths: string[]): { path: string; score: number }[] {
  const words = new Set(
    String(taskText).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2),
  )
  const scored = paths.map((path) => {
    let score = 0
    for (const token of path.toLowerCase().split(/[^a-z0-9]+/)) {
      if (words.has(token)) score += 2
    }
    return { path, score }
  })
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return scored
}

/** Sources for the balancer: ranked, content-boosted, snippet-bearing. */
export async function gatherSources(
  dir: string,
  taskText: string,
  opts: { force?: string[]; maxFiles?: number; snippetChars?: number; contentBoostScan?: number } = {},
): Promise<{ path: string; snippet: string }[]> {
  const maxFiles = opts.maxFiles ?? 400
  const snippetChars = opts.snippetChars ?? 1500
  const boostScan = opts.contentBoostScan ?? 30
  const paths = await scanWorkdir(dir, maxFiles)
  const ranked = rankPaths(taskText, paths)
  const forced = new Set(opts.force ?? [])

  // content boost: keyword hits inside the file body lift weak-name matches
  const keywords = String(taskText).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3)
  const head = ranked.slice(0, boostScan)
  for (const candidate of head) {
    const content = (await readSnippet(dir, candidate.path, 4096)) ?? ""
    const lower = content.toLowerCase()
    let hits = 0
    for (const keyword of keywords) {
      if (lower.includes(keyword)) hits++
    }
    candidate.score += hits
  }
  head.sort((a, b) => b.score - a.score)

  const chosen = [...new Set([...(opts.force ?? []), ...head.map((c) => c.path)])]
  const sources: { path: string; snippet: string }[] = []
  for (const path of chosen) {
    const snippet = await readSnippet(dir, path, snippetChars)
    if (snippet != null) sources.push({ path, snippet })
    if (sources.length >= 24) break
  }
  void forced
  return sources
}
