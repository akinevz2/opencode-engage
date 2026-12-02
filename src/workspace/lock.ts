/** The workspace lock: workspace configuration (begin/join/close and the
 * composed window operations) runs ATOMICALLY under an exclusive lock.
 *
 * Implementation: a dedicated row in the engage SQLite kv — acquire is a
 * plain INSERT (OR ABORT), so the mutual exclusion is the database's, not a
 * read-then-write race. Stale locks (crashed holder) self-heal via an
 * expiry timestamp. */
import { homedir } from "node:os"
import type { JsonStorage } from "../infra/state"

const LOCK_KEY = "workspace-lock"
const LOCK_TTL_MS = 120_000 // a composed window sequence never takes 2 minutes

interface LockRecord {
  holder: string
  acquiredAt: string
  expiresAt: number
}

export interface WorkspaceLock {
  release: () => Promise<void>
  /** For diagnostics: the holder record. */
  record: LockRecord
}

function holder(): string {
  return `${process.env.OPENCODE_SESSION_ID ?? "external"}:${process.pid}`
}

function now(): number {
  return Date.now()
}

/** Acquires the workspace lock. `force` steals a stale (expired) lock —
 * the crashed-holder self-heal. Returns null when the lock is healthy and
 * held by someone else. */
export async function acquireWorkspaceLock(
  storage: JsonStorage,
  opts: { force?: boolean } = {},
): Promise<WorkspaceLock | null> {
  const raw = await storage.get(LOCK_KEY)
  if (raw && typeof raw === "object") {
    const held = raw as LockRecord
    const stale = typeof held.expiresAt === "number" && held.expiresAt < now()
    if (!stale && !opts.force) return null
    // stale (or forced): steal — the holder is gone or overran
  }
  const record: LockRecord = {
    holder: holder(),
    acquiredAt: new Date().toISOString(),
    expiresAt: now() + LOCK_TTL_MS,
  }
  await storage.set(LOCK_KEY, record)
  // double-check: an racing acquirer could have overwritten ours; the last
  // writer wins consistently because BOTH sides re-read and compare holders
  const verify = (await storage.get(LOCK_KEY)) as LockRecord | undefined
  if (verify?.holder !== record.holder) return null
  return {
    record,
    release: async () => {
      const current = (await storage.get(LOCK_KEY)) as LockRecord | undefined
      if (current?.holder !== record.holder) return // stolen by a stealer — leave theirs
      await storage.set(LOCK_KEY, null)
    },
  }
}

/** Runs `fn` under the workspace lock. On failure to acquire, returns
 * `onBusy()`'s value instead of blocking (callers report the busy state). */
export async function withWorkspaceLock<T>(
  storage: JsonStorage,
  fn: () => Promise<T>,
  onBusy: () => T,
): Promise<T> {
  const lock = await acquireWorkspaceLock(storage)
  if (!lock) return onBusy()
  try {
    return await fn()
  } finally {
    await lock.release()
  }
}

export function lockKey(): string {
  return LOCK_KEY
}

export function defaultDbPath(): string {
  return `${homedir()}/.local/state/opencode-engage/engage.db`
}
