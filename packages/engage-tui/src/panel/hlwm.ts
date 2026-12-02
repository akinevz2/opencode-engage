/** herbstclient plumbing for the fleet manager: every window action the
 * panel dispatches goes through here — direct verbs plus a named hlwm hook
 * so other machinery (autostart hook loops, the orchestrator) can observe
 * fleet interactions. */
import { execFileSync, spawn as nodeSpawn } from "node:child_process"

/** Synchronous herbstclient read/command; null on any failure. */
export function hc(args: string[]): string | null {
  try {
    return execFileSync("herbstclient", args, { encoding: "utf8", timeout: 5000 }).trim()
  } catch {
    return null
  }
}

/** Detached herbstclient (fire-and-forget, never stalls the render loop). */
export function hcAsync(args: string[]): void {
  const child = nodeSpawn("herbstclient", args, { detached: true, stdio: "ignore" })
  child.unref()
}

/** Dispatches a named hlwm hook with arguments — the fleet's public event
 * surface: `herbstclient -i` listeners receive `engage_fleet_focus <key>
 * <winid>` etc. */
export function emitHook(name: string, ...args: string[]): void {
  hcAsync(["emit_hook", name, ...args])
}

export interface HlwmClient {
  winid: string
  pid?: number
  title?: string
  tag?: string
}

/** Reads one client attribute through the typed attr tree (single leaf →
 * direct herbstclient per the repo doctrine). */
export function clientAlive(winid: string): boolean {
  return winid.startsWith("0x") && hc(["attr", `clients.${winid}.winid`]) === winid
}

/** The currently focused client's winid, or null. */
export function focusedWinid(): string | null {
  return hc(["attr", "clients.focus.winid"])
}

/** Focuses (and raises) a client; safe with a stale winid. */
export function focusClient(winid: string): boolean {
  if (!clientAlive(winid)) return false
  return hc(["jumpto", winid]) !== null
}

/** OC-titled clients, any tag — the panel's focus-back picks the most
 * recently used one (mains.json ranks them; this is the fallback). */
export function findMainAgentCandidates(): string[] {
  const found: string[] = []
  for (let i = 1; i <= 30; i++) {
    const name = hc(["attr", `tags.${i}.name`])
    if (!name) break
    const dump = hc(["dump", name]) ?? ""
    for (const winid of dump.match(/0x[0-9a-f]+/g) ?? []) {
      if (found.includes(winid)) continue
      const title = hc(["attr", `clients.${winid}.title`]) ?? ""
      if (title.startsWith("OC |")) found.push(winid)
    }
  }
  return found
}
