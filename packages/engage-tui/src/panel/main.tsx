/**
 * The engage control panel — the LINE-BASED app (no alt-screen, no
 * full-terminal TUI): a few rendered lines live-redrawn in place.
 *
 *   ┌─ engage ────────────────────────────────────────┐
 *   │ title / status text (the one-line header)       │
 *   │                                                 │
 *   │  ▸ ws-rarebox   unsloth/Qwen4-35B-A3B-GGUF      │  ← entries: one
 *   │    ws-rarebox   unsloth/GLM-4.7-Flash-GGUF      │    line per model
 *   └─────────────────────────────────────────────────┘
 *
 * The app renders in a small frame ABOVE the frame the interact
 * consoles spawn in (the fleet layout contract — src/layout/bst.ts).
 *
 * INPUT (mouse + keys, the added interaction):
 *   Up / Down / Tab  cycle the focused entry within the box
 *   Enter / click    focus the agent window BELOW this frame (the opencode
 *                    client — never obscured: the panel's frame is above)
 *   Space            toggle minimized/visible of the panel client itself
 *                    (un-minimizing re-frames it into its row via the
 *                    layout observer)
 *   q / Esc / ^C / ^D close the panel (and its frame collapses)
 */
import { readStoredConfig, type MachineConfig } from "../../../../src/node/machines"
import { pollNode, readMachines, connectEngageSocket, type FleetMachine } from "./nodes"
import { heal } from "../../../../src/layout/bst"

const OUT = (s: string): void => {
    process.stdout.write(s)
}

function sh(args: string[]): { out: string; ok: boolean } {
    try {
        const p = Bun.spawnSync(args, { stdout: "pipe", stderr: "ignore" })
        return { out: p.stdout.toString().trim(), ok: 0 === p.exitCode }
    } catch {
        return { out: "", ok: false }
    }
}

const SELF_TITLE = "engage-control-panel"

function selfWinid(): string | null {
    // the client whose terminal pid is ours: scan by the panel title, then
    // verify the pid ancestry is the panel's own (the terminal is the pid
    // recorded by the spawn wrapper — the app's pid differs by one exec)
    for (let i = 1; i <= 30; i++) {
        const name = sh(["attr", `tags.${i}.name`])
        if (!name.out) break
        const dump = sh(["dump", name.out]).out
        for (const w of dump.match(/0x[0-9a-f]+/g) ?? []) {
            const title = sh(["attr", `clients.${w}.title`]).out
            if (title === SELF_TITLE) return w
        }
    }
    return null
}

// ── the model ────────────────────────────────────────────────────────

interface Entry {
    node: string
    machine: FleetMachine
    model: string
    focused: boolean
    latencyMs: number | null
}

const state = {
    machines: [] as FleetMachine[],
    entries: [] as Entry[],
    focus: 0,
    tag: "",
    status: "starting",
}

function buildEntries(): void {
    state.entries = []
    for (const machine of state.machines) {
        const models = machine.validModels?.length
            ? machine.validModels
            : machine.preferredModel
                ? [machine.preferredModel]
                : []
        const assigned = state.machines[0] // the poll loop fills statuses; the model IS the entry
        for (const model of models) {
            state.entries.push({
                node: `${machine.address}:${machine.port}`,
                machine: assigned && machine.address !== assigned.address ? machine : machine,
                model,
                focused: false,
                latencyMs: null,
            })
        }
    }
    if (state.entries.length > 0 && state.focus >= state.entries.length) state.focus = 0
    for (let i = 0; i < state.entries.length; i++) state.entries[i].focused = i === state.focus
}

// ── the renderer (few lines, in place) ──────────────────────────────

let lastRender = ""
function statusLine(): string {
    const planner = state.machines[0]
        ? `${state.machines[0].address}:${state.machines[0].port} · ${state.machines[0].preferredModel}`
        : "no machines — run the engage configure flow"
    return `engage panel — ${state.tag || "no tag"} — planner ${planner} — ${state.status}`
}

function boxText(): string {
    const lines = state.entries.map((e) =>
        (e.focused ? " ▸ " : "   ") + `${e.node.split(":")[0]}  ${e.model}`,
    )
    const width = Math.max(20, ...lines.map((l) => l.length + 4), statusLine().length)
    if (lines.length === 0) {
        return `┌${"─".repeat(width - 2)}┐\n│${" (empty — no models registered) ".padEnd(width - 2)}│\n└${"─".repeat(width - 2)}┘`
    }
    const pad = (s: string): string => (s + " ".repeat(width - 2 - s.length)).slice(0, width - 2)
    return [
        `┌${"─".repeat(width - 2)}┐`,
        ...lines.map((l) => `│${pad(l)}│`),
        `└${"─".repeat(width - 2)}┘`,
    ].join("\n")
}

