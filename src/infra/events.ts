import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type EventHost = "ws-rarebox" | "ws-minifridge" | "operator"

export interface EngageEvent {
  ts: string
  host: EventHost
  kind: string
  role: string
  text: string
}

export function eventsPath(): string {
  return (
    process.env.OPENCODE_ENGAGE_EVENTS ??
    `${process.env.HOME}/.local/state/opencode-engage/events.jsonl`
  )
}

/** Appends one event to the JSONL stream the TUI tails. */
export function emitEvent(host: EventHost, kind: string, role: string, text: string): void {
  try {
    const file = eventsPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(
      file,
      JSON.stringify({ ts: new Date().toISOString(), host, kind, role, text: String(text) }) + "\n",
    )
  } catch {
    /* event logging is best-effort */
  }
}
