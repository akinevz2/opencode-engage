import { Plugin } from "@opencode/plugin"
import { resolveConfig, type TandemConfig, type TandemOptions } from "./config"
import { runStep } from "./pipeline"
import { forceCompact } from "./compact"
import { executeOperations, guardOperations } from "./executor"
import { notifyProposal } from "./notify"
import { reconRound, runRecon, proposePaths } from "./recon"
import { inquire } from "./inquiry"
import {
  openReconDb,
  seedIfEmpty,
  jsonStorage,
  listPaths,
  listPathsDetailed,
  addPath,
  removePath,
  migrateLegacy,
  type ReconDb,
} from "./recondb"
import {
  getProposal,
  loadState,
  LOCK_KEY,
  log,
  normalize,
  saveState,
  type Proposal,
  type TandemState,
} from "./state"
import { applyProposal, rejectProposal } from "./apply"

/** Narrow view of the plugin context we rely on. */
interface TandemCtx {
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
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<unknown>
  }
  app?: { version?: string }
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

const LOCK_STALE_MS = 15 * 60 * 1000

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false }
}

function ok(content: string) {
  return { content }
}

export default Plugin.define({
  id: "unsloth-tandem",
  async setup(ctx) {
    const c = ctx as unknown as TandemCtx
    let config: TandemConfig | null = null
    let configError: string | null = null
    let db: ReconDb | null = null
    let dbError: string | null = null
    try {
      config = resolveConfig((c as unknown as { options?: TandemOptions }).options ?? {})
    } catch (e) {
      configError = (e as Error).message
    }
    if (config) {
      try {
        db = openReconDb(config.reconDbPath)
        seedIfEmpty(db)
        // One-time migration from legacy plugin storage into the SQLite kv.
        await migrateLegacy(c.storage, jsonStorage(db)).catch(() => {})
      } catch (e) {
        dbError = (e as Error).message
        db = null
      }
    }

    const storage = db ? jsonStorage(db) : c.storage
    const getState = async (): Promise<TandemState> => {
      const state = await loadState(storage)
      return config ? normalize(state, config.rotation, config.stateThreadLimit) : state
    }

    let busy = false
    const tick = async (source: string, context?: ToolContext): Promise<string> => {
      if (!config) return `not configured: ${configError}`
      if (busy) return "busy"
      busy = true
      try {
        const lock = (await storage.get(LOCK_KEY)) as { since?: number } | null
        if (lock && typeof lock.since === "number" && Date.now() - lock.since < LOCK_STALE_MS) {
          return "skipped: another step is running"
        }
        await storage.set(LOCK_KEY, { since: Date.now() })
        try {
          const state = await getState()
          // Re-reason notes forward into the session as queued messages so the
          // session agent surfaces them to the operator via the question tool.
          const operator = context
            ? (text: string) =>
                c.session
                  .prompt({ sessionID: context.sessionID, text, delivery: "queue" })
                  .then(() => undefined)
                  .catch(() => undefined)
            : undefined
          const outcome = await runStep(config, state, storage, db, operator)
          await saveState(storage, state)
          const notesSuffix = outcome.notes.length
            ? `\n\nOperator re-reason notes (surface these via the question tool):\n${outcome.notes.join("\n\n")}`
            : ""
          if (outcome.kind === "proposal") {
            notifyProposal(outcome.proposal.title, `${outcome.proposal.target} — proposal ${outcome.proposal.id} ready for approval`)
            const announce = await announceProposal(c, state, outcome.proposal)
            await saveState(storage, state)
            return `proposal ${outcome.proposal.id} (${outcome.proposal.target}: ${outcome.proposal.title})${announce ? `; ${announce}` : ""}${notesSuffix}`
          }
          return `${outcome.reason}${notesSuffix}`
        } finally {
          await storage.set(LOCK_KEY, { since: 0 }).catch(() => {})
        }
      } finally {
        busy = false
      }
    }

    const announceProposal = async (
      c2: TandemCtx,
      state: TandemState,
      proposal: Proposal,
    ): Promise<string> => {
      try {
        if (!state.sessionId) {
          const created = await c2.session.create({ title: "unsloth-tandem" })
          state.sessionId = created?.id
        }
        if (!state.sessionId) return "no session for announcement"
        const ui = proposal.requiresUi ? " (needs the Unsloth UI)" : ""
        await c2.session.synthetic({
          sessionID: state.sessionId,
          text: `unsloth-tandem: new API-configuration proposal ${proposal.id} — ${proposal.target}: ${proposal.title}${ui}. Implementer: ${proposal.implementer}. Review with tandem_show; apply with tandem_approve ${proposal.id}.`,
        })
        return `announced in session ${state.sessionId}`
      } catch (e) {
        return `announcement failed: ${(e as Error).message}`
      }
    }

    await c.tool.transform((editor) => {
      editor.namespace({
        name: "tandem",
        description: "Unsloth tandem hardening pipeline (recon on both models in parallel, plan on ws-rarebox GLM-4.7-Flash, implement on ws-minifridge with rotating models and predictive context compaction, cross-model inquiry loop, review, then apply approved configuration over the Unsloth API)",
      })
      editor.add({
        name: "step",
        description: "Run one tandem pass: plan -> (inquiries) -> parallel recon -> implement -> (inquiry loop with knowledge ejection) -> review; returns an API-configuration proposal when the reviewer accepts",
        input: schema({}),
        options: { namespace: "tandem", codemode: true },
        execute: async (_input, context) => ok(await tick("tool", context)),
      })
      editor.add({
        name: "loop",
        description: "Rapid prototyping driver: run several tandem passes back-to-back and report each outcome",
        input: schema({ passes: { type: "number" } }),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ passes }) => {
          const count = Math.max(1, Math.min(10, Number(passes) || 2))
          const lines: string[] = []
          for (let i = 0; i < count; i++) {
            const result = await tick("loop")
            lines.push(`pass ${i + 1}/${count}: ${result}`)
          }
          return ok(lines.join("\n"))
        },
      })
      editor.add({
        name: "recon",
        description: "Run a reconnaissance round: both models propose read-only probes in parallel over the SQLite probe catalog, then the probes execute against the target host; results feed back into the catalog rankings",
        input: schema({ target: { type: "string", enum: ["ws-rarebox", "ws-minifridge"] }, goal: { type: "string" } }, ["target"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ target, goal }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const models = { rarebox: config.planner, minifridge: state.active }
          const bundle = await reconRound(
            config,
            models,
            String(target),
            String(goal ?? "general reconnaissance of the current configuration state"),
            db,
          ).catch((e) => ({ error: (e as Error).message }))
          await saveState(storage, state)
          return ok(JSON.stringify(bundle, null, 2).slice(0, 8000))
        },
      })
      editor.add({
        name: "probe",
        description: "Execute specific read-only GET paths against a target host (guard-filtered); results feed the probe catalog",
        input: schema({ target: { type: "string", enum: ["ws-rarebox", "ws-minifridge"] }, paths: { type: "array", items: { type: "string" } } }, ["target", "paths"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ target, paths }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const input = Array.isArray(paths) ? (paths as string[]) : []
          const guard = guardOperations(input.map((path) => ({ method: "GET", path })))
          if (!guard.ok) return ok(`guard rejected: ${JSON.stringify(guard.rejected, null, 2)}`)
          const bundle = await runRecon(config, String(target), input, db)
          return ok(JSON.stringify(bundle, null, 2).slice(0, 8000))
        },
      })
      editor.add({
        name: "recon_paths",
        description: "Inspect or mutate the SQLite probe catalog: list (with rankings), add, or remove read-only probe paths",
        input: schema({
          add: { type: "array", items: { type: "string" } },
          remove: { type: "array", items: { type: "string" } },
        }),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ add, remove }) => {
          if (!db) return ok(`probe catalog unavailable: ${dbError}`)
          const added: string[] = []
          const removed: string[] = []
          const rejected: { path: string; reason: string }[] = []
          for (const path of Array.isArray(add) ? (add as string[]) : []) {
            if (guardOperations([{ method: "GET", path }]).ok) {
              if (addPath(db, path, "manual")) added.push(path)
            } else {
              rejected.push({ path, reason: "failed the read-only guard" })
            }
          }
          for (const path of Array.isArray(remove) ? (remove as string[]) : []) {
            if (removePath(db, path)) removed.push(path)
          }
          return ok(JSON.stringify({ added, removed, rejected, catalog: listPathsDetailed(db) }, null, 2).slice(0, 8000))
        },
      })
      editor.add({
        name: "inquire",
        description: "Cross-model inquiry: ask the other model whether it has observed an abstract state-shape configuration; an unsure/negative answer re-runs investigation (fresh parallel recon) and ejects previous knowledge from the implementer thread via compaction",
        input: schema({
          question: { type: "string" },
          direction: { type: "string", enum: ["implementer-asks-planner", "planner-asks-implementer"] },
        }, ["question"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ question, direction }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const result = await inquire(
            config,
            state,
            String(question),
            direction === "planner-asks-implementer" ? "planner-asks-implementer" : "implementer-asks-planner",
            [],
            db,
          )
          await saveState(storage, state)
          return ok(JSON.stringify(result, null, 2))
        },
      })
      editor.add({
        name: "init",
        description: "Initialise a new project context: set the brief (goal, systems, constraints) and clear steering. The planner and reviewer build their prompts from this",
        input: schema({
          goal: { type: "string" },
          systems: { type: "array", items: { type: "string" } },
          constraints: { type: "array", items: { type: "string" } },
        }, ["goal"]),
        options: { namespace: "tandem", codemode: true },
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
          await saveState(storage, state)
          return ok(`brief set; steering cleared. Invariants held: ${state.spec.invariants.length} (manage with tandem_spec).`)
        },
      })
      editor.add({
        name: "steer",
        description: "Record an operator steering directive; the next planner call must honor it",
        input: schema({ directive: { type: "string" } }, ["directive"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ directive }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          state.steering.push({ ts: new Date().toISOString(), directive: String(directive) })
          if (state.steering.length > 20) state.steering = state.steering.slice(-20)
          log(state, `steering: ${String(directive).slice(0, 80)}`)
          await saveState(storage, state)
          return ok(`steering recorded; it reaches the planner on the next pass.`)
        },
      })
      editor.add({
        name: "feedback",
        description: "Record operator feedback on an implemented feature; the next planner call sees it",
        input: schema({ feature: { type: "string" }, note: { type: "string" } }, ["feature", "note"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ feature, note }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          state.feedback.push({ ts: new Date().toISOString(), feature: String(feature), note: String(note) })
          if (state.feedback.length > 20) state.feedback = state.feedback.slice(-20)
          log(state, `feedback on ${String(feature).slice(0, 60)}`)
          await saveState(storage, state)
          return ok(`feedback recorded; it reaches the planner on the next pass.`)
        },
      })
      editor.add({
        name: "spec",
        description: "Manage the project's binding invariants (development specification): every invariant reaches the planner and reviewer on the next pass",
        input: schema({ add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } }),
        options: { namespace: "tandem", codemode: true },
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
          await saveState(storage, state)
          return ok(JSON.stringify({ added, dropped, invariants: state.spec.invariants }, null, 2))
        },
      })
      editor.add({
        name: "status",
        description: "Show the tandem state: active implementer model, per-model error stats, pending proposals, probe catalog size, recent log",
        input: schema({}),
        options: { namespace: "tandem", codemode: true },
        execute: async () => {
          const state = await getState()
          const pending = state.proposals.filter((p) => p.status === "proposed")
          return ok(
            JSON.stringify(
              {
                configured: !!config,
                configError,
                brief: state.brief,
                steering: state.steering.slice(-5),
                feedback: state.feedback.slice(-5),
                invariants: state.spec.invariants,
                probeCatalog: db ? { path: config?.reconDbPath, size: listPaths(db).length, error: dbError } : { error: dbError },
                active: state.active,
                rotation: state.rotation,
                stats: state.stats,
                pendingProposals: pending.map((p) => ({ id: p.id, target: p.target, title: p.title, requiresUi: p.requiresUi })),
                threadLength: state.thread.length,
                operatorNotes: state.operatorNotes.slice(-5),
                summary: (state.summary || "").slice(0, 200),
                recentLog: state.log.slice(-8),
              },
              null,
              2,
            ),
          )
        },
      })
      editor.add({
        name: "show",
        description: "Show the full proposal by id",
        input: schema({ id: { type: "string" } }, ["id"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ id }) => {
          const proposal = await getProposal(storage, String(id))
          return proposal ? ok(JSON.stringify(proposal, null, 2)) : ok(`no proposal ${id}`)
        },
      })
      editor.add({
        name: "approve",
        description: "Apply an approved proposal's API operations to the target Unsloth installation (guarded by a mutating-path allowlist); UI-only proposals are reported as manual",
        input: schema({ id: { type: "string" } }, ["id"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ id }) => {
          void id
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          if (!db) return ok(`probe store unavailable: ${dbError}`)
          return ok(await applyProposal(config, state, storage, String(id)))
        },
      })
      editor.add({
        name: "reject",
        description: "Mark a proposal rejected",
        input: schema({ id: { type: "string" }, reason: { type: "string" } }, ["id"]),
        options: { namespace: "tandem", codemode: true },
        execute: async ({ id, reason }) => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          return ok(await rejectProposal(state, storage, String(id), reason ? String(reason) : undefined))
        },
      })
      editor.add({
        name: "compact",
        description: "Force context compaction of the implementer thread now (the governor normally does this predictively; the inquiry loop ejects knowledge automatically on unsure/negative answers)",
        input: schema({}),
        options: { namespace: "tandem", codemode: true },
        execute: async () => {
          if (!config) return ok(`not configured: ${configError}`)
          const state = await getState()
          const acted = await forceCompact(config, state)
          await saveState(storage, state)
          return ok(`compaction: ${acted}; thread now ${state.thread.length} messages`)
        },
      })
    })

    const intervalMinutes = config?.schedule.enabled ? config.schedule.intervalMinutes : 0
    let timer: ReturnType<typeof setInterval> | undefined
    if (intervalMinutes > 0) {
      timer = setInterval(() => {
        void tick("schedule").catch(() => {})
      }, Math.max(1, intervalMinutes) * 60_000)
    }

    return () => {
      if (timer) clearInterval(timer)
      db?.close()
    }
  },
})
