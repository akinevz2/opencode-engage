#!/usr/bin/env bun
import { emitEvent } from "./infra/events"
/**
 * Standalone CLI for the opencode engage delegation engine.
 *
 * Runs outside OpenCode against the same SQLite store the plugin uses
 * (~/.local/state/opencode-engage/engage.db), so manual invocation and
 * introspection need no live session:
 *
 *   bun run src/cli.ts delegate [--workdir <dir>] [--files a,b] <task words...>
 *   bun run src/cli.ts show <id> | apply <id> | answer <id> <text> | reject <id> [reason]
 *   bun run src/cli.ts status | compact
 *   bun run src/cli.ts init <goal> | steer <directive> | feedback <feature> <note> | spec add|remove <invariant>
 */
import { resolveConfig, type EngageConfig, type EngageOptions } from "./config"
import { openReconDb, seedIfEmpty, jsonStorage, type ReconDb } from "./infra/recondb"
import { loadState, log, normalize, normalizeFleet, saveState } from "./infra/state"
import { runDelegate, compactMemory } from "./engine/delegate"
import { saveStoredConfig, type MachineConfig } from "./node/machines"
import { applyOperations } from "./engine/patcher"
import { ensureMonitor } from "./panel/window"
import { beginProject, adoptPrompt } from "./workspace/tag"
import { getTask, markTask, saveTask } from "./engine/tasks"

function openStore(file: string): { db: ReconDb; storage: ReturnType<typeof jsonStorage> } {
  const db = openReconDb(file)
  seedIfEmpty(db)
  return { db, storage: jsonStorage(db) }
}

function usage(): string {
  return [
    "usage: cli.ts delegate [--workdir <dir>] [--files a,b] <task words...>",
    "            show <id> | apply <id> | answer <id> <text> | reject <id> [reason]",
    "            status | compact",
    "            init <goal> | steer <directive> | feedback <feature> <note> | spec add|remove <invariant>",
  ].join("\n")
}

