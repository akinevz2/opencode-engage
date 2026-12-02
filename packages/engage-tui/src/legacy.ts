#!/usr/bin/env bun
/**
 * engage-tui: live monitor for the engage delegation engine.
 *
 * Two model-stream panes (ws-rarebox | ws-minifridge) laid out side by side
 * when the window is wide, stacked when it is tall; an operator strip and a
 * steering text-entry field at the bottom. Streams are tailed from the JSONL
 * event log the engine writes (~/.local/state/opencode-engage/events.jsonl).
 */
import { openSync, readSync, fstatSync, statSync } from "node:fs"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { emitEvent } from "../../../src/infra/events"

interface EngageEvent {
  ts: string
  host: "ws-rarebox" | "ws-minifridge" | "operator"
  kind: string
  role: string
  text: string
}

const projectName = process.argv[2] ?? ""
const PROJECT_TAG = (projectName || "engage").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).slice(0, 2).join("-").slice(0, 40) || "engage"
const eventsFile = process.env.OPENCODE_ENGAGE_EVENTS ?? join(homedir(), ".local/state/opencode-engage/events.jsonl")
const REPO = process.env.OPENCODE_ENGAGE_REPO ?? `${homedir()}/development/system/opencode-engage`
const POLL_MS = 300
const FOCUS_POLL_MS = 800

// ---- ANSI helpers ----
const ALT = "\x1b[?1049h\x1b[?25l"
const RESTORE = "\x1b[?1049h\x1b[?25h\x1b[?1049l\x1b[?25h"
const CLEAR = "\x1b[2J"
const DIM = "\x1b[2m"
const CYAN = "\x1b[36m"
const MAGENTA = "\x1b[35m"
const GREEN = "\x1b[32m"
const RED = "\x1b[31m"
const BOLD = "\x1b[1m"
const RESET = "\x1b[0m"

function colorFor(ev: EngageEvent): string {
  if (ev.kind === "decision") return CYAN
  if (ev.kind === "reasoning") return DIM
  if (ev.kind === "steer" || ev.kind === "apply") return MAGENTA
  if (ev.kind === "error") return RED
  if (ev.kind === "task") return BOLD
  if (ev.kind === "note") return GREEN
  return ""
}

function truncate(text: string, width: number): string {
  if (text.length <= width) return text
  return text.slice(0, Math.max(0, width - 1)) + "…"
}

// ---- event tailing (incremental offset) ----
let offset = 0
try {
  offset = fstatSync(openSync(eventsFile, "a")).size
} catch {
  offset = 0
}

function pollEvents(): EngageEvent[] {
  const out: EngageEvent[] = []
  try {
    const size = statSync(eventsFile).size
    if (size < offset) offset = 0 // rotated/truncated
    if (size === offset) return out
    const fd = openSync(eventsFile, "r")
    const buffer = Buffer.alloc(size - offset)
    readSync(fd, buffer, 0, buffer.length, offset)
    offset += buffer.length
    for (const line of buffer.toString("utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as EngageEvent)
      } catch {
        /* partial line */
      }
    }
  } catch {
    /* file may not exist yet */
  }
  return out
}

// ---- state ----
const panes: Record<string, EngageEvent[]> = {
  "ws-rarebox": [],
  "ws-minifridge": [],
}
const operatorLines: EngageEvent[] = []
let input = ""

function pushEvent(ev: EngageEvent): void {
  if (ev.host === "operator") {
    operatorLines.push(ev)
    if (operatorLines.length > 100) operatorLines.shift()
    return
  }
  const pane = panes[ev.host] ?? panes["ws-minifridge"]
  pane.push(ev)
  if (pane.length > 500) pane.splice(0, pane.length - 500)
}

// pane titles follow the persisted machine configuration (planner vs
// implementer addresses); fallback to the generic names when unconfigured
let plannerTitle = "ws-rarebox — planner/reviewer"
let implementerTitle = "ws-minifridge — implementer"
try {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
  const db = new Database(join(homedir(), ".local/state/opencode-engage/engage.db"), { readonly: true })
  const row = db.query("SELECT value FROM kv WHERE key = 'config'").get() as { value: string } | null
  db.close()
  if (row) {
    const machines = (JSON.parse(row.value) as { machines: { address: string; role: string }[] }).machines
    const planner = machines.find((m) => m.role === "planner") ?? machines[0]
    const impl = machines.find((m) => m !== planner)
    plannerTitle = `${planner.address} — planner/reviewer`
    if (impl) implementerTitle = `${impl.address} — implementer`
    else implementerTitle = `${planner.address} — implementer`
  }
} catch {
  /* unconfigured: keep the generic titles */
}

