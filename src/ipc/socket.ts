/** The engage named-socket IPC channel (the project's planned transport —
 * AF_UNIX, NO file-based interprocess communication).
 *
 * The WM event listener hosts the server on
 * `$OPENCODE_ENGAGE_STATE_DIR/ipc/engage.sock`:
 *
 *   daemon → client (newline-delimited JSON):
 *     snapshot  { consoles, mains, layout }        on connect
 *     consoles  { consoles }                        on change
 *     mains     { mains }                           on change
 *     layout    { dirty, since }                    on change
 *
 *   client → daemon (one report per connection):
 *     console-exit { node, status }   a console's mini process exited while
 *                                     its terminal client may remain
 *     layout-busy                    the plugin's composed loads begin
 *     layout-clean                   the plugin's loads are done + verified
 *     config-changed                 the machine config store changed
 *
 * The SQLite store stays the PERSISTENT record; the socket is the ONLY
 * dynamic channel. */
import { homedir } from "node:os"
import { join } from "node:path"
import { rmSync, mkdirSync } from "node:fs"
import { logger } from "../infra/log"

export interface EngageSnapshot {
  consoles: Record<string, unknown>
  mains: Record<string, unknown>
  layout: { dirty: boolean; since: string }
}

export type EngageReport =
  | { kind: "console-exit"; node: string; status: number }
  | { kind: "layout-busy" }
  | { kind: "layout-clean" }
  | { kind: "config-changed" }
  | { kind: "refresh" }

export const SOCKET_DIR = () =>
  join(process.env.OPENCODE_ENGAGE_STATE_DIR ?? `${homedir()}/.local/state/opencode-engage`, "ipc")

export function socketPath(): string {
  return join(SOCKET_DIR(), "engage.sock")
}

export interface SocketServerHandle {
  stop: () => void
  broadcast: (message: Record<string, unknown>) => void
}

/** Starts the engage socket server. `snapshot()` builds the connect-time
 * state (async — the store is the record); `onReport` dispatches client
 * reports; the returned broadcast() pushes updates to every connected
 * client. */
export function startEngageSocket(opts: {
  snapshot: () => Promise<EngageSnapshot>
  onReport: (report: EngageReport) => void | Promise<void>
}): SocketServerHandle | null {
  const path = socketPath()
  try {
    mkdirSync(SOCKET_DIR(), { recursive: true })
    rmSync(path, { force: true }) // a stale socket file is not live IPC
    const clients = new Set<unknown>()
    const write = (client: unknown, message: Record<string, unknown>): void => {
      try {
        ;(client as { write: (s: string) => void }).write(`${JSON.stringify(message)}\n`)
      } catch {
        /* the client went away — its end event cleans the set */
      }
    }
    const server = Bun.listen({
      unix: path,
      socket: {
        open(client) {
          clients.add(client)
          void opts
            .snapshot()
            .then((snapshot) => write(client, { kind: "snapshot", ...snapshot }))
            .catch(() => clients.delete(client))
        },
        data(client, data) {
          // one report per connection (newline-terminated JSON)
          const line = data.toString("utf8").split("\n")[0]
          try {
            const report = JSON.parse(line) as EngageReport
            void opts.onReport(report)
          } catch {
            /* malformed report — ignore, the connection closes */
          }
          ;(client as { end: () => void }).end()
        },
        close(client) {
          clients.delete(client)
        },
        error(_client, _error) {
          clients.delete(_client)
        },
      },
    })
    return {
      broadcast: (message) => {
        for (const client of clients) write(client, message)
      },
      stop: () => {
        server.stop(true)
        try {
          rmSync(path, { force: true })
        } catch { /* best-effort */ }
      },
    }
  } catch (e) {
    logger.error("ipc", `socket server failed on ${path}`, { error: String(e) })
    return null
  }
}

/** One-shot report from a plugin/CLI context to the daemon (no file, no
 * polling — a datagram over the named socket). Best-effort by design. */
export async function reportToDaemon(report: EngageReport): Promise<boolean> {
  try {
    const conn = await Bun.connect({
      unix: socketPath(),
      socket: {
        data() {
          /* the snapshot is irrelevant for a reporter */
        },
        close() {},
        error() {},
      },
    })
    conn.write(`${JSON.stringify(report)}\n`)
    await new Promise((resolve) => setTimeout(resolve, 50))
    conn.end()
    return true
  } catch {
    return false // the daemon is not running — reports are best-effort
  }
}
