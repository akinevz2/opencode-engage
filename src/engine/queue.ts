/** The independent-job queue: submitted by a session's agent, executed when
 * the session's agents are idle AND the job's required node (if any) is
 * reachable. A blocking entry stays queued until its node reaches an
 * available state; the WAITING notification fires ONCE per job. */
import type { EngageConfig } from "../config"
import { readStoredConfig, resolveToken } from "../node/machines"
import { probeNode } from "../node/probe"
import { runDelegate } from "./delegate"
import { markNodeAvailability, type QueuedJob } from "../fleet"
import { log, saveState, type EngageState, type JsonStorage } from "../infra/state"
import { logger } from "../infra/log"
import { emitEvent } from "../infra/events"

/** Availability of a node = a fresh probe (the recorded availability is the
 * last OBSERVATION; the gate demands a CURRENT one). */
async function nodeAvailable(config: EngageConfig, node: string): Promise<boolean> {
  const stored = readStoredConfig(config.engageDbPath)
  const machine = stored?.machines.find((m) => `${m.address}:${m.port}` === node)
  if (!machine) return false
  const probe = await probeNode(machine.address, machine.port, resolveToken(machine.token))
  const reachable = probe.models.length > 0
  return reachable
}

/** One queue pass for a session: every job whose node is available (or with
 * no requirement) runs NOW through the normal delegate pipeline; blocked
 * entries stay queued with a one-time waiting notice. */
export async function processJobQueue(
  state: EngageState,
  storage: JsonStorage,
  config: EngageConfig,
  sessionID: string,
): Promise<string> {
  const mine = state.queue.filter((j) => j.sessionID === sessionID)
  if (mine.length === 0) return "no queued jobs"
  const ran: string[] = []
  const waiting: string[] = []
  for (const job of mine) {
    if (job.requiredNode) {
      const available = await nodeAvailable(config, job.requiredNode)
      markNodeAvailability(state, job.requiredNode, available, available ? undefined : "required by a queued job")
      if (!available) {
        // BLOCKING: stay queued until the node reaches an available state
        if (!job.notifiedAt) {
          job.notifiedAt = new Date().toISOString()
          job.status = "waiting"
          emitEvent("operator", "note", "system", `job ${job.id} waits: node ${job.requiredNode} not reachable yet`)
        }
        waiting.push(job.id)
        continue
      }
    }
    // submit: the delegate pipeline runs detached (the session is idle)
    state.queue = state.queue.filter((j) => j.id !== job.id)
    ran.push(job.id)
    emitEvent("operator", "note", "system", `job ${job.id} submitted to the delegate machinery (node ${job.requiredNode ?? "any"})`)
    void runDelegate(config, state, jsonStorageOf(storage), {
      task: job.task,
      workdir: job.workdir,
    })
      .then(async (outcome) => {
        await saveState(storage, state)
        logger.info("queue", `job ${job.id} completed`, { kind: outcome.kind })
      })
      .catch(async (e) => {
        logger.error("queue", `job ${job.id} failed`, { error: String(e) })
        await saveState(storage, state)
      })
  }
  log(state, `queue pass: ${ran.length} submitted, ${waiting.length} waiting`)
  return [
    ran.length ? `submitted: ${ran.join(", ")}` : "",
    waiting.length ? `blocking until their node is available: ${waiting.join(", ")}` : "",
  ].filter(Boolean).join("; ") || "queue pass: nothing to do"
}

// the storage passed in IS the json storage — reuse it directly
function jsonStorageOf(storage: JsonStorage): JsonStorage {
  return storage
}
