/** The node-configuration MODAL on the panel TUI: models-to-host assignment
 * with informative model details, role assignment, and an AUTOCONFIGURE
 * button that runs the forum vote and SUGGESTS improvements before the
 * operator saves or cancels.
 *
 * NO KEYBOARD SHORTCUTS: every interaction is a clickable element — role
 * cycles on click, model cycles via ‹ › buttons, autoconfigure / save /
 * cancel are buttons. */
import { createSignal, For, Show } from "solid-js"
import { modelDetails } from "../../../../src/engine/forum"
import { logger } from "../../../../src/infra/log"
import { spawn } from "node:child_process"
import type { FleetMachine } from "./nodes"

const C = {
  fg: "#eeeeec",
  dim: "#555753",
  accent: "#729fcf",
  ok: "#73d216",
  warn: "#fce94f",
  role: "#ad7fa8",
  down: "#ef2929",
}

export interface ModalProps {
  machines: () => FleetMachine[]
  onDone: () => void
}

type Screen = "assign" | "voting" | "suggest"

const ROLES = ["planner", "implementer", "reviewer"] as const

/** The role/model selection modal: one row per node — the ROLE text cycles
 * on click, the model cycles via ‹ › click buttons; autoconfigure runs the
 * forum vote through the CLI (stdout captured) and turns the tally into a
 * SUGGESTION the operator accepts via save or discards via cancel. */
