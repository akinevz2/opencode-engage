/** hlwm screen placement: where a client sits in the tiling tree, and its
 * position relative to the controlling opencode client. Tree reads go
 * through `herbstclient dump` (one round trip for the whole subtree — the
 * repo doctrine: tree-shaped reads, not per-leaf queries). */
import { execFileSync, spawn as nodeSpawn } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { logger } from "../infra/log"

/** Synchronous herbstclient read/command; null on any failure.
 *
 * A probe miss is a catastrophic-failure signal — COLLECTED as a log event
 * (never silenced, never leaked raw to the terminal). Callers handle the
 * null return. */
export function hc(args: string[]): string | null {
  try {
    const out = execFileSync("herbstclient", args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
    return out
  } catch (e) {
    const stderr = (e as { stderr?: Buffer }).stderr?.toString().trim()
    logger.warn("hlwm", `probe miss: herbstclient ${args.join(" ")}`, stderr ? { stderr } : undefined)
    return null
  }
}

/** Detached herbstclient (fire-and-forget — never stalls a tool call). */
export function hcAsync(args: string[]): void {
  const child = nodeSpawn("herbstclient", args, { detached: true, stdio: "ignore" })
  child.unref()
}

// ── window helpers ───────────────────────────────────────────────────────────

export function clientAlive(winid: string): boolean {
  return winid.startsWith("0x") && hc(["attr", `clients.${winid}.winid`]) === winid
}

export function clientTitle(winid: string): string | null {
  return hc(["attr", `clients.${winid}.title`])
}

export function clientPid(winid: string): number {
  return Number(hc(["attr", `clients.${winid}.pid`]) ?? 0) || 0
}

/** The focused client's winid, or null. */
export function focusedWinid(): string | null {
  return hc(["attr", "clients.focus.winid"])
}

export function clientFloating(winid: string): boolean {
  return hc(["attr", `clients.${winid}.floating`]) === "true"
}

/** Terminates one SPECIFIC, OWNED client by terminating its process tree —
 * `herbstclient close` is FORBIDDEN in this plugin (raw blind close killed
 * wrong windows before; the pty close also races). The WM's `destroy` event
 * is the source of truth: kill the pid, the terminal exits, the destroy
 * hook arrives, the registry reacts. */
export function terminateClient(winid: string): boolean {
  if (!clientAlive(winid)) return false
  const pid = clientPid(winid)
  if (!pid) return false
  terminate(pid) // TERM, then KILL
  return true
}

// ── tiling tree ──────────────────────────────────────────────────────────────

export interface FrameNode {
  type: "split" | "clients"
  layout: string | null
  children: FrameNode[]
  /** The client winids directly inside (only for `clients` frames). */
  clients: string[]
}

/** Parses one hlwm dump s-expression: `(clients horizontal:0 0x1 0x2)` /
 * `(split horizontal:0.5:0 (clients ...) (clients ...))`. */
export function parseDump(text: string): FrameNode | null {
  const tokens = text.match(/\(|\)|[^\s()]+/g) ?? []
  let pos = 0
  const parseNode = (): FrameNode | null => {
    if (tokens[pos] !== "(") return null
    pos++
    const head = tokens[pos++] ?? ""
    const type: FrameNode["type"] = head === "clients" || head === "split" ? head : "clients"
    const node: FrameNode = { type, layout: null, children: [], clients: [] }
    // the first argument of both frame kinds is the layout spec
    if (tokens[pos] && !tokens[pos].startsWith("(")) node.layout = tokens[pos++]
    if (type === "clients") {
      while (pos < tokens.length && tokens[pos] !== ")") {
        const t = tokens[pos++]
        if (t?.startsWith("0x")) node.clients.push(t)
      }
    } else {
      while (pos < tokens.length && tokens[pos] !== ")") {
        const child = parseNode()
        if (!child) break
        node.children.push(child)
      }
    }
    if (tokens[pos] === ")") pos++
    return node
  }
  const root = parseNode()
  return root?.type === "clients" || root?.type === "split" ? root : null
}

/** Finds the frame path ("root", "root.0", "root.1.0", …) containing the
 * winid. The index chain follows hlwm's child indexing (the split order in
 * the dump). */
export function findFramePath(root: FrameNode, winid: string): string | null {
  const walk = (node: FrameNode, path: string): string | null => {
    if (node.clients.includes(winid)) return path || "root"
    for (let i = 0; i < node.children.length; i++) {
      const found = walk(node.children[i], path ? `${path}.${i}` : String(i))
      if (found) return found
    }
    return null
  }
  return walk(root, "")
}

/** The tag a client lives on (clients.<w>.tag is read-only in this build). */
export function tagOfClient(winid: string): string | null {
  return hc(["attr", `clients.${winid}.tag`])
}

/** Whether a tag with this name currently exists. */
export function tagExists(name: string): boolean {
  for (let i = 1; i <= 30; i++) {
    const tag = hc(["attr", `tags.${i}.name`])
    if (!tag) break
    if (tag === name) return true
  }
  return false
}

/** All hlwm clients whose title starts with the prefix — the fallback for
 * windows spawned outside the tracked flow (manual spawns, crash recovery). */
export function findClientsByTitle(prefix: string): string[] {
  const found: string[] = []
  for (let i = 1; i <= 30; i++) {
    const tag = hc(["attr", `tags.${i}.name`])
    if (!tag) break
    const dump = hc(["dump", tag]) ?? ""
    for (const winid of dump.match(/0x[0-9a-f]+/g) ?? []) {
      if (found.includes(winid)) continue
      const title = hc(["attr", `clients.${winid}.title`]) ?? ""
      if (title.startsWith(prefix)) found.push(winid)
    }
  }
  return found
}

/** Signal-0 liveness probe. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Kills a process politely (TERM, then KILL). */
export function terminate(pid?: number): void {
  if (!pid) return
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(pid, signal)
    } catch {
      return // already gone
    }
  }
}

