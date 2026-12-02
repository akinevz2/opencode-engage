import { Plugin } from "@opencode/plugin"
import { resolveConfig, type EngageConfig, type EngageOptions } from "./config"
import { runDelegate, compactMemory } from "./delegate"
import { applyOperations } from "./patcher"
import { resolveSafe } from "./patcher"
import { ensureMonitor } from "./monitor"
import { beginProject, adoptPrompt, focusCompanion, focusSessionChat } from "./project"
import { probeNode } from "./probe"
import { readStoredConfig, saveStoredConfig, type MachineConfig } from "./config"
import { notifyProposal } from "./notify"
import {
  openReconDb,
  seedIfEmpty,
  jsonStorage,
  migrateLegacy,
  type ReconDb,
} from "./recondb"
import { getTask, markTask, saveTask } from "./tasks"
import { loadState, log, normalize, saveState, type EngageState } from "./state"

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
    const getState = async (): Promise<EngageState> => {
      const state = await loadState(storage)
      return config ? normalize(state, config.rotation, config.stateThreadLimit) : state
    }
    const save = (state: EngageState) => saveState(storage, state)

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
                  log(state, `turn end (${type.replace("session.execution.", "")}): ${detail}`)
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
        description: "Spawn the live monitor TUI on the current view (or focus and re-tile an existing one): two model-stream panes plus a steering field, tiled side by side with the opencode client",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          const result = await ensureMonitor()
          return ok(result.detail)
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
              },
              required: ["address", "port"],
              additionalProperties: false,
            },
          },
        }, ["machines"]),
        options: { namespace: "engage", codemode: true },
        execute: async ({ machines }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const list = Array.isArray(machines) ? (machines as { address?: string; port?: number; token?: string; preferredModel?: string }[]) : []
          const probed: MachineConfig[] = []
          for (const m of list.slice(0, 2)) {
            const result = await probeNode(String(m.address), Number(m.port), m.token ? String(m.token) : undefined)
            const machine: MachineConfig = {
              address: String(m.address),
              port: Number(m.port),
              token: m.token ? String(m.token) : undefined,
              vramGb: result.vramGb,
              gpuName: result.gpuName,
              role: "implementer",
              preferredModel: m.preferredModel ? String(m.preferredModel) : (result.models[0] ?? ""),
              models: result.models,
            }
            probed.push(machine)
          }
          // the biggest-VRAM node plans; the rest implement
          probed.sort((a, b) => (b.vramGb ?? 0) - (a.vramGb ?? 0))
          if (probed.length > 0) probed[0].role = "planner"
          saveStoredConfig({ machines: probed }, config.engageDbPath)
          return ok(JSON.stringify({ stored: probed }, null, 2))
        },
      })
      editor.add({
        name: "config_get",
        description: "Show the persisted machine configuration (roles, VRAM, preferred models)",
        input: schema({}),
        options: { namespace: "engage", codemode: true },
        execute: async () => {
          if (!config) return ok(`not configured: ${configError}`)
          return ok(JSON.stringify(readStoredConfig(config.engageDbPath) ?? { machines: [] }, null, 2))
        },
      })
      editor.add({
        name: "begin_project",
        description: "Collapse all tags into the current view, allocate a fresh tag (named after the project when given), move the opencode client there, spawn/focus the observer tiled side by side, and focus opencode for continued input",
        input: schema({ name: { type: "string" } }),
        options: { namespace: "engage", codemode: true },
        execute: async ({ name }, context) => {
          // workspace routines are bound to the engage session: another
          // opencode session invoking this must not hijack the workspace
          if (process.env.OPENCODE_SESSION_ID && context.sessionID !== process.env.OPENCODE_SESSION_ID) {
            return ok("engage is bound to another session — workspace setup refused here.")
          }
          const state = await getState()
          const result = await beginProject(name ? String(name) : undefined, state.sessionAgentWinid ?? null)
          if (name) {
            state.project = { name: String(name), tag: result.tag, startedAt: new Date().toISOString(), winid: result.opencode ?? undefined }
            state.brief = state.brief ?? { goal: String(name), systems: [], constraints: [] }
          }
          log(state, `project tag "${result.tag}": ${result.detail}`)
          await save(state)
          return ok(result.detail)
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
          const existing = await getState()
          const result = await beginProject(phrase || undefined, existing.sessionAgentWinid ?? null)
          existing.sessionAgentWinid = result.opencode ?? existing.sessionAgentWinid
          existing.project = null // supersede: the adoption re-records it
          await adoptPrompt(existing, save, phrase)
          await save(existing)
          await c.session.prompt({
            sessionID,
            text: `Engage phrase received: "${phrase}". A fresh project workspace "${result.tag}" is live with the observer tiled beside you (merged ${result.merged} previous tag(s)); the previous project's record was superseded. Other opencode sessions are independent — NEVER move or restash their windows; this engage workspace belongs to this session only. Interpret the phrase for the engage engine: "maximum resources" means use the full local model rotation aggressively (both hosts), keep context budget-balanced, and minimise any remote-model dependency. Parse the request portion and act on it with the engage tools, proposing a plan first when the task is non-trivial.`,
            delivery,
          })
        },
      })
    })

    return () => {}
  },
})
