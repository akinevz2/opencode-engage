#!/usr/bin/env bun
/**
 * Standalone CLI for the unsloth tandem pipeline.
 *
 * Runs outside OpenCode against the same SQLite store the plugin uses
 * (~/.local/state/unsloth-tandem/recon.db), so manual invocation and
 * introspection need no live session:
 *
 *   bun run src/cli.ts step            one pipeline pass
 *   bun run src/cli.ts loop <n>        n back-to-back passes
 *   bun run src/cli.ts status          state, stats, catalog, recent log
 *   bun run src/cli.ts show <id>       full proposal JSON
 *   bun run src/cli.ts approve <id>    apply the proposal's API operations
 *   bun run src/cli.ts reject <id> [reason]
 *   bun run src/cli.ts paths [add|remove <path>]
 */
import { resolveConfig, type TandemOptions } from "./config"
import {
  openReconDb,
  seedIfEmpty,
  jsonStorage,
  listPathsDetailed,
  addPath,
  removePath,
  type ReconDb,
} from "./recondb"
import { getProposal, loadState, log, normalize, saveState } from "./state"
import { runStep } from "./pipeline"
import { applyProposal, rejectProposal } from "./apply"
import { guardOperations } from "./executor"

function openStore(file: string): { db: ReconDb; storage: ReturnType<typeof jsonStorage> } {
  const db = openReconDb(file)
  seedIfEmpty(db)
  return { db, storage: jsonStorage(db) }
}

async function main(): Promise<number> {
  const [verb, ...args] = process.argv.slice(2)
  const optionsEnv = process.env.UNSLOTH_TANDEM_OPTIONS
  const options: TandemOptions = optionsEnv ? JSON.parse(optionsEnv) : {}
  let config
  try {
    config = resolveConfig(options)
  } catch (e) {
    console.error(`config: ${(e as Error).message}`)
    return 2
  }

  const { db, storage } = openStore(config.reconDbPath)
  const state = normalize(await loadState(storage), config.rotation, config.stateThreadLimit)

  switch (verb ?? "status") {
    case "step": {
      const outcome = await runStep(config, state, storage, db)
      await saveState(storage, state)
      console.log(outcome.kind === "proposal"
        ? `proposal ${outcome.proposal.id} (${outcome.proposal.target}: ${outcome.proposal.title})`
        : outcome.reason)
      if (outcome.notes.length) console.log(`\nre-reason notes:\n${outcome.notes.join("\n\n")}`)
      return 0
    }
    case "loop": {
      const count = Math.max(1, Math.min(10, Number(args[0]) || 2))
      for (let i = 0; i < count; i++) {
        const outcome = await runStep(config, state, storage, db)
        await saveState(storage, state)
        console.log(`pass ${i + 1}/${count}: ${outcome.kind === "proposal" ? `proposal ${outcome.proposal.id}` : outcome.reason}`)
      }
      return 0
    }
    case "status": {
      const pending = state.proposals.filter((p) => p.status === "proposed")
      console.log(JSON.stringify({
        dbPath: config.reconDbPath,
        brief: state.brief,
        steering: state.steering.slice(-5),
        feedback: state.feedback.slice(-5),
        invariants: state.spec.invariants,
        active: state.active,
        rotation: state.rotation,
        stats: state.stats,
        pendingProposals: pending.map((p) => ({ id: p.id, target: p.target, title: p.title, requiresUi: p.requiresUi })),
        probeCatalog: listPathsDetailed(db).length,
        threadLength: state.thread.length,
        operatorNotes: state.operatorNotes.slice(-5),
        recentLog: state.log.slice(-8),
      }, null, 2))
      return 0
    }
    case "show": {
      const proposal = await getProposal(storage, args[0] ?? "")
      console.log(proposal ? JSON.stringify(proposal, null, 2) : `no proposal ${args[0]}`)
      return proposal ? 0 : 1
    }
    case "approve": {
      console.log(await applyProposal(config, state, storage, args[0] ?? ""))
      return 0
    }
    case "reject": {
      console.log(await rejectProposal(state, storage, args[0] ?? "", args[1]))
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
      console.log(`steering recorded; reaches the planner on the next pass`)
      return 0
    }
    case "feedback": {
      const [feature, ...rest] = args
      state.feedback.push({ ts: new Date().toISOString(), feature: feature ?? "", note: rest.join(" ") })
      if (state.feedback.length > 20) state.feedback = state.feedback.slice(-20)
      log(state, `feedback via cli on ${String(feature).slice(0, 60)}`)
      await saveState(storage, state)
      console.log(`feedback recorded; reaches the planner on the next pass`)
      return 0
    }
    case "spec": {
      const [sub, ...rest] = args
      const added: string[] = []
      const dropped: string[] = []
      if (sub === "add" || sub === "remove") {
        const text = rest.join(" ").trim()
        if (sub === "add") {
          if (text && !state.spec.invariants.includes(text)) {
            state.spec.invariants.push(text)
            added.push(text)
          }
        } else {
          const before = state.spec.invariants.length
          state.spec.invariants = state.spec.invariants.filter((i) => i !== text)
          if (state.spec.invariants.length < before) dropped.push(text)
        }
      }
      log(state, `spec via cli: +${added.length} -${dropped.length} (total ${state.spec.invariants.length})`)
      await saveState(storage, state)
      console.log(JSON.stringify({ added, dropped, invariants: state.spec.invariants }, null, 2))
      return 0
    }
    case "paths": {
      const sub = args[0]
      if (sub === "add" || sub === "remove") {
        const path = args[1]
        if (!path) {
          console.error("usage: paths add|remove <path>")
          return 2
        }
        if (sub === "add") {
          if (!guardOperations([{ method: "GET", path }]).ok) {
            console.error("path failed the read-only guard")
            return 2
          }
          addPath(db, path, "manual")
        } else {
          removePath(db, path)
        }
      }
      console.log(JSON.stringify(listPathsDetailed(db), null, 2))
      return 0
    }
    default:
      console.log("usage: cli.ts step | loop <n> | status | show <id> | approve <id> | reject <id> [reason] | paths [add|remove <path>]")
      return 0
  }
}

process.exit(await main())