// ---- rendering ----
let lastFrame = ""
let lastGeometry = ""

function render(): void {
  const cols = process.stdout.columns ?? 80
  const rows = process.stdout.rows ?? 24
  const sideBySide = cols >= rows * 2
  const geometry = `${cols}x${rows}`
  const parts: string[] = []

  // a full clear only when the geometry changed (flicker-free otherwise:
  // every frame paints at fixed positions over the previous one)
  if (geometry !== lastGeometry) {
    parts.push(CLEAR)
    lastGeometry = geometry
  }
  parts.push("\x1b[H")

  const operatorStrip = 3
  const gridH = rows - operatorStrip - 1
  if (sideBySide) {
    const halfW = Math.floor(cols / 2)
    drawPane(halfW, gridH, plannerTitle, panes["ws-rarebox"], 1, 1, parts, false)
    drawPane(cols - halfW + 1, gridH, implementerTitle, panes["ws-minifridge"], halfW + 1, 1, parts, false)
  } else {
    const halfH = Math.floor(gridH / 2)
    drawPane(cols, halfH, plannerTitle, panes["ws-rarebox"], 1, 1, parts, true)
    drawPane(cols, gridH - halfH + 1, implementerTitle, panes["ws-minifridge"], 1, halfH, parts, true)
  }

  // operator strip + input
  const opY = gridH + 1
  const lastOp = operatorLines.slice(-1)[0]
  const opText = lastOp ? `[${lastOp.kind}] ${truncate(lastOp.text, cols - 12)}` : "(no operator activity — steer below)"
  parts.push(`\x1b[${opY};1H${DIM}operator: ${truncate(opText, cols - 1)}\x1b[K${RESET}`)
  parts.push(`\x1b[${rows};1H${MAGENTA}steer>${RESET} ${truncate(input, cols - 8)}\x1b[K`)

  const frame = parts.join("")
  if (frame !== lastFrame) {
    lastFrame = frame
    process.stdout.write(frame)
  }
}

interface PaneLine {
  ts?: string
  text: string
}

function paneLines(events: EngageEvent[], innerW: number): PaneLine[] {
  const lines: PaneLine[] = []
  let prevKind: string | null = null
  const GUTTER = 11
  for (const ev of events.slice(-300)) {
    // streamed chunks flush with their trailing newline — strip the
    // leading/trailing runs so no phantom blank rows render between
    // paragraphs (interior blank lines are intentional formatting)
    const cleaned = ev.text.replace(/^\n+/, "").replace(/\n+$/, "")
    if (!cleaned.trim()) continue
    if (ev.kind !== prevKind) {
      lines.push({ text: `${DIM}------ ${ev.kind} ------${RESET}` })
      prevKind = ev.kind
    }
    const color = colorFor(ev)
    const wrapped = wrapText(cleaned, Math.max(16, innerW - GUTTER))
    wrapped.forEach((line, i) => {
      if (i === 0) lines.push({ ts: ev.ts.slice(11, 19), text: `${color}${line}${RESET}` })
      else lines.push({ text: `${color}${line}${RESET}` })
    })
  }
  return lines
}

function drawPane(
  w: number,
  h: number,
  title: string,
  events: EngageEvent[],
  x: number,
  y: number,
  out: string[],
  sharedGutter: boolean,
): void {
  // border
  const top = "┌" + "─".repeat(w - 2) + "┐"
  const bottom = "└" + "─".repeat(w - 2) + "┘"
  out.push(`\x1b[${y};${x}H${top}\x1b[K`)
  out.push(`\x1b[${y + h - 1};${x}H${bottom}\x1b[K`)
  const titleLine = `┤ ${truncate(title, w - 6)} ├`
  const at = x + Math.max(1, Math.floor((w - titleLine.length) / 2))
  out.push(`\x1b[${y};${at}H${titleLine}`)
  // content rows: each event is a paragraph with word-wrapped lines.
  // stacked layout: ONE shared gutter column runs down the left edge of the
  // whole TUI — a timestamp only on a paragraph's first row, saving space.
  // side-by-side layout: per-pane inline timestamps (the gutter cannot be
  // shared across columns).
  const GUTTER = 11
  const innerW = sharedGutter ? w - 14 : w - 4
  const rows = h - 2
  const lines = paneLines(events, Math.max(16, innerW - GUTTER + (sharedGutter ? 0 : 0)))
  const visible = lines.slice(-rows)
  for (let i = 0; i < rows; i++) {
    const line = visible[i] ?? { text: "" }
    if (sharedGutter) {
      const cell = line.ts ? `[${line.ts}]` : " ".repeat(10)
      out.push(`\x1b[${y + 1 + i};${x + 1}H│${DIM}${cell}${RESET}│ ${line.text}\x1b[K\x1b[${y + 1 + i};${x + w - 1}H│`)
    } else {
      const ts = line.ts ? `[${line.ts}] ` : " ".repeat(GUTTER)
      out.push(`\x1b[${y + 1 + i};${x + 1}H ${ts}${line.text}\x1b[K`)
    }
  }
}

