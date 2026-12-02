import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { TASK_PREFIX } from "../engine/tasks"
import { STATE_KEY, type JsonStorage } from "./state"

/** Seed catalog: known read-only surfaces worth probing by default. */
export const DEFAULT_SEED = [
  "/api/settings/upload-limit",
  "/api/settings/first-token-timeout",
  "/api/settings/tool-result-limit",
  "/api/settings/ml-warmup",
  "/api/settings/download-transport",
  "/api/settings/model-sampling-defaults",
  "/api/settings/model-aliases",
  "/api/settings/multi-model",
  "/api/settings/pinned-models",
  "/api/settings/embedding-model",
  "/api/settings/vram-budget",
  "/api/settings/model-memory",
  "/api/settings/sandbox",
  "/api/settings/hub",
  "/api/settings/developer-mode",
  "/api/system",
  "/api/inference/status",
  "/api/inference/loaded-models",
  "/v1/models",
]

export type ReconDb = Database

export interface ReconPath {
  path: string
  source: string
  hits: number
  fails: number
  lastUsedAt: string | null
  enabled: boolean
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS recon_paths (
  path TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'seed',
  added_at TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  fails INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

export function openReconDb(file: string): ReconDb {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  db.exec(SCHEMA)
  return db
}

export function seedIfEmpty(db: ReconDb): number {
  const row = db.query("SELECT COUNT(*) AS n FROM recon_paths").get() as { n: number }
  if (row.n > 0) return 0
  const insert = db.prepare(
    "INSERT OR IGNORE INTO recon_paths (path, source, added_at) VALUES (?, 'seed', ?)",
  )
  const now = new Date().toISOString()
  for (const path of DEFAULT_SEED) insert.run(path, now)
  return DEFAULT_SEED.length
}

/** Enabled paths, ranked by success rate (Laplace-smoothed) then exposure. */
export function listPaths(db: ReconDb, limit = 64): string[] {
  const rows = db
    .query(
      `SELECT path FROM recon_paths WHERE enabled = 1
       ORDER BY (hits + 1.0) / (hits + fails + 2.0) DESC, (hits + fails) DESC, path ASC
       LIMIT ?`,
    )
    .all(limit) as { path: string }[]
  return rows.map((row) => row.path)
}

export function listPathsDetailed(db: ReconDb): ReconPath[] {
  return db
    .query(
      `SELECT path, source, hits, fails, last_used_at AS lastUsedAt, enabled
       FROM recon_paths
       ORDER BY (hits + 1.0) / (hits + fails + 2.0) DESC, (hits + fails) DESC, path ASC`,
    )
    .all() as unknown as ReconPath[]
}

export function addPath(db: ReconDb, path: string, source = "manual"): boolean {
  if (typeof path !== "string" || !path.startsWith("/")) return false
  db.prepare(
    "INSERT OR IGNORE INTO recon_paths (path, source, added_at) VALUES (?, ?, ?)",
  ).run(path, source, new Date().toISOString())
  return true
}

export function removePath(db: ReconDb, path: string): boolean {
  return db.prepare("DELETE FROM recon_paths WHERE path = ?").run(path).changes > 0
}

export function recordResult(db: ReconDb, path: string, ok: boolean): void {
  db.prepare(
    `UPDATE recon_paths
     SET hits = hits + ?, fails = fails + ?, last_used_at = ?
     WHERE path = ?`,
  ).run(ok ? 1 : 0, ok ? 0 : 1, new Date().toISOString(), path)
}

/** The whole engage state (state, proposals, lock) lives in the kv table. */
export function jsonStorage(db: ReconDb): JsonStorage {
  return {
    async get(key: string): Promise<unknown> {
      const row = db.query("SELECT value FROM kv WHERE key = ?").get(key) as
        | { value: string }
        | null
      if (!row) return undefined
      try {
        return JSON.parse(row.value)
      } catch {
        return undefined
      }
    },
    async set(key: string, value: unknown): Promise<void> {
      db.prepare(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(key, JSON.stringify(value ?? null))
    },
  }
}

/** One-time migration: pull legacy plugin-storage state into the SQLite kv. */
export async function migrateLegacy(
  legacy: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    scan(options: { prefix: string }): Promise<{ entries: readonly { key: string; value: unknown }[] }>
  },
  kv: JsonStorage,
): Promise<number> {
  let moved = 0
  const existingState = await kv.get(STATE_KEY)
  if (existingState == null) {
    const legacyState = await legacy.get(STATE_KEY)
    if (legacyState != null) {
      await kv.set(STATE_KEY, legacyState)
      moved++
    }
  }
  const legacyProposals = await legacy.scan({ prefix: TASK_PREFIX })
  for (const entry of legacyProposals.entries) {
    if ((await kv.get(entry.key)) == null) {
      await kv.set(entry.key, entry.value)
      moved++
    }
  }
  return moved
}