async function main(): Promise<number> {
  const [verb, ...args] = process.argv.slice(2)

  // the WM verbs (the panel's buttons) run in the WINDOW MANAGER's
  // environment — the serving tokens are NOT guaranteed there. They must
  // not die at the config front door: resolve the config only for the
  // verbs that actually serve models.
  const WM_ONLY = verb === "session-close" || verb === "configure-request"
  const options: EngageOptions = process.env.OPENCODE_ENGAGE_OPTIONS
    ? JSON.parse(process.env.OPENCODE_ENGAGE_OPTIONS)
    : {}
  let config: EngageConfig | undefined
  if (WM_ONLY) {
    config = undefined
  } else {
    try {
      config = resolveConfig(options)
    } catch (e) {
      console.error(`config: ${(e as Error).message}`)
      return 2
    }
  }

  const { db, storage } = openStore(config?.engageDbPath ?? `${process.env.HOME}/.local/state/opencode-engage/engage.db`)
  const state = config
    ? normalize(await loadState(storage), config.rotation, config.stateThreadLimit)
    : normalizeFleet(await loadState(storage))
  if (!config && !WM_ONLY) {
    // unreachable in practice (resolveConfig already failed) — keeps the
    // model-serving verbs honest below
    return 2
  }

  if (verb === "forum-vote") {
    // the panel's autoconfigure button: prints the tally JSON on stdout
    const { runForumVote } = await import("./engine/forum")
    const tally = await runForumVote(config as EngageConfig, state, storage)
    console.log(JSON.stringify(tally))
    return 0
  }
  if (verb === "fleet-apply") {
    // the panel's save button: assignments arrive as one JSON argument
    const { applyFleetAssignments } = await import("./engine/forum")
    const assignments = JSON.parse(args[0] ?? "[]") as { node: string; role: string; model: string }[]
    const { accepted, rejected } = await applyFleetAssignments(config as EngageConfig, state, storage, assignments)
    console.log(JSON.stringify({ accepted, rejected }))
    return 0
  }
  if (verb === "ping") {
    // spawn-path probe: the panel's buttons land here when they work
    const { logger } = await import("./infra/log")
    logger.info("cli", "ping received — the panel button spawn path works", { pid: process.pid })
    console.log("pong")
    return 0
  }
  switch (verb ?? "status") {
    case "delegate": {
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
        console.log(usage())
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
      for (const p of t.preview) {
        console.log(`${p.ok ? "OK " : "BAD"} ${p.op.action} ${p.op.path}${p.error ? ` (${p.error})` : ""}`)
      }
      if (t.questions.length) console.log(`questions:\n- ${t.questions.join("\n- ")}`)
      return 0
    }
    case "show": {
      const task = await getTask(storage, args[0] ?? "")
      console.log(task ? JSON.stringify(task, null, 2) : `no task ${args[0]}`)
      return task ? 0 : 1
    }
    case "apply": {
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
    }
    case "answer": {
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
    }
    case "reject": {
      const done = await markTask(storage, state.tasks, args[0] ?? "", "rejected")
      log(state, `rejected ${args[0] ?? ""}${args[1] ? `: ${args.slice(1).join(" ")}` : ""}`)
      await saveState(storage, state)
      console.log(done ? `rejected ${args[0]}` : `no task ${args[0]}`)
      return done ? 0 : 1
    }
    case "monitor": {
      const result = await ensureMonitor()
      console.log(result.detail)
      return 0
    }
    case "begin": {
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
    }
    case "adopt": {
      const result = await adoptPrompt(state, async (s) => saveState(storage, s), args.join(" "))
      console.log(result.detail)
      return 0
    }
    case "compact": {
      const acted = await compactMemory(config as EngageConfig, state)
      await saveState(storage, state)
      console.log(`compaction: ${acted}; thread now ${state.thread.length} messages`)
      return 0
    }
    case "heal": {
      // the control panel's heal button invokes this — restore the default
      // layout and collect the workspace's additional windows into the
      // panel frame
      const { healLayout } = await import("./console/mini")
      console.log(await healLayout(state, storage))
      await saveState(storage, state)
      return 0
    }
    case "session-close": {
      // the control panel's close button: signal EVERY opencode instance on
      // the workspace tag to EXIT — the main-frame terminals remain (the
      // opencode TUIs die, the terminals hosting them stay). The consoles'
      // minis report their exit over the socket (the node leaves the
      // session); the panel itself closes; the workspace persists.
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      const { clientAlive, clientPid, terminateClient, findOpencodeChild, terminate } = await import("./registry/placement")
      const { listResources } = await import("./registry/store")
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
    }
    case "configure-request": {
      // the control panel's configure button: focus the MRU main opencode
      // window, INTERRUPT EVERY main client currently using this workspace
      // (they all compete for the same nodes), and steer the focused
      // session back into the configure flow (add/delete/edit nodes)
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
      const { clientAlive, focusClient, findClientsByTitle } = await import("./registry/placement")
      // the mains registry comes from the STORE (the socket retired the
      // mains.json file channel)
      const mains: Record<string, { sessionID?: string; lastFocusedAt?: string }> = state.fleet.mains ?? {}
      const caller = process.env.OPENCODE_SESSION_ID
      const interrupts: string[] = []
      let mruWinid: string | null = null
      let mruSession: string | undefined
      {
        const ranked = Object.entries(mains)
          .filter(([winid]) => clientAlive(winid))
          .sort((a, b) => (b[1].lastFocusedAt ?? "").localeCompare(a[1].lastFocusedAt ?? ""))
        // SELF-INTERRUPTION GUARD: the calling session (the agent running
        // this verb) is never its own interrupt target — an agent that
        // tests the button must not kill its own tool call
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
    }
    case "init": {
      state.brief = { goal: args.join(" "), systems: [], constraints: [] }
      state.steering = []
      log(state, `brief initialised via cli: ${state.brief.goal.slice(0, 80)}; steering cleared`)
      await saveState(storage, state)
      console.log(`brief set; steering cleared; invariants held: ${state.spec.invariants.length}`)
      return 0
    }
    case "steer": {
      const directive = args.join(" ")
      state.steering.push({ ts: new Date().toISOString(), directive })
      if (state.steering.length > 20) state.steering = state.steering.slice(-20)
      log(state, `steering via cli: ${directive.slice(0, 80)}`)
      await saveState(storage, state)
      emitEvent("operator", "steer", "user", directive)
      console.log(`steering recorded; binds the next delegation`)
      return 0
    }
    case "feedback": {
      const [feature, ...rest] = args
      state.feedback.push({ ts: new Date().toISOString(), feature: feature ?? "", note: rest.join(" ") })
      if (state.feedback.length > 20) state.feedback = state.feedback.slice(-20)
      log(state, `feedback via cli on ${String(feature).slice(0, 60)}`)
      await saveState(storage, state)
      emitEvent("operator", "feedback", "user", `${feature}: ${rest.join(" ")}`)
      console.log(`feedback recorded; binds the next delegation`)
      return 0
    }
    case "spec": {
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
    }
    case "configure": {
      // non-interactive: explicit address:port args, auto model selection
      // (first model per node); the in-session /engage-configure offers the
      // question-driven fine selection
      const targets = args.filter((a) => !a.startsWith("--")).map((a) => {
        const [address, port] = a.split(":")
        return { address, port: Number(port) || 11434 }
      })
      if (targets.length === 0 || targets.length > 2) {
        console.log("usage: cli.ts configure <address:port> [<address:port>]  (1-2 machines)")
        return 2
      }
      const { probeNode } = await import("./node/probe")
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
    }
    case "status": {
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
    }
    default:
      console.log(usage())
      return 0
  }
}

process.exit(await main())