/**
 * Re-wraps a markdown/plaintext block to the given width: greedy word wrap
 * that preserves each line's leading whitespace as the hanging indent (code
 * stays legibly indented), and hard-breaks tokens that cannot fit at all.
 */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = []
  const segments = String(text).split("\n")
  while (segments.length && !segments[0].trim()) segments.shift()
  while (segments.length && !segments[segments.length - 1].trim()) segments.pop()
  for (const raw of segments) {
    const pad = (raw.match(/^ */)?.[0] ?? "").slice(0, Math.max(0, width - 4))
    const body = raw.trim()
    if (!body) {
      out.push("")
      continue
    }
    const avail = Math.max(8, width - pad.length)
    let current = pad
    for (const word of body.split(" ")) {
      let piece = word
      while (piece.length > avail) {
        if (current.trim()) out.push(current)
        out.push(pad + piece.slice(0, avail))
        piece = piece.slice(avail)
        current = pad
      }
      if (!current.trim()) {
        current = pad + piece
      } else if (current.length + 1 + piece.length <= pad.length + avail) {
        current += " " + piece
      } else {
        out.push(current)
        current = pad + piece
      }
    }
    out.push(current)
  }
  return out
}

function submitSteer(): void {
  const text = input.trim()
  input = ""
  if (!text) return
  emitOperatorLocally(text)
  const child = spawn("bun", ["run", join(REPO, "src/cli.ts"), "steer", text], {
    cwd: REPO,
    detached: true,
    stdio: "ignore",
  })
  child.unref()
}

function emitOperatorLocally(text: string): void {
  pushEvent({ ts: new Date().toISOString(), host: "operator", kind: "steer", role: "user", text })
}

// ---- main loop (only when executed directly; imports stay side-effect free) ----
if (import.meta.main) {
process.stdout.write(ALT)
// the hlwm client title mirrors the running command: keep it identifiable
process.stdout.write(`\x1b]0;opencode-engage-tui ${projectName || "engage"}\x07`)
let running = true

// ---- workspace presence watcher ----
// when the view leaves the project tag, show a notification whose callback
// jumps focus back to the project's companion terminal; dismiss on return.
let notifFile: string | null = null
let lastFocusTag = PROJECT_TAG

function jumpBack(): void {
  try {
    spawn("bash", ["-c", `herbstclient use ${PROJECT_TAG}; herbstclient jumpto $(herbstclient attr tags.by-name.${PROJECT_TAG}.focus.winid 2>/dev/null)`], { detached: true, stdio: "ignore" }).unref()
  } catch {
    /* best-effort */
  }
}

function showPausedNotification(): void {
  notifFile = join("/tmp", `engage-jump-${process.pid}.out`)
  try {
    require("node:fs").rmSync(notifFile, { force: true })
  } catch { /* fresh */ }
  const child = spawn(
    "dunstify",
    [
      "-p",
      "-a", "engage",
      "-t", "0",
      "-A", "default,Jump to the project workspace",
      "engage: project paused",
      `${projectName || "engage"} waits on tag ${PROJECT_TAG} — click to jump back`,
    ],
    { detached: true, stdio: ["ignore", require("node:fs").openSync(notifFile, "w"), "ignore"] },
  )
  child.unref()
}

function dismissPausedNotification(): void {
  try {
    spawn("dunstctl", ["close-all"], { detached: true, stdio: "ignore" }).unref()
  } catch { /* best-effort */ }
}

function pollNotifAction(): void {
  if (!notifFile) return
  try {
    const content = require("node:fs").readFileSync(notifFile, "utf8").trim()
    if (content.includes("default")) {
      notifFile = null
      jumpBack()
    }
  } catch { /* no action yet */ }
}

function watchFocus(): void {
  let tag = ""
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
    tag = execFileSync("herbstclient", ["attr", "tags.focus.name"], { encoding: "utf8", timeout: 3000 }).trim()
  } catch {
    return
  }
  repairCompanion()
  if (tag === lastFocusTag) return
  lastFocusTag = tag
  if (tag !== PROJECT_TAG && notifFile === null) {
    showPausedNotification()
  } else if (tag === PROJECT_TAG) {
    if (notifFile !== null) dismissPausedNotification()
    notifFile = null
  }
}