export const ConfigModal = (props: ModalProps) => {
  const [selection, setSelection] = createSignal(0)
  const [roles, setRoles] = createSignal<Record<string, string>>({})
  const [models, setModels] = createSignal<Record<string, string>>({})
  const [screen, setScreen] = createSignal<Screen>("assign")
  const [tallyText, setTallyText] = createSignal("")
  const [suggestion, setSuggestion] = createSignal<{ node: string; role: string; model: string; note: string }[]>([])
  const [status, setStatus] = createSignal("")

  const machines = () => props.machines()
  const keyOf = (m: FleetMachine): string => `${m.address}:${m.port}`
  const roleOf = (key: string): string => roles()[key] ?? "implementer"
  const modelOf = (key: string, machine: FleetMachine): string =>
    models()[key] ?? machine.validModels?.[0] ?? machine.preferredModel ?? machine.models[0] ?? ""

  const cycleRole = (key: string, dir: 1 | -1) => {
    const current = ROLES.indexOf(roleOf(key) as (typeof ROLES)[number])
    const next = ROLES[(current + dir + ROLES.length) % ROLES.length]
    setRoles({ ...roles(), [key]: next })
  }
  const cycleModel = (key: string, machine: FleetMachine, dir: 1 | -1) => {
    const set = machine.validModels?.length ? machine.validModels : machine.models
    if (!set?.length) return
    const current = set.indexOf(modelOf(key, machine))
    const next = set[(current + dir + set.length) % set.length]
    setModels({ ...models(), [key]: next })
  }

  /** AUTOCONFIGURE: the forum vote through the CLI (stdout captured — the
   * panel cannot serve models itself; the CLI chats the nodes), then the
   * tally becomes a SUGGESTION the operator accepts via save or discards. */
  const autoconfigure = () => {
    setScreen("voting")
    setStatus("running the forum vote — the nodes are self-assessing…")
    const cli = `${process.env.HOME}/dots/opencode/.local/share/opencode-engage/src/cli.ts`
    const child = spawn("bun", ["run", cli, "forum-vote"], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8") })
    child.stderr?.on("data", (chunk: Buffer) => {
      logger.warn("panel", "forum-vote stderr", { text: chunk.toString("utf8").slice(0, 500) })
    })
    child.on("exit", (code) => {
      if (code !== 0) {
        setScreen("assign")
        setStatus(`the vote failed (exit ${code}) — see the engage log`)
        return
      }
      const line = out.split("\n").find((l) => l.trim().startsWith("{"))
      if (!line) {
        setScreen("assign")
        setStatus("the vote produced no tally — see the engage log")
        return
      }
      try {
        const tally = JSON.parse(line) as {
          votes: { node: string; model?: string; selfAssessment?: { role: string; confidence: number; reasons: string[] }[]; error?: string }[]
          aggregate: Record<string, number>
        }
        // the suggestion: per role, the node+model with the highest
        // self-assessed confidence, annotated with capability notes
        const perRole = new Map<string, { node: string; model: string; score: number; reasons: string[] }>()
        for (const vote of tally.votes) {
          for (const assessment of vote.selfAssessment ?? []) {
            const previous = perRole.get(assessment.role)
            if (!previous || assessment.confidence > previous.score) {
              perRole.set(assessment.role, { node: vote.node, model: vote.model ?? "", score: assessment.confidence, reasons: assessment.reasons })
            }
          }
        }
        const suggested = [...perRole.entries()].map(([role, pick]) => {
          const machine = machines().find((m) => keyOf(m) === pick.node)
          const details = modelDetails(pick.model, machine)
          const note = `confidence ${pick.score.toFixed(2)}${pick.reasons[0] ? ` — ${pick.reasons[0]}` : ""}${details ? ` · ${details}` : ""}`
          const fallback = machine ?? machines()[0]
          return { node: pick.node, role, model: pick.model || modelOf(pick.node, fallback), note }
        })
        // adopt the suggestion into the selectors (the operator can adjust)
        const nextRoles: Record<string, string> = { ...roles() }
        const nextModels: Record<string, string> = { ...models() }
        for (const item of suggested) {
          nextRoles[item.node] = item.role
          nextModels[item.node] = item.model
        }
        setRoles(nextRoles)
        setModels(nextModels)
        setSuggestion(suggested)
        setTallyText(`aggregate: ${Object.entries(tally.aggregate).map(([r, v]) => `${r} ${v.toFixed(2)}`).join(" · ")}`)
        setScreen("suggest")
        setStatus("review the suggestion — adjust anything, then save or cancel")
      } catch (e) {
        setScreen("assign")
        setStatus(`the tally was unreadable: ${(e as Error).message}`)
      }
    })
  }

  /** SAVE: applies the assignments through the CLI's fleet-apply verb. */
  const save = () => {
    const assignments = machines().map((m) => ({
      node: keyOf(m),
      role: roleOf(keyOf(m)),
      model: modelOf(keyOf(m), m),
    }))
    const cli = `${process.env.HOME}/dots/opencode/.local/share/opencode-engage/src/cli.ts`
    setStatus("saving…")
    const child = spawn("bun", ["run", cli, "fleet-apply", JSON.stringify(assignments)], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8") })
    child.on("exit", (code) => {
      logger.info("panel", "fleet-apply finished", { code, out: out.slice(0, 300) })
      props.onDone()
    })
  }

  const clickable = (handler: () => void): { onMouseDown: () => void } => ({ onMouseDown: handler })

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      backgroundColor="#111111"
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <box height={2} flexDirection="row">
        <box flexDirection="column" flexGrow={1}>
          <text fg={C.accent}>node configuration</text>
          <text fg={C.dim}>{`${machines().length} node(s) — click a role to cycle it, ‹ › to cycle the model`}</text>
        </box>
        <box {...clickable(() => props.onDone())} border borderColor={C.dim} paddingLeft={1} paddingRight={1} alignSelf="center">
          <text fg={C.dim}>cancel</text>
        </box>
      </box>
      <Show when={screen() !== "voting"} fallback={
        <box flexGrow={1} flexDirection="column" paddingTop={1}>
          <text fg={C.accent}>forum vote running…</text>
          <text fg={C.dim}>{status()}</text>
        </box>
      }>
        <box flexGrow={1} flexDirection="column">
          <For each={machines()}>
            {(m, index) => {
              const key = keyOf(m)
              const selected = () => selection() === index()
              return (
                <box
                  flexDirection="column"
                  marginBottom={1}
                  border
                  borderColor={selected() ? C.accent : C.dim}
                  paddingLeft={1}
                  onMouseDown={() => setSelection(index())}
                >
                  <box flexDirection="row" height={1}>
                    <text fg={C.fg} attributes={selected() ? 1 : 0}>{`${m.address}:${m.port}`}</text>
                    <text fg={C.dim}>{m.gpuName ? ` · ${m.gpuName}` : ""}{m.vramGb ? ` · ${m.vramGb} GiB` : ""}</text>
                  </box>
                  <box flexDirection="row" height={1}>
                    <box {...clickable(() => cycleRole(key, 1))} border borderColor={C.role} paddingLeft={1} paddingRight={1}>
                      <text fg={C.role}>{`role: ${roleOf(key)}`}</text>
                    </box>
                    <box {...clickable(() => cycleModel(key, m, -1))} border borderColor={C.dim} paddingLeft={1} paddingRight={1}>
                      <text fg={C.dim}>‹</text>
                    </box>
                    <text fg={C.fg}>{` ${modelOf(key, m)} `}</text>
                    <box {...clickable(() => cycleModel(key, m, 1))} border borderColor={C.dim} paddingLeft={1} paddingRight={1}>
                      <text fg={C.dim}>›</text>
                    </box>
                  </box>
                  <box flexDirection="row" height={1}>
                    <text fg={C.dim}>{modelDetails(modelOf(key, m), m)}</text>
                  </box>
                </box>
              )
            }}
          </For>
          <Show when={screen() === "suggest"}>
            <box flexDirection="column" border borderColor={C.warn} paddingLeft={1}>
              <text fg={C.warn}>forum suggestion</text>
              <text fg={C.dim}>{tallyText()}</text>
              <For each={suggestion()}>
                {(item) => (
                  <text fg={C.fg}>{`${item.node} → ${item.role} · ${item.model}`}</text>
                )}
              </For>
              <For each={suggestion()}>
                {(item) => (
                  <text fg={C.dim}>{item.note}</text>
                )}
              </For>
            </box>
          </Show>
          <box flexDirection="row" marginTop={1}>
            <box
              {...clickable(() => autoconfigure())}
              border
              borderColor={C.accent}
              paddingLeft={1}
              paddingRight={1}
              marginRight={2}
            >
              <text fg={C.accent}>autoconfigure (forum vote)</text>
            </box>
            <box
              {...clickable(() => save())}
              border
              borderColor={C.ok}
              paddingLeft={1}
              paddingRight={1}
            >
              <text fg={C.ok}>save</text>
            </box>
          </box>
        </box>
      </Show>
      <box height={1} flexDirection="row">
        <text fg={C.warn}>{status()}</text>
      </box>
    </box>
  )
}
