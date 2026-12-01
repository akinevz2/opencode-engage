import type { TandemConfig } from "./config"
import { executeOperations, guardOperations } from "./executor"
import { getProposal, log, markProposal, saveState, type JsonStorage, type Proposal, type TandemState } from "./state"

/**
 * Applies an approved proposal: marks it approved, guards the operations, then
 * executes them against the target Unsloth API. Shared by the plugin tool and
 * the standalone CLI so both behave identically.
 */
export async function applyProposal(
  config: TandemConfig,
  state: TandemState,
  storage: JsonStorage,
  id: string,
): Promise<string> {
  const proposal = await getProposal(storage, id)
  if (!proposal) return `no proposal ${id}`
  await markProposal(storage, state, id, "approved")

  if (proposal.requiresUi) {
    await saveState(storage, state)
    return `approved ${id}; this change is UI-only by design — apply it in the Unsloth UI on ${proposal.target}:\n${proposal.implementation?.explanation ?? ""}`
  }

  const operations = Array.isArray(proposal.implementation?.operations)
    ? (proposal.implementation.operations as never[])
    : []
  if (operations.length === 0) {
    await saveState(storage, state)
    return `approved ${id}; no operations to apply — implementation:\n${proposal.implementation?.explanation ?? ""}`
  }

  const guard = guardOperations(operations as Parameters<typeof guardOperations>[0])
  if (!guard.ok) {
    log(state, `approve ${id}: guard rejected ${guard.rejected.length} operation(s)`)
    await saveState(storage, state)
    return `approved ${id}; but the executor guard rejected operations:\n${JSON.stringify(guard.rejected, null, 2)}`
  }

  const result = await executeOperations(
    config,
    proposal.target,
    operations as Parameters<typeof executeOperations>[2],
  )
  await markProposal(storage, state, id, result.failed ? "approved" : "executed")
  log(
    state,
    `approve ${id}: ${result.executed.length} applied${result.failed ? `, stopped at ${result.failed.op.method} ${result.failed.op.path} (${result.failed.status})` : ""}`,
  )
  await saveState(storage, state)

  const parts = [`applied ${result.executed.length} operation(s) to ${proposal.target}:`]
  for (const r of result.executed) {
    parts.push(`${r.op.method} ${r.op.path} -> ${r.status}\n${r.response.slice(0, 800)}`)
  }
  if (result.failed) {
    parts.push(
      `STOPPED at ${result.failed.op.method} ${result.failed.op.path} -> ${result.failed.status}\n${result.failed.response}`,
    )
  }
  return parts.join("\n\n")
}

export async function rejectProposal(
  state: TandemState,
  storage: JsonStorage,
  id: string,
  reason?: string,
): Promise<string> {
  const done = await markProposal(storage, state, id, "rejected")
  log(state, `rejected ${id}${reason ? `: ${String(reason)}` : ""}`)
  await saveState(storage, state)
  return done ? `rejected ${id}` : `no proposal ${id}`
}
