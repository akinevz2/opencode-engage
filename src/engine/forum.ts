/** The forum vote + the role assignment application: ONE implementation for
 * the plugin tool and the CLI verb (the panel's modal drives both through
 * the CLI), so the flow can never diverge. */
import type { EngageConfig } from "../config"
import { readStoredConfig, resolveToken, saveStoredConfig, type Endpoint, type MachineConfig } from "../node/machines"
import { chat, extractJson, warmup } from "../node/api"
import { validateAgentResponse } from "../contracts"
import { isRole, markNodeAvailability, type ForumTally, type Role } from "../fleet"
import { log, saveState, type EngageState, type JsonStorage } from "../infra/state"
import { logger } from "../infra/log"
import { emitEvent } from "../infra/events"
// (the node key is derived inline — delegate.ts keeps its own private helper)

/** THE FORUM VOTE: each configured node's assigned model is asked which
 * role(s) it thinks it would best fill; responses are validated against the
 * vote contract and tallied per role. */
export async function runForumVote(
  config: EngageConfig,
  state: EngageState,
  storage: JsonStorage,
): Promise<ForumTally> {
  const stored = readStoredConfig(config.engageDbPath)
  if (!stored?.machines?.length) return { ts: new Date().toISOString(), votes: [{ node: "none", error: "no machines configured" }], aggregate: {} }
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
        markNodeAvailability(state, node, false, `vote: unexpected response kind`)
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
  await saveState(storage, state)
  return tally
}

export interface FleetAssignment {
  node: string
  role: string
  model: string
}

export interface AssignmentResult {
  node: string
  role: Role
  model: string
  warmed: boolean
}

/** THE ASSIGNMENT APPLICATION: stores role+model per node (the store AND
 * the session), warms the assigned models, and reports the mapping. Shared
 * by the fleet_assign tool and the panel's save button (via the CLI). */
export async function applyFleetAssignments(
  config: EngageConfig,
  state: EngageState,
  storage: JsonStorage,
  assignments: FleetAssignment[],
): Promise<{ accepted: AssignmentResult[]; rejected: string[] }> {
  const stored = readStoredConfig(config.engageDbPath)
  if (!stored?.machines?.length) return { accepted: [], rejected: ["no machines configured — run config_set first"] }
  const accepted: AssignmentResult[] = []
  const rejected: string[] = []
  for (const entry of assignments) {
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
    const persist = readStoredConfig(config.engageDbPath) ?? { machines: stored.machines }
    saveStoredConfig(
      {
        ...persist,
        machines: persist.machines,
        assignments: { ...(persist.assignments ?? {}), [node]: { role, model, ts } },
      },
      config.engageDbPath,
    )
    const endpoint: Endpoint = {
      base: `http://${machine.address}:${machine.port}`,
      key: resolveToken(machine.token),
    }
    warmup(endpoint, model, { maxSeqLength: config.maxSeqLength })
    accepted.push({ node, role, model, warmed: true })
    emitEvent("operator", "note", "system", `fleet assign: ${node} -> ${role} (${model})`)
  }
  log(state, `fleet assign: ${accepted.length} accepted, ${rejected.length} rejected`)
  await saveState(storage, state)
  return { accepted, rejected }
}

/** Informative model details for the assignment modal: parameters and
 * quantization parsed from the model id, plus a VRAM-fit note against the
 * host. */
export function modelDetails(model: string, machine?: MachineConfig): string {
  const params = model.match(/(\d+(?:\.\d+)?)B/)?.[1]
  const active = model.match(/(\d+(?:\.\d+)?)B-A(\d+(?:\.\d+)?)B/)?.[2]
  const quant = model.match(/(IQ\d_\w+|Q\d_K_\w+|Q\d_\d|BF16|F16|MXFP4\w*)/)?.[1]
  const bits = quant?.match(/Q(\d)/)?.[1] ?? quant?.match(/MXFP4/) ? "4" : quant?.match(/BF16|F16/) ? "16" : null
  const parts: string[] = []
  if (params) {
    parts.push(`${params}B params${active ? ` (${active}B active)` : ""}`)
    if (bits && machine?.vramGb) {
      const estGb = Number(params) * (Number(bits) / 8) * 1.15
      const fit = estGb <= machine.vramGb ? "fits" : "TIGHT"
      parts.push(`~${estGb.toFixed(1)} GiB on ${machine.vramGb} GiB — ${fit}`)
    }
  }
  if (quant) parts.push(quant)
  return parts.join(" · ")
}