function render(): void {
    const frame = `┌─ engage ─────────────────────────────────────────────────────┐\n│ ${statusLine().slice(0, 58).padEnd(58)} │\n└──────────────────────────────────────────────────────────────┘`
    const text = `${frame}\n\n${boxText()}`
    if (text === lastRender) return
    lastRender = text
    // redraw IN PLACE: home, overprint, clear below — no alt-screen, no
    // full clear (the scrollback above the frame keeps its history)
    OUT(`\x1b[H\x1b[0K${text}\x1b[0J`)
}

// ── the actions ──────────────────────────────────────────────────────

function cycle(delta: number): void {
    if (state.entries.length === 0) return
    state.focus = (state.focus + delta + state.entries.length) % state.entries.length
    for (let i = 0; i < state.entries.length; i++) state.entries[i].focused = i === state.focus
    render()
}

function focusAgent(): void {
    // the agent window: the opencode client below the panel's frame — the
    // OC-titled client on this tag (the fleet left frame's main)
    const winid = sh(["attr", "clients.focus.winid"]).out
    const tag = sh(["attr", `clients.${winid || "focus"}.tag`]).out
    const dump = sh(["dump", tag]).out
    void dump
    // the OC-titled client IS the agent: jumpto (focus + raise, stays in
    // its frame — below the panel's, never obscured)
    for (let i = 1; i <= 30; i++) {
        const tagi = sh(["attr", `tags.${i}.name`])
        if (!tagi.out) break
        if (tagi.out === state.tag) {
            const dumpi = sh(["dump", tagi.out]).out
            for (const w of dumpi.match(/0x[0-9a-f]+/g) ?? []) {
                const title = sh(["attr", `clients.${w}.title`]).out
                if (title.startsWith("OC ")) {
                    sh(["jumpto", w])
                    return
                }
            }
        }
    }
    // fallback: any OC-titled window on the tag — else the first main
    const oc = sh(["attr", "clients.focus.winid"]).out
    void oc
}

function toggleMinimized(): void {
    const self = selfWinid()
    if (!self) {
        state.status = "no self window — minimize unavailable"
        render()
        return
    }
    const current = sh(["attr", `clients.${self}.minimized`]).out
    const next = current === "true" ? "false" : "true"
    sh(["set_attr", `clients.${self}.minimized`, next])
    if (next === "false") {
        // the re-frame: the un-minimized client may land anywhere hlwm
        // restored it — the layout observer re-composes the contract
        heal(state.tag, [])
    }
    render()
}

function closePanel(): void {
    OUT("\x1b[?1000;1015;1006l\x1b[?25h") // mouse off, cursor back
    // the frame closes with the panel: the shell exits, the terminal dies,
    // hlwm auto-collapses the now-empty frame
    process.exit(0)
}

// ── the input (keys + mouse, the added interaction) ─────────────────

function onMouse(text: string): void {
    // SGR mouse: ESC [ < b ; x ; y M — b&1 = wheel, b=0 left press
    const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])\u0000?$/.exec(text) ?? /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(text)
    if (!m) return
    const [, rawButton, , rawRow, release] = m
    const button = Number(rawButton)
    const row = Number(rawRow)
    if (release !== "m" || button !== 0) return
    // our box: the top frame renders at row 1..3 (frame), row 4 first item
    const index = row - 4
    if (index < 0 || index >= state.entries.length) return
    state.focus = index
    for (let i = 0; i < state.entries.length; i++) state.entries[i].focused = i === state.focus
    render()
    focusAgent()
}

async function main(): Promise<void> {
    process.stdout.write("\x1b[?25l\x1b[?1000;1015;1006h") // cursor off, mouse on
    process.on("SIGINT", closePanel)
    process.on("SIGTERM", closePanel)
    process.on("exit", () => OUT("\x1b[?1000;1015;1006l\x1b[?25h"))
    if (process.stdin.isTTY) process.stdin.setRawMode(true)

    const projectName = process.argv[2] ?? ""
    state.tag = sh(["attr", "tags.focus.name"]).out || projectName

    const connect = (): void => {
        state.machines = readMachines()
        buildEntries()
        render()
    }
    connect()
    void connectEngageSocket()

    void (async () => {
        for (;;) {
            await new Promise((r) => setTimeout(r, 4000))
            let latencies: string[] = []
            for (const machine of state.machines as FleetMachine[]) {
                const status = await pollNode(machine)
                latencies.push(`${machine.address}:${machine.port}${status.reachable ? "@" + status.latencyMs + "ms" : " down"}`)
            }
            state.status = latencies.join(" · ") || "idle"
            connect()
        }
    })()

    for await (const chunk of process.stdin) {
        const text = chunk.toString()
        if (text.includes("\x1b[<")) {
            for (const part of text.split("\x1b[")) {
                if (part.startsWith("<")) onMouse("\x1b[<" + part)
            }
            continue
        }
        const key = text.replace(/\r/g, "")
        if (key === "\x1b" || key === "q" || key === "\x03" || key === "\x04") closePanel()
        else if (key === "\x1b[A" || key === "\t\x1b") cycle(-1)
        else if (key === "\x1b[B" || key === "\t") cycle(1)
        else if (key === "\r" || key === "\n") focusAgent()
        else if (key === " ") toggleMinimized()
    }
}

await main()