/** Focuses (and raises) a client; safe with a stale winid. */
export function focusClient(winid: string): boolean {
  if (!clientAlive(winid)) return false
  return hc(["jumpto", winid]) !== null
}

/** The opencode instance running INSIDE a terminal client: walks the
 * process tree down from the terminal's pid and returns the first
 * descendant whose argv[0] is the opencode binary (the TUI or `opencode
 * mini`). The panel process (`opencode-engage-panel`) never matches. */
export function findOpencodeChild(terminalPid: number): number | null {
  if (!terminalPid) return null
  try {
    const children = new Map<number, { ppid: number; argv0: string }>()
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8")
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
        const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8")
        const argv0 = cmdline.split("\0")[0] ?? ""
        children.set(Number(entry), { ppid, argv0 })
      } catch {
        /* vanished mid-scan */
      }
    }
    const isOpencode = (argv0: string): boolean =>
      argv0 === "opencode" || argv0.endsWith("/opencode")
    // BFS from the terminal down; the opencode instance may sit below a shell
    const queue = [terminalPid]
    const seen = new Set<number>([terminalPid])
    while (queue.length > 0) {
      const current = queue.shift() as number
      for (const [pid, info] of children) {
        if (seen.has(pid) || info.ppid !== current) continue
        if (isOpencode(info.argv0)) return pid
        seen.add(pid)
        queue.push(pid)
      }
    }
    return null
  } catch {
    return null
  }
}

/** Focuses an EMPTY frame on the current tag, if one exists: walks the tiling
 * tree, finds a leaf with no clients, and sets each ancestor split's
 * selection along its path — after removing a frame the insertion point must
 * be re-focused so new clients land in the right slot. */
export function focusEmptyFrame(): boolean {
  const walk = (path: string): string | null => {
    const splitType = hc(["attr", `tags.focus.tiling.${path}.split_type`])
    if (!splitType) {
      const count = Number(hc(["attr", `tags.focus.tiling.${path}.client_count`]) ?? "-1")
      return count === 0 ? path : null
    }
    for (let i = 0; i < 4; i++) {
      const child = `${path}.${i}`
      const exists = hc(["attr", `tags.focus.tiling.${child}.index`])
      if (exists === null) break
      const found = walk(child)
      if (found) {
        hc(["attr", `tags.focus.tiling.${path}.selection`, String(i)])
        return found
      }
    }
    return null
  }
  return walk("root") !== null
}

// ── placement ────────────────────────────────────────────────────────────────

export interface PlacementResult {
  tag: string
  framePath: string
  relativeToMain: "left" | "right" | "above" | "below" | "same-frame" | "other-tag" | "unknown"
  focused: boolean
  floating: boolean
}

/** Resolves one client's placement relative to the controlling opencode
 * client (the fleet's spatial vocabulary: tag, frame, relative position). */
export function resolvePlacement(winid: string, mainWinid?: string | null): PlacementResult {
  const tag = tagOfClient(winid) ?? ""
  const focused = focusedWinid() === winid
  const floating = clientFloating(winid)
  const base: PlacementResult = { tag, framePath: "", relativeToMain: "unknown", focused, floating }
  if (!tag) return base

  const mainTag = mainWinid ? tagOfClient(mainWinid) : null
  if (mainWinid && mainTag && mainTag !== tag) return { ...base, relativeToMain: "other-tag" }

  const root = parseDump(hc(["dump", tag]) ?? "")
  if (!root) return base
  const framePath = findFramePath(root, winid) ?? ""
  const mainPath = mainWinid ? findFramePath(root, mainWinid) : null
  let relativeToMain: PlacementResult["relativeToMain"] = "unknown"
  if (mainPath == null) {
    relativeToMain = "unknown"
  } else if (mainPath === framePath) {
    relativeToMain = "same-frame"
  } else {
    // walk the common prefix; the first differing sibling index decides the
    // direction (hlwm children are ordered: 0 left/top, 1 right/bottom)
    const a = framePath.split(".")
    const b = mainPath.split(".")
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    const splitNode = walkTo(root, a.slice(0, i).join("."))
    const horizontal = splitNode?.layout?.startsWith("horizontal")
    const myIdx = Number(a[i])
    const mainIdx = Number(b[i])
    if (Number.isFinite(myIdx) && Number.isFinite(mainIdx)) {
      if (horizontal) relativeToMain = myIdx < mainIdx ? "left" : "right"
      else relativeToMain = myIdx < mainIdx ? "above" : "below"
    }
  }
  return { tag, framePath, relativeToMain, focused, floating }
}

function walkTo(node: FrameNode, path: string): FrameNode | null {
  if (!path || path === "root") return node
  let current = node
  for (const idx of path.split(".")) {
    const child = current.children[Number(idx)]
    if (!child) return null
    current = child
  }
  return current
}
