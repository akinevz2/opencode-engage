/** The remote-node machine store: machine descriptors, the persisted config
 * (singleton SQLite kv), and token resolution. The NODE side of the
 * plugin's managed resources. */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"

/** One inference node's serving endpoint. */
export interface Endpoint {
  base: string
  key: string
}

export interface MachineConfig {
  address: string
  port: number
  /** raw token, or an "env:NAME" reference resolved at runtime */
  token?: string
  vramGb?: number
  gpuName?: string
  /** LEGACY field: roles are no longer derived (the static role list is
   * assigned at runtime via fleet_assign). Read-only compatibility for
   * older stored configs. */
  role?: "planner" | "implementer"
  preferredModel: string
  /** The operator-confirmed VALID model set for this node — first entry is
   * the primary; the rest are fallbacks engaged on a measured high error
   * rate. Absent → the probed `models` list is the set. */
  validModels?: string[]
  /** the `provider/model` an `opencode mini` console binds to (requires the
   * node registered as an opencode provider; absent → unbound console) */
  miniModel?: string
  models: string[]
}

export interface RoleAssignment {
  role: string
  model: string
  ts: string
}

export interface EngageConfigStore {
  machines: MachineConfig[]
  /** operator-assigned roles per node (`address:port`) — persists across
   * restarts; resolveConfig consults this BEFORE the legacy role fields. */
  assignments?: Record<string, RoleAssignment>
}

const CONFIG_KEY = "config"

/** Reads the machine configuration persisted by the configure flow in the
 * singleton SQLite store (the engage kv table). */
export function readStoredConfig(dbPath?: string): EngageConfigStore | null {
  try {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
    const file = dbPath ?? `${homedir()}/.local/state/opencode-engage/engage.db`
    const db = new Database(file, { readonly: true })
    const row = db.query("SELECT value FROM kv WHERE key = ?").get(CONFIG_KEY) as
      | { value: string }
      | null
    db.close()
    if (!row) return null
    const parsed = JSON.parse(row.value) as EngageConfigStore
    return Array.isArray(parsed?.machines) && parsed.machines.length > 0 ? parsed : null
  } catch {
    return null
  }
}

export function saveStoredConfig(store: EngageConfigStore, dbPath?: string): void {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
  const file = dbPath ?? `${homedir()}/.local/state/opencode-engage/engage.db`
  const db = new Database(file)
  db.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    CONFIG_KEY,
    JSON.stringify(store),
  )
  db.close()
}

/** "env:NAME" resolves against the process environment; "file:PATH" reads
 * the first line of a token file. Raw values pass through. */
export function resolveToken(token?: string): string {
  if (!token) return ""
  if (token.startsWith("env:")) {
    const value = process.env[token.slice(4)] ?? ""
    if (!value) console.warn(`opencode-engage: token reference "${token}" resolved to empty`)
    return value
  }
  if (token.startsWith("file:")) {
    try {
      return readFileSync(token.slice(5).replace(/^~/, homedir()), "utf8").trim()
    } catch {
      return ""
    }
  }
  return token
}

/** Legacy fallback: the stray token file (pre-exports.d era). */
export function readTokenFile(path?: string): string {
  const file = path ?? `${homedir()}/token.ws-minifridge`
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}
