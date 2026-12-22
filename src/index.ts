import { homedir } from "node:os"
import { Plugin } from "@opencode/plugin"
import { resolveConfig, type EngageConfig, type EngageOptions } from "./config"
import { runDelegate, compactMemory } from "./engine/delegate"
import { processJobQueue } from "./engine/queue"
import { applyOperations } from "./engine/patcher"
import { resolveSafe } from "./engine/patcher"
import { ensureMonitor } from "./panel/window"
import { beginProject, adoptPrompt, closeWorkspace, joinWorkspace } from "./workspace/tag"
import { focusedOpencodeClient, sessionIdentity, acquireSessionWindow } from "./editor/client"
import { withWorkspaceLock } from "./workspace/lock"
import { tagExists } from "./registry/placement"
import { reportToDaemon } from "./ipc/socket"
import { focusSessionChat } from "./editor/client"
import { focusCompanion } from "./panel/window"
import { probeNode } from "./node/probe"
import {
  readStoredConfig,
  saveStoredConfig,
  resolveToken,
  type Endpoint,
  type MachineConfig,
} from "./node/machines"
import {
    ensureFleetConsoles,
    closeConsole,
    pruneConsoles,
    spawnConsole,
    topSessionIDs,
    bindingModelFor,
    assertFleetLayout,
    mainsList,
    panelWinid,
} from "./console/mini"
import { warmup } from "./node/api"
import { chat, extractJson } from "./node/api"
import { isRole, markNodeAvailability, type ForumTally, type Role } from "./fleet"
import { validateAgentResponse } from "./contracts"
import { rolesOf, workerSpecFor } from "./layout/bst"
import "./panel/window" // side-effect: registers the panel's cleanup handler
import "./console/mini" // side-effect: registers the console's cleanup handler
import "./workspace/tag" // side-effect: registers the workspace's cleanup handler
import "./ipc/socket" // side-effect: registers the ipc channel's cleanup handler
import { reconcileResources } from "./registry/store"
import { notifyProposal } from "./infra/notify"
import {
  openReconDb,
  seedIfEmpty,
  jsonStorage,
  migrateLegacy,
  type ReconDb,
} from "./infra/recondb"
import { getTask, markTask, saveTask } from "./engine/tasks"
import type { QueuedJob } from "./fleet"
import { loadState, log, normalize, normalizeFleet, saveState, type EngageState } from "./infra/state"
import { logger } from "./infra/log"
import { emitEvent } from "./infra/events"

/** Narrow view of the plugin context we rely on. */
interface EngageCtx {
  location: { directory: string }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    scan(options: { prefix: string }): Promise<{ entries: readonly { key: string; value: unknown }[] }>
  }
  session: {
    create(input?: { title?: string }): Promise<{ id?: string }>
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>
    prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<unknown>
  }
  event: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<{
      type: string
      data?: { sessionID?: string }
      properties?: { sessionID?: string }
    }>
  }
  command: {
    transform(callback: (editor: CommandEditor) => void): Promise<unknown>
  }
  permission: {
    assert(input: {
      sessionID?: string
      agent?: string
      source?: unknown
      action: string
      resources: string[]
      save?: string[]
    }): Promise<void>
  }
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<unknown>
  }
  app?: { version?: string }
}

interface CommandEditor {
  add(definition: {
    name: string
    description?: string
    execute(input: { sessionID: string; prompt: { text: string }; delivery: "steer" | "queue" }): Promise<void>
  }): void
}

interface ToolEditor {
  namespace(namespace: { name: string; description: string }): void
  add(tool: {
    name: string
    description: string
    input: Record<string, unknown>
    options?: { namespace?: string; codemode?: boolean }
    execute(input: Record<string, unknown>, context: ToolContext): Promise<{ content: string }>
  }): void
}

interface ToolContext {
  sessionID: string
  messageID: string
  id: string
  agent?: string
}

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false }
}

function ok(content: string) {
  return { content }
}

