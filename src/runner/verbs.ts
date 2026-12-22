/** src/runner/verbs.ts — the VERB REGISTRY: the shared spec source. The
 *  standalone CLI runner and the in-session plugin surface both read the
 *  names/help/capabilities from HERE, so the two surfaces cannot drift.
 *
 * THE HERBCTL CONTRACT (the carried-over rewire): each verb is a SPEC —
 * name, composed help, and an executor that builds its own EFFECT
 * context (the executor tensor: no shared god-context). The capability
 * flag decides the config resolution: `wm` verbs run config-free (the
 * panel's buttons execute in the WINDOW MANAGER's environment where
 * serving tokens are not guaranteed — they must not die at the config
 * front door); `models` verbs resolve the EngageConfig and return 2 on
 * a failed resolution, exactly like the pre-runner cli did.
 *
 * BEHAVIOR IS UNCHANGED: every executor body is the pre-runner switch
 * case verbatim (stdout shapes, exit codes, logger usage). */
import type { EngageConfig, EngageOptions } from "../config"
import { resolveConfig } from "../config"
import { openReconDb, seedIfEmpty, jsonStorage, type ReconDb } from "../infra/recondb"
import { loadState, normalize, normalizeFleet, saveState, type EngageState, type JsonStorage } from "../infra/state"
import { emitEvent } from "../infra/events"
import { runDelegate, compactMemory } from "../engine/delegate"
import { applyOperations } from "../engine/patcher"
import { ensureMonitor } from "../panel/window"
import { beginProject, adoptPrompt } from "../workspace/tag"
import { getTask, markTask, saveTask } from "../engine/tasks"
import { log } from "../infra/state"
import { saveStoredConfig, type MachineConfig } from "../node/machines"

export type Capability = "models" | "wm"

export interface VerbContext {
    verb: string
    /** the args AFTER the verb name */
    args: string[]
    /** resolved only for `models` verbs — undefined for `wm` verbs */
    config: EngageConfig | undefined
    state: EngageState
    storage: JsonStorage
    db: ReconDb
    /** the state-saver the bodies call: the executor tensor's identity
     *  of "save the workspace state this context owns" */
    save: () => Promise<void>
}

export interface VerbSpec {
    /** the verb name (argv[0]) */
    name: string
    /** the composed help line: usage after the verb */
    usage: string
    /** the composed help description */
    help: string
    capability: Capability
    /** the verbatim body of the pre-runner switch case */
    run: (ctx: VerbContext) => Promise<number>
}

/** the old CLI's usage() — now part of the composed help monoid */
export function usageText(): string {
    return [
        "usage: cli.ts delegate [--workdir <dir>] [--files a,b] <task words...>",
        "            show <id> | apply <id> | answer <id> <text> | reject <id> [reason]",
        "            status | compact",
        "            init <goal> | steer <directive> | feedback <feature> <note> | spec add|remove <invariant>",
    ].join("\n")
}

/** THE EXECUTORS — the verbatim switch-case bodies. The `run(ctx, args)`
 *  signature is the tensor's unit; every body keeps its prints/returns. */
