import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"

const NOTIF_DIR = "/tmp/opencode/notifications"
const CHAT_WIN = `${NOTIF_DIR}/chat-winid`

/**
 * Desktop notification with a click-to-return-to-chat action.
 * Follows the hlwm-notifications conventions: backgrounded dunstify, no -r,
 * falls back to a plain notification (or a no-op) when hlwm is absent.
 */
export function notifyProposal(title: string, body: string): void {
  if (!process.env.DISPLAY) return
  try {
    const chatWin = existsSync(CHAT_WIN) ? readFileSync(CHAT_WIN, "utf8").trim() : ""
    const script = chatWin
      ? `dunstify -t 0 --action="back_chat,Back to opencode chat" ${shellQuote(`unsloth-engage: ${title}`)} ${shellQuote(body)}; herbstclient jumpto ${shellQuote(chatWin)} 2>/dev/null`
      : `dunstify -t 0 ${shellQuote(`unsloth-engage: ${title}`)} ${shellQuote(body)}`
    spawn("bash", ["-c", script], { detached: true, stdio: "ignore" }).unref()
  } catch {
    /* notifications are best-effort */
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}