export default Plugin.define({
  id: "opencode-engage",
  async setup(ctx) {
    const c = ctx as unknown as EngageCtx
    let config: EngageConfig | null = null
    let configError: string | null = null
    let db: ReconDb | null = null
    let dbError: string | null = null
    // the db path never depends on the API keys: extracted separately so
    // config_set/config_get work even when the full config fails to resolve
    const engageDbPath = (c as unknown as { options?: EngageOptions }).options?.engageDbPath
      ?? `${homedir()}/.local/state/opencode-engage/engage.db`
    try {
      config = resolveConfig((c as unknown as { options?: EngageOptions }).options ?? {})
    } catch (e) {
      configError = (e as Error).message
    }
    if (config) {
      try {
        db = openReconDb(config.engageDbPath)
        seedIfEmpty(db)
        await migrateLegacy(c.storage, jsonStorage(db)).catch(() => {})
      } catch (e) {
        dbError = (e as Error).message
        db = null
      }
    }

    const storage = db ? jsonStorage(db) : c.storage
    // the durable resource registry heals against reality on every plugin
    // start: dead handles close out, orphaned windows adopt back in (the
    // crash-survival contract — close_workspace always owns what's on screen)
    if (db) {
      try {
        const reconciliation = await reconcileResources(storage)
        const parts = [
          reconciliation.live.length ? `${reconciliation.live.length} live` : "",
          reconciliation.deadMarked.length ? `${reconciliation.deadMarked.length} dead closed` : "",
          reconciliation.adopted.length ? `${reconciliation.adopted.length} adopted` : "",
        ].filter(Boolean)
        if (parts.length) emitEvent("operator", "note", "system", `resource registry reconciled: ${parts.join(", ")}`)
      } catch {
        /* reconciliation is best-effort at setup */
      }
    }
    const getState = async (): Promise<EngageState> => {
      const state = await loadState(storage)
      return normalizeFleet(config ? normalize(state, config.rotation, config.stateThreadLimit) : state)
    }
    const save = (state: EngageState) => saveState(storage, state)

    // ── availability heartbeat ──────────────────────────────────────────
    // a scheduler heartbeat, not a liveness poll: it exists ONLY while jobs
    // wait for their node; the last pass with nothing waiting stops it
    let heartbeat: ReturnType<typeof setInterval> | null = null
    const stopHeartbeat = (): void => {
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = null
      }
    }
    heartbeat = setInterval(() => {
      void (async () => {
        if (!config) return stopHeartbeat()
        const state = await getState()
        const waiting = state.queue.filter((j) => j.status === "waiting")
        if (waiting.length === 0) return stopHeartbeat()
        for (const job of waiting) {
          await processJobQueue(state, storage, config, job.sessionID)
        }
        await save(state)
      })().catch((e) => {
        logger.error("heartbeat", `queue pass failed`, { error: String(e) })
      })
    }, 60_000)
    void heartbeat


    // ── agent-turn focus discipline ─────────────────────────────────────
    // when an engage workload is delegated during a turn, focus moves to the
    // companion terminal (the streams are the show); when the turn ends —
    // work finished, a question handed back, or the loop interrupted — focus
    // returns to the session's opencode window.
    const turn = { engaged: false }
    let controller: AbortController | null = null
    try {
      controller = new AbortController()
      const events = c.event.subscribe({ signal: controller.signal })
      void (async () => {
        try {
          for await (const event of events) {
            const type = event?.type ?? ""
            const sid =
              event?.data?.sessionID ??
              (event as { properties?: { sessionID?: string } }).properties?.sessionID
            if (sid && process.env.OPENCODE_SESSION_ID && sid !== process.env.OPENCODE_SESSION_ID) {
              continue
            }
            if (type === "session.execution.started") {
              turn.engaged = false
              continue
            }
            // termination by the user: the session is deleted/archived — the
            // workspace tears itself down automatically (the composition of
            // every registered cleanup handler)
            if (type === "session.deleted" || type === "session.archived") {
              const state = await getState()
              if (state.project || Object.keys(state.fleet.consoles).length > 0) {
                const report = await closeWorkspace(state, storage)
                await save(state)
                log(state, `auto teardown (${type}): ${report.length} handle(s) released`)
              }
              continue
            }
            if (
              type === "session.execution.succeeded" ||
              type === "session.execution.failed" ||
              type === "session.execution.interrupted"
            ) {
              if (turn.engaged) {
                turn.engaged = false
                const state = await getState()
                if (state.project) {
                  const detail = focusSessionChat()
                  // R8: the focus handback IS a focus event — stamp it so the
                  // panel's MRU focus-back ranks live, not from begin/join
                  for (const [winid, entry] of Object.entries(state.fleet.mains)) {
                    if (entry.sessionID === sid) {
                      state.fleet.mains[winid].lastFocusedAt = new Date().toISOString()
                    }
                  }
                  log(state, `turn end (${type.replace("session.execution.", "")}): ${detail}`)
                  await save(state)
                }
              }
              // the session's agents are IDLE: its queued independent jobs
              // may run now, gated on node availability (blocking entries
              // wait for their node to reach an available state)
              if (sid && config) {
                const state = await getState()
                const pending = state.queue.filter((j) => j.sessionID === sid)
                if (pending.length > 0) {
                  await processJobQueue(state, storage, config, sid)
                  await save(state)
                }
              }
            }
          }
        } catch (e) {
          if ((e as Error).name !== "AbortError") {
            /* event stream errors are non-fatal; the discipline is best-effort */
          }
        }
      })()
    } catch {
      controller = null
    }

    await c.tool.transform((editor) => {
      editor.namespace({
        name: "engage",
        description: "Local-compute development delegation: the main session plans and reviews, local models implement file changes with budget-balanced context (relevance-ranked workspace recon, gated injection, predictive compaction). Propose -> review -> approve -> apply.",
      })
      editor.add({
        name: "delegate",
        description: "Delegate one implementation task to the local implementer model. Workspace files are recon'd, relevance-ranked and budget-gated into its context; the model returns previewed file operations (never applied directly). Review with engage_show, then apply with the operator's approval.",
        input: schema({
          task: { type: "string" },
          workdir: { type: "string" },
          files: { type: "array", items: { type: "string" } },
        }, ["task"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ task, workdir, files }) => {
          if (!config) return ok(`not configured: ${configError}`)
          if (!db) return ok(`store unavailable: ${dbError}`)
          const state = await getState()
          const dir = String(workdir || c.location.directory)
          // workload launch: focus follows the streams to the companion
          // terminal; the focus returns when the workload hands back (below)
          const companion = focusCompanion()
          turn.engaged = true
          let outcome: Awaited<ReturnType<typeof runDelegate>>
          try {
            outcome = await runDelegate(
              config,
              state,
              storage,
              { task: String(task), workdir: dir, files: Array.isArray(files) ? (files as string[]) : undefined },
            )
          } finally {
            turn.engaged = true
            const back = focusSessionChat()
            log(state, `delegate focus: ${companion} -> ${back}`)
          }
          await save(state)
          if (outcome.kind === "none") return ok(outcome.reason)
          const failedPreviews = outcome.task.preview.filter((p) => !p.ok)
          return ok(
            [
              `task ${outcome.task.id} (${outcome.task.implementer}) — ${outcome.task.operations.length} operation(s), ${failedPreviews.length} preview problem(s)`,
              `summary: ${outcome.task.summary.slice(0, 600)}`,
              outcome.task.questions.length ? `questions for the operator:\n- ${outcome.task.questions.join("\n- ")}` : "",
              `preview:\n${outcome.task.preview
                .map((p) => `${p.ok ? "OK " : "BAD"} ${p.op.action} ${p.op.path}${p.error ? ` (${p.error})` : ""}`)
                .join("\n")}`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          )
        },
      })
      editor.add({
        name: "monitor",
        description: "Spawn the fleet-manager control panel on the current view (or focus and re-tile an existing one): per-node connection status, load, resources, and mini-window tracking — tiled side by side with the opencode client",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          const result = await ensureMonitor()
          // a freshly spawned panel joins the durable resource registry
          if (result.spawned && result.winid && db) {
            const { addResource } = await import("./registry/store")
            const { makeDescriptor } = await import("./registry/resources")
            const { readMonitorRegistration } = await import("./panel/window")
            await addResource(
              storage,
              makeDescriptor({
                kind: "window",
                component: "fleet-monitor",
                winid: result.winid,
                pid: readMonitorRegistration()?.pid,
                description: "fleet-manager control panel",
              }),
            )
          }
          return ok(result.detail)
        },
      })
      editor.add({
        name: "fleet_assign",
        description: "Assign a role + model per node from the STATIC role list (planner|implementer|reviewer — never VRAM-derived). Run engage_forum_vote FIRST so the tally can inform the operator, then ASK THE USER in this window for the assignment, store it, and warm the assigned models on their nodes.",
        input: schema({
          assignments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                node: { type: "string", description: "the node key address:port" },
                role: { type: "string", description: "planner | implementer | reviewer" },
                model: { type: "string", description: "the model id to run as this role on this node" },
              },
              required: ["node", "role", "model"],
              additionalProperties: false,
            },
          },
        }, ["assignments"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ assignments }, context) => {
          if (!config) return ok(`not configured: ${configError}`)
          if (!db) return ok("store unavailable")
          const list = Array.isArray(assignments) ? (assignments as { node?: unknown; role?: unknown; model?: unknown }[]) : []
          if (list.length === 0) return ok("no assignments given")
          const stored = readStoredConfig(config.engageDbPath)
          if (!stored?.machines?.length) return ok("no machines configured — run config_set first")
          const state = await getState()
          const accepted: { node: string; role: Role; model: string; warmed: boolean }[] = []
          const rejected: string[] = []
          for (const entry of list) {
            const node = String(entry.node ?? "")
            const role = entry.role
            const model = String(entry.model ?? "")
            const machine = stored.machines.find((m) => `${m.address}:${m.port}` === node)
            if (!machine) {
              rejected.push(`${node}: not a configured machine`)
              continue
            }
            if (!isRole(role)) {
              rejected.push(`${node}: role "${String(role)}" is not one of the declared roles`)
              continue
            }
            if (!model) {
              rejected.push(`${node}: empty model`)
              continue
            }
            const ts = new Date().toISOString()
            state.fleet.assignments[node] = { role, model, ts }
            // the assignment also persists in the machine config store so it
            // survives restarts (resolveConfig consults it first)
            const persist = readStoredConfig(config.engageDbPath) ?? { machines: stored.machines }
            saveStoredConfig(
              {
                ...persist,
                machines: persist.machines,
                assignments: { ...(persist.assignments ?? {}), [node]: { role, model, ts } },
              },
              config.engageDbPath,
            )
            // load the assigned model on its node (fire-and-forget warm)
            const endpoint: Endpoint = {
              base: `http://${machine.address}:${machine.port}`,
              key: resolveToken(machine.token),
            }
            warmup(endpoint, model, { maxSeqLength: config.maxSeqLength })
            accepted.push({ node, role, model, warmed: true })
            emitEvent("operator", "note", "system", `fleet assign: ${node} -> ${role} (${model})`)
          }
          log(state, `fleet_assign: ${accepted.length} accepted, ${rejected.length} rejected`)
          await save(state)
          return ok(
            [
              accepted.length ? "assigned:\n" + accepted.map((a) => `- ${a.node} -> ${a.role} (${a.model}) [warming]`).join("\n") : "",
              rejected.length ? "rejected:\n" + rejected.map((r) => `- ${r}`).join("\n") : "",
              accepted.length ? "next: the assigned models warm on their nodes; the first delegation uses them." : "",
            ].filter(Boolean).join("\n\n"),
          )
        },
      })
      editor.add({
        name: "forum_vote",
        description: "Run the forum vote: each configured node's assigned model is asked which role(s) it thinks it would best fill; responses are validated against the vote contract and tallied per role. Present the tally to the operator — the operator's fleet_assign decision remains final.",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          if (!config) return ok(`not configured: ${configError}`)
          const stored = readStoredConfig(config.engageDbPath)
          if (!stored?.machines?.length) return ok("no machines configured")
          const state = await getState()
          const tally: ForumTally = { ts: new Date().toISOString(), votes: [], aggregate: {} }
          for (const machine of stored.machines) {
            const node = `${machine.address}:${machine.port}`
            const endpoint: Endpoint = {
              base: `http://${machine.address}:${machine.port}`,
              key: resolveToken(machine.token),
            }
            const model = state.fleet.assignments[node]?.model ?? machine.preferredModel
            if (!model) {
              tally.votes.push({ node, error: "no model assigned or preferred" })
              continue
            }
            try {
              const raw = await chat(
                endpoint,
                model,
                [
                  {
                    role: "system",
                    content:
                      'You are one node in a local-compute agent fleet. Reply with ONLY a JSON object of shape {"kind":"vote","selfAssessment":[{"role":"planner"|"implementer"|"reviewer","confidence":<0..1>,"reasons":[str]}]}. Rate EACH role you could genuinely fill; be honest about your size and capability.',
                  },
                  {
                    role: "user",
                    content: JSON.stringify({
                      roles: ["planner", "implementer", "reviewer"],
                      roleDescriptions: {
                        planner: "decomposes tasks, plans and reviews — needs reasoning depth",
                        implementer: "produces file operations for delegated tasks — needs coding reliability",
                        reviewer: "approves/rejects proposals — needs careful judgement",
                      },
                      you: {
                        node,
                        model,
                        gpu: machine.gpuName ?? "unknown",
                        vramGb: machine.vramGb ?? null,
                      },
                    }),
                  },
                ],
                2048,
                0.2,
              )
              const parsed = validateAgentResponse(extractJson(raw))
              if (parsed.kind !== "vote") {
                tally.votes.push({ node, model, error: `expected a vote, got ${parsed.kind}` })
                continue
              }
              tally.votes.push({ node, model, selfAssessment: parsed.selfAssessment })
              markNodeAvailability(state, node, true)
              for (const entry of parsed.selfAssessment) {
                if (!isRole(entry.role)) continue
                tally.aggregate[entry.role] = (tally.aggregate[entry.role] ?? 0) + entry.confidence
              }
            } catch (e) {
              tally.votes.push({ node, model, error: (e as Error).message })
              markNodeAvailability(state, node, false, `vote: ${(e as Error).message}`)
            }
          }
          state.fleet.votes.push(tally)
          if (state.fleet.votes.length > 10) state.fleet.votes = state.fleet.votes.slice(-10)
          log(state, `forum vote: ${tally.votes.filter((v) => !v.error).length}/${tally.votes.length} nodes voted`)
          await save(state)
          return ok(JSON.stringify(tally, null, 2))
        },
      })
      editor.add({
        name: "fleet_join",
        description: "Request a node to join the fleet MID-PROJECT: probes it, adds (or refreshes) it in the machine config, spawns its `opencode mini` console tiled adjacent to the opencode client, and registers the window as a durable resource handle. Ask the user for the node's address/port/token before calling; model assignment follows via fleet_assign.",
        input: schema({
          address: { type: "string" },
          port: { type: "number" },
          token: { type: "string", description: "raw token, or an env:NAME / file:PATH reference" },
          preferredModel: { type: "string" },
          miniModel: { type: "string", description: "the provider/model the console binds to (optional)" },
        }, ["address", "port"]),
        options: { namespace: "engage", codemode: true },
        execute: async (input, context) => {
          if (!config) return ok(`not configured: ${configError}`)
          if (!db) return ok("store unavailable")
          const address = String(input.address ?? "")
          const port = Number(input.port ?? 0)
          if (!address || !Number.isFinite(port) || port <= 0) return ok("address and port are required")
          const node = `${address}:${port}`
          const state = await getState()
          const probe = await probeNode(address, port, input.token ? String(input.token) : undefined)
          markNodeAvailability(state, node, probe.models.length > 0 || !!probe.gpuName, probe.error)
          if (probe.error && probe.models.length === 0) {
            await save(state)
            return ok(`node ${node} refused to join: ${probe.error}`)
          }
          // add/refresh the machine in the persisted config
          const persist = readStoredConfig(config.engageDbPath) ?? { machines: [] }
          const machines = persist.machines.filter((m) => `${m.address}:${m.port}` !== node)
          machines.push({
            address,
            port,
            token: input.token ? String(input.token) : undefined,
            vramGb: probe.vramGb,
            gpuName: probe.gpuName,
            preferredModel: input.preferredModel ? String(input.preferredModel) : (probe.models[0] ?? ""),
            models: probe.models,
            ...(input.miniModel ? { miniModel: String(input.miniModel) } : {}),
          })
          saveStoredConfig({ ...persist, machines }, config.engageDbPath)
          log(state, `fleet join: ${node} (${probe.gpuName ?? "?"}, ${probe.models.length} model(s))`)
          emitEvent("operator", "note", "system", `fleet join: ${node} joined`)
          // mid-project: its console spawns now; otherwise it spawns when the
          // workspace is next prepared
          let consoleDetail = "console will spawn with the next workspace"
          if (state.project) {
            const spawns = await ensureFleetConsoles(config, state, storage, node)
            consoleDetail = spawns.map((s) => `${s.node}: ${s.detail}`).join("; ") || "no console spawned"
          }
          await save(state)
          return ok(
            [
              `${node} joined the fleet (${probe.gpuName ?? "unknown GPU"}, ${probe.vramGb ?? "?"} GiB, ${probe.models.length} model(s))`,
              `console: ${consoleDetail}`,
              `next: offer engage_forum_vote so the node can self-assess, then ask the operator for fleet_assign (role + model)`,
            ].join("\n"),
          )
        },
      })
      editor.add({
        name: "fleet_dismiss",
        description: "Dismiss a node: closes its console through the registry's cleanup handler, clears its role assignment, and REMOVES it from the machine config by default (forget=false keeps it configured). The node's window is verified closed, not assumed.",
        input: schema({
          node: { type: "string", description: "the node key address:port" },
          forget: { type: "boolean", description: "keep the machine configured (default false = remove from the config)" },
        }, ["node"]),
        options: { namespace: "engage", codemode: true },
        execute: async (input, context) => {
          if (!config) return ok(`not configured: ${configError}`)
          const node = String(input.node ?? "")
          if (!node) return ok("node key (address:port) is required")
          const state = await getState()
          const parts: string[] = []
          if (state.fleet.consoles[node]) {
            parts.push(`console: ${await closeConsole(state, storage, node)}`)
          } else {
            parts.push("console: none spawned")
          }
          if (state.fleet.assignments[node]) {
            delete state.fleet.assignments[node]
            parts.push("assignment cleared (session)")
          }
          const persist = readStoredConfig(config.engageDbPath)
          if (persist) {
            let assignments = persist.assignments
            if (assignments?.[node]) {
              const { [node]: _dropped, ...rest } = assignments
              assignments = rest
              parts.push("assignment cleared (persisted)")
            }
            let machines = persist.machines
            if (input.forget === true) {
              machines = machines.filter((m) => `${m.address}:${m.port}` !== node)
              parts.push("machine forgotten")
            }
            saveStoredConfig({ ...persist, machines, assignments }, config.engageDbPath)
          }
          log(state, `fleet dismiss: ${node}`)
          emitEvent("operator", "note", "system", `fleet dismiss: ${node} dismissed`)
          await save(state)
          return ok(`${node} dismissed:\n${parts.map((p) => `- ${p}`).join("\n")}`)
        },
      })
      editor.add({
        name: "close_workspace",
        description: "Close the workspace and free the screen: runs EVERY registered cleanup handler (each console window, the fleet-manager window, the workspace tag, ipc channels), persists each outcome in the durable resource registry, and clears the runtime fleet view. Also runs AUTOMATICALLY when the session is deleted or archived.",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async (_input, context) => {
          if (process.env.OPENCODE_SESSION_ID && context.sessionID !== process.env.OPENCODE_SESSION_ID) {
            return ok("engage is bound to another session — close refused here.")
          }
          const state = await getState()
          if (!state.project && Object.keys(state.fleet.consoles).length === 0) {
            return ok("no workspace open")
          }
          const report = await closeWorkspace(state, storage)
          await save(state)
          return ok(
            "workspace closed:\n" +
              report.map((r) => `${r.ok ? "OK " : "FAIL"} ${r.id} — ${r.detail}`).join("\n"),
          )
        },
      })
      editor.add({
        name: "fleet_console",
        description: "Spawn ONE node's console in the requested shape. mode mini (default) = the MONITOR: a read-only `opencode mini` bound to the node. mode interact = a FULL opencode session (`engage-interact <node>`, started in the workdir) whose sessionID the plugin captures right after spawn — that session is what fleet_prompt feeds additional context into. Either way the window joins the fleet frame as a background tab; the node's console slot is replaced.",
        input: schema(
          { node: { type: "string" }, mode: { type: "string" }, workdir: { type: "string" }, initialPrompt: { type: "string" } },
          ["node"],
        ),
        options: { namespace: "engage", codemode: true },
        execute: async ({ node, mode, workdir, initialPrompt }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const shape = mode === "interact" ? "interact" : "mini"
          const state = await getState()
          const stored = readStoredConfig(config.engageDbPath)
          const machine = stored?.machines.find(
            (m) => `${m.address}:${m.port}` === String(node),
          )
          if (!machine) {
            return ok(
              `unknown node '${node}' — configured: ${(stored?.machines ?? []).map((m) => `${m.address}:${m.port}`).join(", ")}`,
            )
          }
          const mainWinid =
            focusedOpencodeClient() ?? state.fleet.main?.winid ?? state.sessionAgentWinid ?? null
          // the interact session capture: the sid that appears after the
          // spawn IS the new session (the cli's project scope — a foreign
          // workdir resolves no sid; the record notes that)
          const before = shape === "interact" ? new Set(await topSessionIDs()) : null
          const window = spawnConsole(
            String(node),
            machine.address,
            machine.port,
            bindingModelFor(String(node), state),
            mainWinid,
            { mode: shape, workdir: workdir ? String(workdir) : state.project?.workdir, initialPrompt: initialPrompt ? String(initialPrompt) : undefined },
          )
          if (!window) {
            return ok(`spawn failed for ${node} (no DISPLAY or no window detected)`)
          }
          if (before) {
            for (let i = 0; i < 24; i++) {
              await new Promise((r) => setTimeout(r, 500))
              const fresh = (await topSessionIDs()).find((id) => !before.has(id))
              if (fresh) {
                window.sessionID = fresh
                break
              }
            }
          }
          state.fleet.consoles[String(node)] = window
          // the durable registration mirrors ensureFleetConsoles: the
          // console DEPENDS ON the control panel (cascading dismiss)
          const { findLiveByComponent, addResource } = await import("./registry/store")
          const { makeDescriptor } = await import("./registry/resources")
          const owner =
            (await findLiveByComponent(storage, "fleet-monitor")) ??
            (await findLiveByComponent(storage, "project-tag"))
          await addResource(
            storage,
            makeDescriptor({
              kind: "window",
              component: "fleet-consoles",
              winid: window.winid,
              pid: window.pid,
              dependsOn: owner ? [owner.id] : undefined,
              description:
                shape === "interact"
                  ? `opencode interact session for ${node}${window.sessionID ? ` (sid ${window.sessionID})` : " (sid unresolved)"}`
                  : `opencode mini console for ${node}`,
            }),
          )
          const tag = state.project?.tag ?? "engage"
          assertFleetLayout(tag, mainsList(state), panelWinid(), Object.values(state.fleet.consoles).map((w) => w.winid))
          if (shape === "interact") {
            // THE WORKER TUI COMPOSITION: the interact console leaves the
            // hidden tab stack and takes its OWN VISIBLE frame — adjacent
            // to the main agent's — the delegation surface lives in front
            // of the operator (send over the IPC, watch the screen). The
            // compose runs AFTER the assert (the assert classifies the
            // console into the tab list; the worker compose re-frames it)
            const { apply } = await import("./layout/bst")
            const roles = rolesOf(tag, mainsList(state))
            const workerSpec = workerSpecFor(roles)
            if (workerSpec) apply(tag, workerSpec)
          }
          await save(state)
          void reportToDaemon({ kind: "refresh" })
          const context =
            shape === "interact"
              ? window.sessionID
                ? `\ncontext: submit with fleet_prompt (${window.sessionID})`
                : "\ncontext: sessionID unresolved (foreign workdir or slow start) — fleet_prompt unavailable; type in the window"
              : ""
          return ok(`${shape} console for ${node}: ${window.winid} (tab in the fleet frame)${context}`)
        },
      })
      editor.add({
        name: "fleet_prompt",
        description: "Submit ADDITIONAL CONTEXT to a node's interact session (a full opencode session spawned with fleet_console mode=interact): the recorded sessionID receives the text UNMODIFIED. Use it to feed documents, findings or directives into the managed session; the operator keeps typing in that window.",
        input: schema({ node: { type: "string" }, text: { type: "string" } }, ["node", "text"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ node, text }) => {
          const state = await getState()
          const window = state.fleet.consoles[String(node)]
          if (!window || window.kind !== "interact" || !window.sessionID) {
            // THE BOOTSTRAP FALLBACK: a worker TUI sitting at its initial
            // screen has NO session to address — the workload rides IN on
            // the spawn's --prompt (the interact boot opens the session
            // with the first message, so the IPC can address it onward)
            const stored = config ? readStoredConfig(config.engageDbPath) : null
            const machine = stored?.machines.find((m) => `${m.address}:${m.port}` === String(node))
            if (!machine) {
              return ok(`no interact session recorded for ${node} (and ${node} is not a configured node — cannot bootstrap)`)
            }
            const state2 = state
            const winidMain = focusedOpencodeClient() ?? state2.fleet.main?.winid ?? state2.sessionAgentWinid ?? null
            const spawned = spawnConsole(
              String(node), machine.address, machine.port,
              bindingModelFor(String(node), state2), winidMain,
              { mode: "interact", workdir: state2.project?.workdir, initialPrompt: String(text) },
            )
            if (!spawned) return ok(`cannot bootstrap: the interact spawn failed for ${node} (no DISPLAY?)`)
            for (let i = 0; i < 24; i++) {
              await new Promise((r) => setTimeout(r, 500))
              const ids = await topSessionIDs()
              const fresh = ids.find((id) => id !== "")
              // the youngest session in the PROJECT is the spawned one:
              const procs = await topSessionIDs()
              if (procs.length > 0) {
                state2.fleet.consoles[String(node)] = spawned
                const { apply: apply2 } = await import("./layout/bst")
                const roles = rolesOf(state2.project?.tag ?? "engage", mainsList(state2))
                const ws = workerSpecFor(roles)
                if (ws) apply2(state2.project?.tag ?? "engage", ws)
                await save(state2)
                void reportToDaemon({ kind: "refresh" })
                return ok(`bootstrapped ${node} with the workload riding the spawn (--prompt): ${spawned.winid} — the session id reaches the registry as the TUI creates it`)
              }
            }
            return ok(`bootstrapped the spawn for ${node} (${spawned.winid}) but no session id appeared within the window`)
          }
          try {
            await c.session.prompt({
              sessionID: window.sessionID,
              text: String(text),
            })
          } catch (e) {
            return ok(`prompt failed for ${window.sessionID}: ${(e as Error).message}`)
          }
          return ok(`submitted to ${window.sessionID} (${node}, unmodified)`)
        },
      })
      editor.add({
        name: "fleet_observe",
        description: "Observe a node's interact session (the delegate worker-agent TUI): collects the session's NEW chat events over the server event stream for a bounded window and returns them as lines (`role: text`). The send channel is fleet_prompt; THIS is the observe channel: what said worker-agent produced since the previous observe.",
        input: schema({ node: { type: "string" }, waitMs: { type: "number" } }, ["node"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ node, waitMs }) => {
          const state = await getState()
          const window = state.fleet.consoles[String(node)]
          if (!window || window.kind !== "interact" || !window.sessionID) {
            return ok(`no interact session recorded for ${node} — nothing to observe`)
          }
          const sinceFenwick = (window as unknown as Record<string, string | undefined>).lastObservedAt
          const wait = Number(waitMs) > 0 ? Number(waitMs) : 4000
          const sid = window.sessionID
          const lines: string[] = []
          const deadline = Date.now() + wait
          try {
            const events = c.event.subscribe({ signal: AbortSignal.timeout(wait) })
            for await (const ev of events) {
              const data = (ev as { data?: Record<string, unknown> }).data ?? {}
              const type = (ev as { type?: string }).type ?? ""
              if (data.sessionID && data.sessionID !== sid) continue
              const part = data.part as { text?: string; time?: { end?: number }; type?: string } | undefined
              if (type === "message.updated" && part?.text !== undefined) {
                // a streaming delta — emitted verbatim, newline-stripped
                const text = String(part.text)
                for (const t of text.split("\n")) lines.push(`delta: ${t}`)
              }
              if (Date.now() >= deadline) break
            }
          } catch (e) {
            const msg = (e as Error).message
            if (!/AbortError|aborted|timed out|timeout/i.test(msg)) {
              return ok(`observe failed for ${sid}: ${msg}`)
            }
          }
          const trimmed = lines.length > 400 ? lines.slice(-400) : lines
          if (!(window as unknown as Record<string, string | undefined>).lastObservedAt) {
            ;(window as unknown as Record<string, string | undefined>).lastObservedAt = new Date().toISOString()
          }
          if (trimmed.length === 0) return ok(`${sid}: silent in this window (${wait}ms)`)
          return ok(`${sid} (${wait}ms window):\n${trimmed.join("\n")}`)
        },
      })
      editor.add({
        name: "probe",
        description: "Inspect a node for Unsloth presence, VRAM (through the Unsloth API — no SSH; an SSH stub comes later) and its OpenAI-compatible model list",
        input: schema({ address: { type: "string" }, port: { type: "number" }, token: { type: "string" } }, ["address", "port"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ address, port, token }) => {
          const result = await probeNode(String(address), Number(port), token ? String(token) : undefined)
          return ok(JSON.stringify(result, null, 2))
        },
      })
      editor.add({
        name: "config_set",
        description: "Persist the machine configuration: probes every machine, assigns roles by VRAM (biggest = planner, rest = implementers), stores it in the singleton SQLite store. Ask the user (question tool) for the values first",
        input: schema({
          machines: {
            type: "array",
            items: {
              type: "object",
              properties: {
                address: { type: "string" },
                port: { type: "number" },
                token: { type: "string" },
                preferredModel: { type: "string" },
                models: { type: "array", items: { type: "string" }, description: "the node's VALID model set — first = primary, the rest are fallbacks on a measured high error rate" },
              },
              required: ["address", "port"],
              additionalProperties: false,
            },
          },
        }, ["machines"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ machines }, context) => {
          const list = Array.isArray(machines) ? (machines as { address?: string; port?: number; token?: string; preferredModel?: string; miniModel?: string; models?: unknown }[]) : []
          const probed: MachineConfig[] = []
          for (const m of list.slice(0, 4)) {
            const result = await probeNode(String(m.address), Number(m.port), m.token ? String(m.token) : undefined)
            // roles are NOT derived here anymore: the role list is static and
            // assignment happens at runtime (fleet_assign), optionally informed
            // by the forum vote. VRAM/GPU are display facts only.
            const validModels = Array.isArray(m.models) ? (m.models as unknown[]).map((x) => String(x)).filter(Boolean) : undefined
            const machine: MachineConfig = {
              address: String(m.address),
              port: Number(m.port),
              token: m.token ? String(m.token) : undefined,
              vramGb: result.vramGb,
              gpuName: result.gpuName,
              preferredModel: m.preferredModel ? String(m.preferredModel) : (validModels?.[0] ?? result.models[0] ?? ""),
              validModels,
              models: result.models,
              ...(m.miniModel ? { miniModel: String(m.miniModel) } : {}),
            }
            probed.push(machine)
          }
          saveStoredConfig({ machines: probed }, engageDbPath)
          // the stored machines may complete the config (the stored config
          // wins over env/defaults): re-resolve so the rest of the flow uses
          // the refreshed configuration
          try {
            config = resolveConfig((c as unknown as { options?: EngageOptions }).options ?? {})
            configError = null
          } catch (e) {
            configError = (e as Error).message
          }
          // the operator confirmed the connections — the panel + consoles
          // spawn NOW when a workspace is open (the confirmation contract)
          const state = await getState()
          let spawnDetail = ""
          if (config && state.project?.tag && tagExists(state.project.tag)) {
            await pruneConsoles(state, storage)
            const consoles = await ensureFleetConsoles(config, state, storage)
            spawnDetail = consoles.length
              ? "\n\nspawned on confirmation:\n" + consoles.map((c) => `- ${c.node}: ${c.detail}`).join("\n")
              : ""
          }
          void reportToDaemon({ kind: "config-changed" })
          log(state, `config_set: ${probed.length} machine(s)${state.project ? " (+spawn pass)" : ""}`)
          await save(state)
          return ok(JSON.stringify({ stored: probed, note: "roles unassigned — call fleet_assign after the fleet windows spawn" + spawnDetail }, null, 2))
        },
      })
      editor.add({
        name: "config_get",
        description: "Show the persisted machine configuration (roles, VRAM, preferred models)",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          return ok(JSON.stringify(readStoredConfig(engageDbPath) ?? { machines: [] }, null, 2))
        },
      })
      editor.add({
        name: "begin_project",
        description:
          "Open the engage workspace. DUAL MODE: on an EXISTING project workspace, the session JOINS — its window becomes a tab over the original main agent window (shared panel, no rename); on an EMPTY workspace it LOCKS, brings the TUI to a new intelligently-named tag, and unlocks. PASS fresh=true to SKIP the join and allocate a NEW project workspace even with one open — the same chat session runs multiple projects in parallel: each begin_project moves this session's window to the new tag (the previous project keeps its tag, its record in the workspace registry, and its cleanups; close_workspace closes the CURRENT project — earlier tags close through the workspace registry's per-tag handlers). When no nodes are configured, returns the configure questions instead — ask the user (hostname, port, token per node + each node's valid model set), then config_set.",
        input: schema(
          { name: { type: "string" }, workdir: { type: "string" }, fresh: { type: "boolean" } },
        ),
        options: { namespace: "engage", codemode: true },
        execute: async ({ name, workdir, fresh }, context) => {
          const state = await getState()
          // ── configuration gate ────────────────────────────────────────
          if (!config) {
            return ok(
              [
                "configuration required before the workspace can open. Ask the user IN THIS WINDOW:",
                "1. per node: hostname, port, and token (env:NAME / file:PATH / raw)",
                "2. per node: the VALID model set — first = primary, the rest are fallbacks on a measured high error rate",
                "then call engage config_set with the machines (including models). After confirmation the panel and consoles spawn.",
                configError ? `current config error: ${configError}` : "",
              ].filter(Boolean).join("\n"),
            )
          }
          const stored = readStoredConfig(config.engageDbPath)
          if (!stored?.machines?.length) {
            return ok(
              "no nodes configured yet. Ask the user IN THIS WINDOW for hostname/port/token per node and each node's valid model set (primary first, fallbacks after), then call engage config_set — the panel and consoles spawn on confirmation.",
            )
          }
          // ── join mode: an existing project workspace — unless the caller
          // wants a PARALLEL one (fresh=true skips the join; the previous
          // project's tag stays live and registry-owned) ─────────────────
          if (!fresh && state.project?.tag && tagExists(state.project.tag)) {
            return ok(await withWorkspaceLock(
              storage,
              async () => joinWorkspace(state, storage, config, String(context.sessionID), name ? String(name) : undefined),
              () => "workspace busy — another session holds the lock; try again in a moment",
            ))
          }
          // ── fresh mode: lock → new intelligently-named tag → unlock ───
          return ok(await withWorkspaceLock(
            storage,
            async () => {
              // THE PREAMBLE (non-overrulable): the orchestrator
              // acquisition — the focused client at submit, verified
              // against THIS session's OPENCODE title by herbctl. A
              // refusal is TERMINAL: no window moves, the agent
              // surfaces the reason (the operator re-submits from the
              // focused client). NO capture-file fallback, NO
              // execution-time focus guess, NO fleet-mains fallback,
              // NO persisted sessionAgentWinid — identity is the
              // verdict or nothing
              const acquisition = await acquireSessionWindow(String(context.sessionID))
              if (!acquisition.verified) {
                return (
                  `workspace not engaged — orchestrator acquisition refused: ${acquisition.reason} `
                    + "(no windows were moved; engage again from the focused opencode client)"
                )
              }
              const result = await beginProject(
                name ? String(name) : undefined,
                acquisition.client!.wid,
                storage,
              )
              if (name) {
                state.project = { name: String(name), tag: result.tag, startedAt: new Date().toISOString(), winid: result.opencode ?? undefined }
                state.brief = state.brief ?? { goal: String(name), systems: [], constraints: [] }
              }
              if (state.project) {
                state.project.workdir = workdir ? String(workdir) : state.project.workdir
              }
              // the editor is a MAIN agent window: recorded for the panel's MRU
              // focus-back and for the last-main-exit workspace dismissal; the
              // panel learns it over the engage socket (refresh report)
              if (result.opencode) {
                state.fleet.mains[result.opencode] = {
                  sessionID: String(context.sessionID),
                  lastFocusedAt: new Date().toISOString(),
                }
              }
              log(state, `project tag "${result.tag}": ${result.detail}`)
              // the workspace is prepared — NOW the plugin spawns the fleet
              // consoles (one `opencode mini` per configured node), each tiled
              // as a fleet tab and registered as a durable resource handle
              await pruneConsoles(state, storage)
              const consoles = await ensureFleetConsoles(config, state, storage)
              await save(state)
              void reportToDaemon({ kind: "refresh" })
              const consoleDetail = consoles.length
                ? "\n\nfleet consoles:\n" + consoles.map((c) => `- ${c.node}: ${c.detail}`).join("\n")
                : ""
              return result.detail + consoleDetail
            },
            () => "workspace busy — another session holds the lock; try again in a moment",
          ))
        },
      })
      editor.add({
        name: "adopt_prompt",
        description: "Post-first-input hook: when no project has been started, adopt the prompt summary as the project — set the brief and rename the fresh tag to match the project name. No-op when a project is already running",
        input: schema({ summary: { type: "string" } }, ["summary"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ summary }) => {
          const state = await getState()
          const result = await adoptPrompt(state, save, String(summary ?? ""))
          return ok(result.detail)
        },
      })
      editor.add({
        name: "show",
        description: "Show the full task record by id (operations, preview diffs, questions, balance metadata)",
        input: schema({ id: { type: "string" } }, ["id"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ id }) => {
          const task = await getTask(storage, String(id))
          return task ? ok(JSON.stringify(task, null, 2)) : ok(`no task ${id}`)
        },
      })
      editor.add({
        name: "apply",
        description: "Apply an operator-approved task's file operations to its workdir (each write passes the session permission rules; paths are guarded to the workdir)",
        input: schema({ id: { type: "string" } }, ["id"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ id }, context) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const task = await getTask(storage, String(id))
          if (!task) return ok(`no task ${id}`)
          if (task.status !== "implemented") return ok(`task ${id} is ${task.status}, not implemented`)
          const assert = async (absPath: string) => {
            await c.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.messageID, id: context.id },
              action: "edit",
              resources: [absPath],
            })
          }
          const result = await applyOperations(task.workdir, task.operations, task.preview, assert)
          await markTask(storage, state.tasks, String(id), result.failed ? "implemented" : "applied")
          log(state, `apply ${String(id)}: ${result.applied.length} applied${result.failed ? `, stopped at ${result.failed.path} (${result.failed.error})` : ""}`)
          await save(state)
          if (!result.failed) {
            notifyProposal(`task ${id} applied`, `${result.applied.length} file(s) changed in ${task.workdir}`)
            try {
              if (!state.sessionId) {
                const created = await c.session.create({ title: "opencode-engage" })
                state.sessionId = created?.id
              }
              if (state.sessionId) {
                await c.session.synthetic({
                  sessionID: state.sessionId,
                  text: `opencode-engage: task ${id} applied — ${result.applied.length} file(s) in ${task.workdir}`,
                })
              }
            } catch {
              /* announcement is best-effort */
            }
          }
          const parts = [`${result.applied.length} applied in ${task.workdir}: ${result.applied.join(", ") || "none"}`]
          if (result.failed) parts.push(`STOPPED at ${result.failed.path}: ${result.failed.error}`)
          return ok(parts.join("\n\n"))
        },
      })
      editor.add({
        name: "answer",
        description: "Answer the implementer's questions for a task; answers join its working memory for a follow-up delegation",
        input: schema({ id: { type: "string" }, text: { type: "string" } }, ["id", "text"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ id, text }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const task = await getTask(storage, String(id))
          if (!task) return ok(`no task ${id}`)
          task.answers.push({ ts: new Date().toISOString(), text: String(text) })
          saveTask(storage, task)
          state.thread.push({ role: "user", content: `Answer for ${id}: ${String(text)}`.slice(0, 1500) })
          await save(state)
          return ok(`answer recorded; re-delegate with follow-up instructions to continue.`)
        },
      })
      editor.add({
        name: "reject",
        description: "Mark a task rejected (its operations stay recorded, nothing applied)",
        input: schema({ id: { type: "string" }, reason: { type: "string" } }, ["id"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ id, reason }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const done = await markTask(storage, state.tasks, String(id), "rejected")
          log(state, `rejected ${String(id)}${reason ? `: ${String(reason)}` : ""}`)
          await save(state)
          return ok(done ? `rejected ${id}` : `no task ${id}`)
        },
      })
      editor.add({
        name: "init",
        description: "Initialise a new project context: set the brief (goal, systems, constraints) and clear steering",
        input: schema({
          goal: { type: "string" },
          systems: { type: "array", items: { type: "string" } },
          constraints: { type: "array", items: { type: "string" } },
        }, ["goal"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ goal, systems, constraints }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          state.brief = {
            goal: String(goal),
            systems: Array.isArray(systems) ? (systems as string[]) : [],
            constraints: Array.isArray(constraints) ? (constraints as string[]) : [],
          }
          state.steering = []
          log(state, `brief initialised: ${String(goal).slice(0, 80)}; steering cleared`)
          await save(state)
          return ok(`brief set; steering cleared. Invariants held: ${state.spec.invariants.length} (manage with engage_spec).`)
        },
      })
      editor.add({
        name: "steer",
        description: "Record an operator steering directive; it binds every future delegation",
        input: schema({ directive: { type: "string" } }, ["directive"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ directive }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          state.steering.push({ ts: new Date().toISOString(), directive: String(directive) })
          if (state.steering.length > 20) state.steering = state.steering.slice(-20)
          log(state, `steering: ${String(directive).slice(0, 80)}`)
          await save(state)
          return ok(`steering recorded; it binds the next delegation.`)
        },
      })
      editor.add({
        name: "feedback",
        description: "Record operator feedback on an implemented feature; it binds every future delegation",
        input: schema({ feature: { type: "string" }, note: { type: "string" } }, ["feature", "note"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ feature, note }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          state.feedback.push({ ts: new Date().toISOString(), feature: String(feature), note: String(note) })
          if (state.feedback.length > 20) state.feedback = state.feedback.slice(-20)
          log(state, `feedback on ${String(feature).slice(0, 60)}`)
          await save(state)
          return ok(`feedback recorded; it binds the next delegation.`)
        },
      })
      editor.add({
        name: "spec",
        description: "Manage the project's binding invariants: every invariant reaches the implementer on every delegation",
        input: schema({ add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } }),
        options: { namespace: "engage", codemode: true },
        execute: async ({ add, remove }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const added: string[] = []
          const dropped: string[] = []
          for (const item of Array.isArray(add) ? (add as string[]) : []) {
            const text = String(item).trim()
            if (text && !state.spec.invariants.includes(text)) {
              state.spec.invariants.push(text)
              added.push(text)
            }
          }
          for (const item of Array.isArray(remove) ? (remove as string[]) : []) {
            const before = state.spec.invariants.length
            state.spec.invariants = state.spec.invariants.filter((i) => i !== String(item))
            if (state.spec.invariants.length < before) dropped.push(String(item))
          }
          log(state, `spec: +${added.length} -${dropped.length} invariants (total ${state.spec.invariants.length})`)
          await save(state)
          return ok(JSON.stringify({ added, dropped, invariants: state.spec.invariants }, null, 2))
        },
      })
      editor.add({
        name: "status",
        description: "Show the engage state: brief, steering, invariants, tasks, active model, error stats, context usage, recent log",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          const state = await getState()
          const tokens = state.usage.reduce((n, u) => n + u.prompt + u.completion, 0)
          return ok(
            JSON.stringify(
              {
                configured: !!config,
                configError,
                project: state.project,
                brief: state.brief,
                steering: state.steering.slice(-5),
                feedback: state.feedback.slice(-5),
                invariants: state.spec.invariants,
                active: state.active,
                rotation: state.rotation,
                stats: state.stats,
                tasks: state.tasks.slice(-10),
                threadLength: state.thread.length,
                summary: (state.summary || "").slice(0, 200),
                usageTokens: tokens,
                recentLog: state.log.slice(-8),
              },
              null,
              2,
            ),
          )
        },
      })
      editor.add({
        name: "job_submit",
        description: "Queue an INDEPENDENT job for this session: it executes when the session's agents are idle AND the required node (if given) reaches an available state — blocking entries stay queued and are re-checked by the availability heartbeat. The delegate pipeline (propose → review → approve) runs the job.",
        input: schema({
          task: { type: "string" },
          workdir: { type: "string" },
          requiredNode: { type: "string", description: "the compute node this job needs (address:port) — the job BLOCKS until it is reachable" },
        }, ["task"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ task, workdir, requiredNode }, context) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const job: QueuedJob = {
            id: `j${Date.now()}`,
            sessionID: String(context.sessionID),
            task: String(task),
            workdir: String(workdir || c.location.directory),
            ...(requiredNode ? { requiredNode: String(requiredNode) } : {}),
            ts: new Date().toISOString(),
            status: "queued",
          }
          state.queue.push(job)
          if (state.queue.length > 20) state.queue = state.queue.slice(-20)
          log(state, `job queued: ${job.id} (${job.requiredNode ? `blocks on ${job.requiredNode}` : "no node requirement"})`)
          await save(state)
          const ahead = state.queue.filter((j) => j.sessionID === job.sessionID).length
          return ok(
            [
              `job ${job.id} queued (position ${ahead} for this session)`,
              job.requiredNode ? `blocking until ${job.requiredNode} reaches an available state — the availability heartbeat submits it automatically` : "submits on the next idle turn",
            ].join("\n"),
          )
        },
      })
      editor.add({
        name: "compact",
        description: "Force compaction of the implementer working memory now",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const acted = await compactMemory(config, state)
          await save(state)
          return ok(`compaction: ${acted}; thread now ${state.thread.length} messages`)
        },
      })
    })

    await c.command.transform((editor) => {
      editor.add({
        name: "configure",
        description: "Configure the engage machines: gather addresses/ports/tokens and preferred models via the question tool, probe for Unsloth + VRAM, persist roles (biggest VRAM = planner)",
        execute: async ({ sessionID, prompt, delivery }) => {
          if (process.env.OPENCODE_SESSION_ID && sessionID !== process.env.OPENCODE_SESSION_ID) {
            await c.session.prompt({
              sessionID,
              text: "The engage configure flow is bound to another session — skipped here.",
              delivery,
            })
            return
          }
          await c.session.prompt({
            sessionID,
            text: [
              "Run the engage CONFIGURE flow with the user (two machines, hard-coded count):",
              '1. Ask the user via the question tool, for EACH of the two machines, for: the machine address (hostname or IP), the OpenAI-compatible port (default 11434), and the API token if the node requires one (answer may be "env:NAME" to reference an environment variable, or "none").',
              "2. Inspect each node with the engage_probe tool — it reports Unsloth presence, VRAM (through the Unsloth API, no SSH) and the node's model list.",
              "3. Ask the user which model to PREFER on each node (offer the probed model list as options).",
              "4. Persist everything with the engage_config_set tool. Roles are assigned automatically: the biggest-VRAM node becomes the planner, the rest become implementers.",
              prompt.text.trim() ? `Operator note: ${prompt.text}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            delivery,
          })
        },
      })
      editor.add({
        name: "engage",
        description: "Invoke the local delegation engine — e.g. /engage maximum resources",
        execute: async ({ sessionID, prompt, delivery }) => {
          const phrase = String(prompt.text ?? "").trim()
          // /engage ALWAYS constructs a new project workspace — but only in
          // the session that owns the engage engine; other sessions get a
          // forward-only notice (their windows are never touched).
          if (process.env.OPENCODE_SESSION_ID && sessionID !== process.env.OPENCODE_SESSION_ID) {
            await c.session.prompt({
              sessionID,
              text: `Engage phrase received: "${phrase}". The engage engine is bound to another session — workspace setup was skipped here; this session's windows are untouched.`,
              delivery,
            })
            return
          }
          // /engage ALWAYS constructs a new project workspace: collapse,
          // fresh tag, observer — the previous project's tag is set aside by
          // the collapse and its record is superseded by the adoption below.
          // THE IDENTITY AT THE BOUNDARY: the user just typed into THIS
          // session's TUI, so the focused OC-titled client is this
          // session's window — authoritative. The PERSISTED
          // sessionAgentWinid is cross-session state: a stale record from a
          // superseded project names a DIFFERENT session's window and the
          // setup then moves the wrong opencode client onto the fresh tag
          // (the wrong-window regression). Prefer the focus; never trust an
          // unvalidated persisted winid.
          const boundaryWinid = focusedOpencodeClient() ?? null
          const existing = await getState()
          const result = await beginProject(phrase || undefined, boundaryWinid)
          existing.sessionAgentWinid = result.opencode ?? existing.sessionAgentWinid
          existing.project = null // supersede: the adoption re-records it
          await adoptPrompt(existing, save, phrase)
          await save(existing)
          // BARE /engage (no follow-up): the workspace is open, nothing was
          // asked — the agent is sent the BOOTSTRAP instead of a pass-through
          // (an empty message would be meaningless): save the workspace,
          // index the local models, then ask the operator what to continue
          if (phrase === "") {
            await c.session.prompt({
              sessionID,
              text: [
                "Engage started bare — a fresh workspace is open and NO request was given. Bootstrap order:",
                "a) WORKSPACE SAVE: persist this workspace's state now — the project definition into the durable registry (engage_init with the session's current goal, or engage_status + a project record when continuing), so the tag, its resources and the cleanups survive a restart.",
                "b) INDEX LOCAL MODELS: probe every configured node with engage_probe (Unsloth presence, VRAM, the OpenAI-compatible model list), then persist the valid model sets with engage config_set — roles re-assign automatically (biggest VRAM = planner).",
                "c) INQUIRE: ask the user with the question tool what sorts of unfinished tasks they wish to continue with; adopt each answer as an engage delegation or a project note.",
                "Work in this order; do not skip (b) before (c) — the continuation question is model-grounded.",
              ].join("\n"),
              delivery,
            })
            return
          }
          await c.session.prompt({
            sessionID,
            // THE PASS-THROUGH: the workspace setup (the observer, the tag,
            // the adoption) is the command's side effect and speaks for
            // itself — the agent receives prompt.text (the phrase, the
            // command keyword already stripped by opencode) UNMODIFIED: no
            // keyword envelope, no engine instructions; interpretation
            // stays with the agent, the way the user wrote it.
            text: prompt.text,
            delivery,
          })
        },
      })
    })

    return () => {}
  },
})