export const VERBS: Record<string, VerbSpec> = {
    delegate: {
        name: "delegate",
        usage: "[--workdir <dir>] [--files a,b] <task words...>",
        help: "delegate one implementation task to the local implementer model",
        capability: "models",
        run: async (ctx) => {
            const { args, state, storage, config } = ctx
            let workdir = process.env.OPENCODE_ENGAGE_WORKDIR || process.env.HOME || "."
            let files: string[] | undefined
            const words: string[] = []
            for (let i = 0; i < args.length; i++) {
                if (args[i] === "--workdir") workdir = args[++i]
                else if (args[i] === "--files") files = (args[++i] ?? "").split(",").filter(Boolean)
                else words.push(args[i])
            }
            const task = words.join(" ").trim()
            if (!task) {
                console.log(usageText())
                return 2
            }
            const outcome = await runDelegate(config as EngageConfig, state, storage, { task, workdir, files })
            await saveState(storage, state)
            if (outcome.kind === "none") {
                console.log(outcome.reason)
                return 1
            }
            const t = outcome.task
            console.log(`task ${t.id} (${t.implementer}) — ${t.operations.length} operation(s)`)
            console.log(`summary: ${t.summary}`)
            for (const p2 of t.preview) {
                console.log(`${p2.ok ? "OK " : "BAD"} ${p2.op.action} ${p2.op.path}${p2.error ? ` (${p2.error})` : ""}`)
            }
            if (t.questions.length) console.log(`questions:\n- ${t.questions.join("\n- ")}`)
            return 0
        },
    },
    show: {
        name: "show",
        usage: "<id>",
        help: "print a task's full record (operations, preview diffs, questions)",
        capability: "models",
        run: async ({ args, storage }) => {
            const task = await getTask(storage, args[0] ?? "")
            console.log(task ? JSON.stringify(task, null, 2) : `no task ${args[0]}`)
            return task ? 0 : 1
        },
    },
    apply: {
        name: "apply",
        usage: "<id>",
        help: "apply an implemented task's file operations to its workdir",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const task = await getTask(storage, args[0] ?? "")
            if (!task) {
                console.log(`no task ${args[0]}`)
                return 1
            }
            if (task.status !== "implemented") {
                console.log(`task ${task.id} is ${task.status}, not implemented`)
                return 1
            }
            const result = await applyOperations(task.workdir, task.operations, task.preview)
            await markTask(storage, state.tasks, task.id, result.failed ? "implemented" : "applied")
            log(state, `apply ${task.id} (cli): ${result.applied.length} applied`)
            await saveState(storage, state)
            emitEvent("operator", "apply", "user", `applied ${result.applied.length} file(s): ${result.applied.join(", ")}`)
            console.log(`${result.applied.length} applied: ${result.applied.join(", ") || "none"}`)
            if (result.failed) console.log(`STOPPED at ${result.failed.path}: ${result.failed.error}`)
            return result.failed ? 1 : 0
        },
    },
    answer: {
        name: "answer",
        usage: "<id> <text>",
        help: "answer a task's implementer questions (the answers join its memory)",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const task = await getTask(storage, args[0] ?? "")
            if (!task) {
                console.log(`no task ${args[0]}`)
                return 1
            }
            task.answers.push({ ts: new Date().toISOString(), text: args.slice(1).join(" ") })
            saveTask(storage, task)
            state.thread.push({ role: "user", content: `Answer for ${task.id}: ${args.slice(1).join(" ")}`.slice(0, 1500) })
            await saveState(storage, state)
            console.log(`answer recorded`)
            return 0
        },
    },
    reject: {
        name: "reject",
        usage: "<id> [reason]",
        help: "reject an implemented task",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const done = await markTask(storage, state.tasks, args[0] ?? "", "rejected")
            log(state, `rejected ${args[0] ?? ""}${args[1] ? `: ${args.slice(1).join(" ")}` : ""}`)
            await saveState(storage, state)
            console.log(done ? `rejected ${args[0]}` : `no task ${args[0]}`)
            return done ? 0 : 1
        },
    },
    monitor: {
        name: "monitor",
        usage: "",
        help: "spawn the engage control panel",
        capability: "models",
        run: async () => {
            const result = await ensureMonitor()
            console.log(result.detail)
            return 0
        },
    },
    begin: {
        name: "begin",
        usage: "[name]",
        help: "open the project workspace tag",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const name = args.join(" ").trim() || undefined
            const result = await beginProject(name)
            if (name) {
                state.project = { name, tag: result.tag, startedAt: new Date().toISOString() }
                state.brief = state.brief ?? { goal: name, systems: [], constraints: [] }
            }
            log(state, `project tag "${result.tag}" via cli: ${result.detail}`)
            await saveState(storage, state)
            console.log(result.detail)
            return 0
        },
    },
    adopt: {
        name: "adopt",
        usage: "<prompt summary>",
        help: "adopt a prompt summary as the project brief",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const result = await adoptPrompt(state, async (s) => saveState(storage, s), args.join(" "))
            console.log(result.detail)
            return 0
        },
    },
    compact: {
        name: "compact",
        usage: "",
        help: "force compaction of the implementer working memory",
        capability: "models",
        run: async ({ args, state, storage, config }) => {
            const acted = await compactMemory(config as EngageConfig, state)
            await saveState(storage, state)
            console.log(`compaction: ${acted}; thread now ${state.thread.length} messages`)
            void args
            return 0
        },
    },
    heal: {
        name: "heal",
        usage: "",
        help: "restore the default workspace layout and collect extra windows",
        capability: "models",
        run: async ({ state, storage }) => {
            // the control panel's heal button invokes this — restore the
            // default layout and collect the workspace's additional windows
            // into the panel frame
            const { healLayout } = await import("../console/mini")
            console.log(await healLayout(state, storage))
            await saveState(storage, state)
            return 0
        },
    },
    "session-close": {
        name: "session-close",
        usage: "",
        help: "the panel's close button: signal every opencode on the workspace tag to exit",
        capability: "wm",
        run: async ({ state, storage }) => {
            // the control panel's close button: signal EVERY opencode
            // instance on the workspace tag to EXIT — the main-frame
            // terminals remain (the opencode TUIs die, the terminals
            // hosting them stay). The consoles' minis report their exit
            // over the socket; the panel closes; the workspace persists.
            const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
            const { clientAlive, clientPid, terminateClient, findOpencodeChild, terminate } = await import("../registry/placement")
            const { listResources } = await import("../registry/store")
            const handles = await listResources(storage)
            const workspace = handles.find((h) => h.component === "project-tag" && h.state === "live")
            const tag = workspace?.tag ?? state.project?.tag
            if (!tag) {
                console.log("no workspace open — nothing to close")
                return 0
            }
            const dump = execFileSync("herbstclient", ["dump", tag], { encoding: "utf8", timeout: 5000 })
            const winids = [...new Set(dump.match(/0x[0-9a-f]+/g) ?? [])]
            const signaled: string[] = []
            for (const winid of winids) {
                if (!clientAlive(winid)) continue
                const title = (execFileSync("herbstclient", ["attr", `clients.${winid}.title`], { encoding: "utf8", timeout: 5000 }).trim() || "")
                const terminalPid = clientPid(winid)
                const oc = findOpencodeChild(terminalPid)
                if (oc) {
                    try {
                        process.kill(oc, "SIGTERM")
                        signaled.push(`${winid} (${title.slice(0, 30)} — opencode pid ${oc})`)
                    } catch {
                        /* the instance is already gone */
                    }
                } else if (title.startsWith("engage-control-panel") || title.startsWith("opencode-engage-")) {
                    // the panel: its process is the instance (no opencode child)
                    terminateClient(winid)
                    terminate(clientPid(winid))
                    signaled.push(`${winid} (panel closed)`)
                }
            }
            console.log(
                [
                    `session closing on "${tag}": ${signaled.length} opencode instance(s) signaled to exit`,
                    ...signaled.map((s2) => `  - ${s2}`),
                    `the terminals in the main frame remain; the workspace persists until the last terminal exits`,
                ].join("\n"),
            )
            return 0
        },
    },
    "configure-request": {
        name: "configure-request",
        usage: "",
        help: "the panel's configure button: interrupt + steer the MRU main session",
        capability: "wm",
        run: async ({ state }) => {
            // the control panel's configure button: focus the MRU main
            // opencode window, INTERRUPT EVERY main client currently using
            // this workspace (they all compete for the same nodes), and
            // steer the focused session back into the configure flow
            const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
            const { clientAlive, focusClient, findClientsByTitle } = await import("../registry/placement")
            const mains: Record<string, { sessionID?: string; lastFocusedAt?: string }> = state.fleet.mains ?? {}
            const caller = process.env.OPENCODE_SESSION_ID
            const interrupts: string[] = []
            let mruWinid: string | null = null
            let mruSession: string | undefined
            {
                const ranked = Object.entries(mains)
                    .filter(([winid]) => clientAlive(winid))
                    .sort((a, b) => (b[1].lastFocusedAt ?? "").localeCompare(a[1].lastFocusedAt ?? ""))
                // SELF-INTERRUPTION GUARD: the calling session is never its
                // own interrupt target — an agent that tests the button must
                // not kill its own tool call
                for (const [winid, entry] of ranked) {
                    if (!entry.sessionID) continue
                    if (caller && entry.sessionID === caller) continue
                    try {
                        execFileSync("opencode", ["api", "post", `/api/session/${entry.sessionID}/interrupt`], { stdio: "ignore", timeout: 15_000 })
                        interrupts.push(entry.sessionID)
                    } catch {
                        /* not running — interrupt is best-effort */
                    }
                    if (!mruWinid) {
                        mruWinid = winid
                        mruSession = entry.sessionID
                    }
                }
            }
            if (!mruWinid) mruWinid = findClientsByTitle("OC |")[0] ?? null
            if (!mruWinid) {
                console.log("no main opencode window found — cannot reconfigure")
                return 1
            }
            focusClient(mruWinid)
            if (!mruSession) {
                console.log(`focused ${mruWinid}, but its session id is unknown — cannot steer; use /reload or restart the session to reach the configure flow`)
                return 1
            }
            if (caller && mruSession === caller) {
                console.log("the only main window is the calling session — steer skipped (an agent cannot reconfigure itself mid-run; click the button from the panel instead)")
                return 0
            }
            const prompt = JSON.stringify({
                text:
                    "engage: re-run the node configuration flow. Ask me what to change — add a node (hostname, port, token), delete a node, or edit one — and which models make up each node's valid set (first = primary, the rest are fallbacks on high error rate). Apply with engage config_set, then offer fleet_assign.",
                delivery: "steer",
            })
            try {
                execFileSync("opencode", ["api", "post", `/api/session/${mruSession}/prompt`, "--data", prompt], { stdio: "ignore", timeout: 15_000 })
                console.log(
                    `configure requested: ${interrupts.length} session(s) interrupted (${interrupts.join(", ") || "none running"}); ${mruWinid} (session ${mruSession}) steered into the configure flow`,
                )
            } catch (e) {
                console.log(`steer failed: ${(e as Error).message}`)
                return 1
            }
            return 0
        },
    },
    init: {
        name: "init",
        usage: "<goal>",
        help: "set the brief and clear steering",
        capability: "models",
        run: async ({ args, state, storage }) => {
            state.brief = { goal: args.join(" "), systems: [], constraints: [] }
            state.steering = []
            log(state, `brief initialised via cli: ${state.brief.goal.slice(0, 80)}; steering cleared`)
            await saveState(storage, state)
            console.log(`brief set; steering cleared; invariants held: ${state.spec.invariants.length}`)
            return 0
        },
    },
    steer: {
        name: "steer",
        usage: "<directive>",
        help: "record a steering directive (binds the next delegation)",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const directive = args.join(" ")
            state.steering.push({ ts: new Date().toISOString(), directive })
            if (state.steering.length > 20) state.steering = state.steering.slice(-20)
            log(state, `steering via cli: ${directive.slice(0, 80)}`)
            await saveState(storage, state)
            emitEvent("operator", "steer", "user", directive)
            console.log(`steering recorded; binds the next delegation`)
            return 0
        },
    },
    feedback: {
        name: "feedback",
        usage: "<feature> <note>",
        help: "record operator feedback on an implemented feature (binds every future delegation)",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const [feature, ...rest] = args
            state.feedback.push({ ts: new Date().toISOString(), feature: feature ?? "", note: rest.join(" ") })
            if (state.feedback.length > 20) state.feedback = state.feedback.slice(-20)
            log(state, `feedback via cli on ${String(feature).slice(0, 60)}`)
            await saveState(storage, state)
            emitEvent("operator", "feedback", "user", `${feature}: ${rest.join(" ")}`)
            console.log(`feedback recorded; binds the next delegation`)
            return 0
        },
    },
    spec: {
        name: "spec",
        usage: "add|remove <invariant>",
        help: "manage the spec invariants",
        capability: "models",
        run: async ({ args, state, storage }) => {
            const [sub, ...rest] = args
            const added: string[] = []
            const dropped: string[] = []
            const text = rest.join(" ").trim()
            if (sub === "add" && text && !state.spec.invariants.includes(text)) state.spec.invariants.push(text), added.push(text)
            if (sub === "remove") {
                const before = state.spec.invariants.length
                state.spec.invariants = state.spec.invariants.filter((i) => i !== text)
                if (state.spec.invariants.length < before) dropped.push(text)
            }
            log(state, `spec via cli: +${added.length} -${dropped.length} (total ${state.spec.invariants.length})`)
            await saveState(storage, state)
            console.log(JSON.stringify({ added, dropped, invariants: state.spec.invariants }, null, 2))
            return 0
        },
    },
    configure: {
        name: "configure",
        usage: "<address:port> [<address:port>]",
        help: "non-interactive node configuration (probe, auto model selection)",
        capability: "models",
        run: async ({ args, config }) => {
            // non-interactive: explicit address:port args, auto model
            // selection (first model per node); the in-session
            // /engage-configure offers the question-driven fine selection
            const targets = args.filter((a) => !a.startsWith("--")).map((a) => {
                const [address, port] = a.split(":")
                return { address, port: Number(port) || 11434 }
            })
            if (targets.length === 0 || targets.length > 2) {
                console.log("usage: cli.ts configure <address:port> [<address:port>]  (1-2 machines)")
                return 2
            }
            const { probeNode } = await import("../node/probe")
            const machines: MachineConfig[] = []
            for (const t of targets) {
                const result = await probeNode(t.address, t.port)
                if (result.error) {
                    console.log(`${t.address}:${t.port}: ${result.error}`)
                    continue
                }
                machines.push({
                    address: t.address,
                    port: t.port,
                    role: "implementer",
                    preferredModel: result.models[0] ?? "",
                    models: result.models,
                    vramGb: result.vramGb,
                    gpuName: result.gpuName,
                })
                console.log(`${t.address}:${t.port}: unsloth=${result.unsloth} vram=${result.vramGb ?? "?"}GB models=${result.models.length}`)
            }
            machines.sort((a, b) => (b.vramGb ?? 0) - (a.vramGb ?? 0))
            if (machines.length > 0) machines[0].role = "planner"
            saveStoredConfig({ machines }, config?.engageDbPath)
            console.log(JSON.stringify({ stored: machines }, null, 2))
            return 0
        },
    },
    status: {
        name: "status",
        usage: "",
        help: "print the engage state (brief, steering, tasks, usage, log)",
        capability: "models",
        run: async ({ state, config }) => {
            const tokens = state.usage.reduce((n, u) => n + u.prompt + u.completion, 0)
            console.log(JSON.stringify({
                dbPath: config?.engageDbPath,
                brief: state.brief,
                steering: state.steering.slice(-5),
                feedback: state.feedback.slice(-5),
                invariants: state.spec.invariants,
                active: state.active,
                rotation: state.rotation,
                stats: state.stats,
                tasks: state.tasks.slice(-10),
                threadLength: state.thread.length,
                usageTokens: tokens,
                recentLog: state.log.slice(-8),
            }, null, 2))
            return 0
        },
    },
    "forum-vote": {
        name: "forum-vote",
        usage: "",
        help: "the panel's autoconfigure button: tally JSON on stdout",
        capability: "models",
        run: async ({ config, state, storage }) => {
            const { runForumVote } = await import("../engine/forum")
            const tally = await runForumVote(config as EngageConfig, state, storage)
            console.log(JSON.stringify(tally))
            return 0
        },
    },
    "fleet-apply": {
        name: "fleet-apply",
        usage: "[<assignments JSON>]",
        help: "the panel's save button: apply the fleet assignments",
        capability: "models",
        run: async ({ args, config, state, storage }) => {
            const { applyFleetAssignments } = await import("../engine/forum")
            const assignments = JSON.parse(args[0] ?? "[]") as { node: string; role: string; model: string }[]
            const { accepted, rejected } = await applyFleetAssignments(config as EngageConfig, state, storage, assignments)
            console.log(JSON.stringify({ accepted, rejected }))
            return 0
        },
    },
    ping: {
        name: "ping",
        usage: "",
        help: "the panel's spawn-path probe",
        capability: "models",
        run: async () => {
            const { logger } = await import("../infra/log")
            logger.info("cli", "ping received — the panel button spawn path works", { pid: process.pid })
            console.log("pong")
            return 0
        },
    },
}
