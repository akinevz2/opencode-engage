/** Structured JSONL logging for EVERY engage process (plugin, daemon, CLI,
 * panel) — background signals COLLECT to the log file; the terminal is for
 * the operator's output only.
 *
 * Doctrine: a probe miss is a catastrophic-failure signal — it is COLLECTED
 * here (never silenced, never leaked raw to the terminal). Level gate:
 * OPENCODE_ENGAGE_LOG_LEVEL=debug|info|warn|error (default info). */
import { appendFileSync, mkdirSync, statSync, renameSync, openSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const STATE_DIR = () =>
  process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`

export const logFile = (): string => join(STATE_DIR(), "engage.log")
const MAX_BYTES = 2 * 1024 * 1024

export type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

function minLevel(): number {
  const configured = (process.env.OPENCODE_ENGAGE_LOG_LEVEL ?? "info") as LogLevel
  return LEVELS[configured] ?? LEVELS.info
}

function rotateIfNeeded(): void {
  try {
    if (statSync(logFile()).size > MAX_BYTES) {
      renameSync(logFile(), `${logFile()}.1`)
    }
  } catch {
    /* no file yet — nothing to rotate */
  }
}

function emit(level: LogLevel, component: string, message: string, data?: Record<string, unknown>): void {
  if (LEVELS[level] < minLevel()) return
  try {
    mkdirSync(STATE_DIR(), { recursive: true })
    rotateIfNeeded()
    const entry = { ts: new Date().toISOString(), level, component, message, ...(data ? { data } : {}) }
    appendFileSync(logFile(), `${JSON.stringify(entry)}\n`)
  } catch {
    /* logging is best-effort — never crash the caller */
  }
}

export const logger = {
  debug: (component: string, message: string, data?: Record<string, unknown>) => emit("debug", component, message, data),
  info: (component: string, message: string, data?: Record<string, unknown>) => emit("info", component, message, data),
  warn: (component: string, message: string, data?: Record<string, unknown>) => emit("warn", component, message, data),
  error: (component: string, message: string, data?: Record<string, unknown>) => emit("error", component, message, data),
  logStderrFd,
}

/** A stderr sink for DETACHED processes (the daemon, the console wrapper):
 * pass its fd as the child's stdio[2] so uncaught output collects in the
 * log file instead of leaking anywhere. */
export function logStderrFd(): number {
  try {
    mkdirSync(STATE_DIR(), { recursive: true })
    return openSync(logFile(), "a")
  } catch {
    return 0 // 0 is never a valid opened fd for stdio use; falls back to ignore
  }
}