// ---- companion self-repair ----
// the companion must stay on its project tag; if accidentally moved off, it
// is set back (the operator's view is restored afterwards)
let ownWinid: string | null = null
let ownRepairTag: string | null = null

function parentOf(pid: number): number | null {
  try {
    const stat = require("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8")
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
  } catch {
    return null
  }
}

function clientWithPid(pid: number): string | null {
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
    for (let i = 1; i <= 12; i++) {
      const name = execFileSync("herbstclient", ["attr", `tags.${i}.name`], { encoding: "utf8", timeout: 2000 }).trim()
      if (!name) break
      const dump = execFileSync("herbstclient", ["dump", name], { encoding: "utf8", timeout: 2000 })
      for (const w of dump.match(/0x[0-9a-f]+/g) ?? []) {
        if (execFileSync("herbstclient", ["attr", `clients.${w}.pid`], { encoding: "utf8", timeout: 2000 }).trim() === String(pid)) {
          return w
        }
      }
    }
  } catch {
    /* fall through */
  }
  return null
}

function discoverOwnWinid(): string | null {
  // the client pid belongs to alacritty; walk up the process tree until a
  // hlwm client matches
  let pid = process.pid
  for (let hop = 0; hop < 4; hop++) {
    const found = clientWithPid(pid)
    if (found) return found
    const parent = parentOf(pid)
    if (!parent) return null
    pid = parent
  }
  return null
}

function repairCompanion(): void {
  if (!ownWinid) ownWinid = discoverOwnWinid()
  if (!ownWinid) return
  const myTag = (() => {
    try {
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      return execFileSync("herbstclient", ["attr", `clients.${ownWinid}.tag`], { encoding: "utf8", timeout: 2000 }).trim()
    } catch {
      return null
    }
  })()
  if (myTag === PROJECT_TAG) {
    ownRepairTag = null
    return
  }
  if (!myTag || ownRepairTag === myTag) return // already attempted for this placement
  ownRepairTag = myTag
  const prevView = (() => {
    try {
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      return execFileSync("herbstclient", ["attr", "tags.focus.name"], { encoding: "utf8", timeout: 2000 }).trim()
    } catch {
      return null
    }
  })()
  const run = (args: string[]): void => {
    try {
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      execFileSync("herbstclient", args, { timeout: 2000, stdio: "ignore" })
    } catch {
      /* best-effort */
    }
  }
  run(["use", PROJECT_TAG])
  run(["bring", ownWinid])
  if (prevView && prevView !== PROJECT_TAG) run(["use", prevView])
  emitEvent("operator", "note", "system", `companion self-repair: moved back to ${PROJECT_TAG} (was on ${myTag})`)
}

function shutdown(): void {
  running = false
  process.stdout.write(RESTORE)
  process.exit(0)
}

try {
  (process.stdin as unknown as { setRawMode: (b: boolean) => void }).setRawMode(true)
} catch {
  /* degraded: line mode */
}
process.stdin.on("data", (chunk: Buffer) => {
  for (const byte of chunk) {
    if (byte === 3 || byte === 4) {
      shutdown()
      return
    }
    if (byte === 0x0d || byte === 0x0a) {
      submitSteer()
      continue
    }
    if (byte === 0x7f || byte === 0x08) {
      input = input.slice(0, -1)
      continue
    }
    if (byte >= 0x20 && byte < 0x7f) input += String.fromCharCode(byte)
  }
  render()
})
process.on("SIGINT", shutdown)
process.stdout.on("resize", render)

let ticker: ReturnType<typeof setInterval> | undefined
try {
  ticker = setInterval(() => {
    if (!running) return
    pollNotifAction()
    watchFocus()
    const events = pollEvents()
    if (events.length > 0) {
      for (const ev of events) pushEvent(ev)
      render()
    }
  }, POLL_MS)
} finally {
  process.on("exit", () => {
    if (ticker) clearInterval(ticker)
    process.stdout.write(RESTORE)
  })
}

render()
}
