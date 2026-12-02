import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"

const NOTIF_DIR = "/tmp/opencode/notifications"
const CHAT_WIN = `${NOTIF_DIR}/chat-winid`
const MONITOR_FILE = `${process.env.HOME}/.local/state/opencode-engage/monitor.json`

interface MonitorRecord {
  pid: number
  winid: string
  ts?: string
}

function readMonitor(): MonitorRecord | null {
  try {
    const record = JSON.parse(readFileSync(MONITOR_FILE, "utf8")) as MonitorRecord
    return record?.winid ? record : null
  } catch {
    return null
  }
}

/**
 * Desktop notification with a click-to-return action.
 *
 * Engaged mode (a project is running and its companion terminal is
 * registered): the opencode window is UNTRACKED from the notification list —
 * the callback jumps focus to the project's companion terminal instead.
 * Fallback: the legacy back-to-chat action. Follows the hlwm-notifications
 * conventions: backgrounded dunstify, no -r, guarded fallbacks.
 */
export function notifyProposal(title: string, body: string): void {
  if (!process.env.DISPLAY) return
  try {
    const monitor = readMonitor()
    if (monitor && existsSync(CHAT_WIN)) {
      // fire-and-forget: the default timeout applies (these are not
      // plugin-removed; only the paused companion notification is)
      const script = `dunstify -p -a engage -A "default,Jump to the project workspace" ${shellQuote(`engage: ${title}`)} ${shellQuote(body)}; herbstclient jumpto ${shellQuote(monitor.winid)} 2>/dev/null`
      spawn("bash", ["-c", script], { detached: true, stdio: "ignore" }).unref()
      return
    }
    const chatWin = existsSync(CHAT_WIN) ? readFileSync(CHAT_WIN, "utf8").trim() : ""
    const script = chatWin
      ? `dunstify -t 0 --action="back_chat,Back to opencode chat" ${shellQuote(`opencode-engage: ${title}`)} ${shellQuote(body)}; herbstclient jumpto ${shellQuote(chatWin)} 2>/dev/null`
      : `dunstify -t 0 ${shellQuote(`opencode-engage: ${title}`)} ${shellQuote(body)}`
    spawn("bash", ["-c", script], { detached: true, stdio: "ignore" }).unref()
  } catch {
    /* notifications are best-effort */
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}
