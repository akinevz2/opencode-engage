import type { TandemConfig } from "./config"
import { chat, chatJson, warmup } from "./unsloth"
import { RECON_SYSTEM, type Operation } from "./prompts"
import { guardOperations } from "./executor"
import { listPaths, recordResult, addPath, type ReconDb } from "./recondb"

export interface Observation {
  path: string
  status: number
  snippet: string
}

export interface ReconBundle {
  target: string
  at: string
  observations: Observation[]
  failed: string[]
}

/** Both models propose read-only probes in parallel; paths are guard-filtered. */
export async function proposePaths(
  config: TandemConfig,
  models: { rarebox: string; minifridge: string },
  goal: string,
  known: string[],
): Promise<string[]> {
  const user = `Goal: ${goal}\nKnown read-only endpoints: ${JSON.stringify(known)}\nPropose the read-only GET paths (JSON array of strings) needed to establish the current state relevant to the goal. Reply with ONLY the JSON array.`
  const results = await Promise.allSettled([
    chat(config.rarebox, models.rarebox, [
      { role: "system", content: RECON_SYSTEM },
      { role: "user", content: user },
    ], 2048, 0.1),
    chat(config.minifridge, models.minifridge, [
      { role: "system", content: RECON_SYSTEM },
      { role: "user", content: user },
    ], 2048, 0.1),
  ])
  const paths = new Set<string>(known)
  for (const result of results) {
    if (result.status !== "fulfilled") continue
    try {
      const start = result.value.indexOf("[")
      const end = result.value.lastIndexOf("]")
      if (start < 0 || end < 0) continue
      const parsed: unknown = JSON.parse(result.value.slice(start, end + 1))
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && item.startsWith("/")) paths.add(item)
        }
      }
    } catch {
      /* model contributed nothing parseable */
    }
  }
  const guard = guardOperations(
    [...paths].map((path) => ({ method: "GET", path }) as Operation),
  )
  const rejected = new Set(guard.rejected.map((r) => r.index))
  return [...paths].filter((_, index) => !rejected.has(index))
}

export function normalizeTarget(raw: string): string {
  const value = String(raw ?? "")
  if (value.includes("rarebox")) return "ws-rarebox"
  if (value.includes("minifridge")) return "ws-minifridge"
  return value || "ws-minifridge"
}

export function compactObservations(
  bundles: ReconBundle[],
  maxPerBundle = 12,
  snippetLength = 500,
): unknown[] {
  return bundles.map((bundle) => ({
    target: bundle.target,
    at: bundle.at,
    observations: bundle.observations.slice(0, maxPerBundle).map((o) => ({
      path: o.path,
      status: o.status,
      snippet: o.snippet.slice(0, snippetLength),
    })),
  }))
}

/** Executes read-only probes on the target host in parallel and feeds the DB. */
export async function runRecon(
  config: TandemConfig,
  target: string,
  paths: string[],
  db?: ReconDb | null,
): Promise<ReconBundle> {
  const endpoint = target === "ws-rarebox" ? config.rarebox : config.minifridge
  const unique = [...new Set(paths)]
  const results = await Promise.allSettled(
    unique.map(async (path) => {
      const res = await fetch(`${endpoint.base}${path}`, {
        headers: { Authorization: `Bearer ${endpoint.key}` },
        signal: AbortSignal.timeout(30_000),
      })
      const text = (await res.text()).slice(0, 1200)
      return { path, status: res.status, snippet: text }
    }),
  )
  const observations: Observation[] = []
  const failed: string[] = []
  results.forEach((result, index) => {
    const path = unique[index]
    if (result.status === "fulfilled" && result.value.status < 400) {
      observations.push(result.value)
      if (db) recordResult(db, path, true)
    } else {
      failed.push(path)
      // 404 on a proposed path teaches the DB; seeded paths stay despite one fail
      if (db && result.status === "fulfilled") recordResult(db, path, false)
    }
  })
  return { target, at: new Date().toISOString(), observations, failed }
}

/**
 * Full recon round: both models propose probes in parallel over the DB-backed
 * catalog, then the probes execute against the target. Model-proposed paths
 * that survive the guard are remembered in the DB (source: model).
 */
export async function reconRound(
  config: TandemConfig,
  models: { rarebox: string; minifridge: string },
  target: string,
  goal: string,
  db: ReconDb | null,
): Promise<ReconBundle> {
  const known = db ? listPaths(db) : []
  let proposed = known
  try {
    proposed = await proposePaths(config, models, goal, known)
  } catch {
    /* fall back to the catalog as-is */
  }
  if (db) {
    for (const path of proposed) {
      if (!known.includes(path)) addPath(db, path, "model")
    }
  }
  return runRecon(config, target, proposed, db)
}
