import type { TandemState } from "./state"

/** Mission used when no project brief has been initialised. */
export const DEFAULT_MISSION = `Mission: harden the Unsloth service configuration on ws-rarebox (remote Unsloth host) and ws-minifridge (local WSL2 node) exclusively through the Unsloth API — never OS-level changes, never shell commands.`

/**
 * Builds the planner's operator-context block. Everything the operator can set
 * (brief, steering, feedback, spec invariants) must appear here so the next
 * planner call honors it — this is the contract the tests guard.
 */
export function buildPlannerContext(state: TandemState): string {
  const parts: string[] = []
  parts.push(state.brief ? `Project brief: ${state.brief.goal}` : DEFAULT_MISSION)
  if (state.brief?.systems?.length) parts.push(`Systems in scope: ${state.brief.systems.join(", ")}`)
  if (state.brief?.constraints?.length) parts.push(`Constraints: ${state.brief.constraints.join("; ")}`)
  if (state.steering.length > 0) {
    parts.push(
      `Operator steering (binding, honor before past momentum):\n${state.steering
        .slice(-10)
        .map((s) => `- ${s.directive}`)
        .join("\n")}`,
    )
  }
  if (state.feedback.length > 0) {
    parts.push(
      `Operator feedback on implemented features:\n${state.feedback
        .slice(-10)
        .map((f) => `- ${f.feature}: ${f.note}`)
        .join("\n")}`,
    )
  }
  if (state.spec.invariants.length > 0) {
    parts.push(
      `Binding invariants (every proposal must respect them):\n${state.spec.invariants
        .map((i, n) => `${n + 1}. ${i}`)
        .join("\n")}`,
    )
  }
  return parts.join("\n\n")
}

/** The reviewer receives the same invariants as a binding checklist. */
export function buildReviewerInvariants(state: TandemState): string[] {
  return state.spec.invariants
}
