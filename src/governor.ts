/**
 * Predictive context governor for the implementer model.
 *
 * Compaction fires BEFORE a long turn begins, not after a threshold breach:
 * the budget tightens when the upcoming turn is expected to be long, so the
 * thread is compacted opportunistically while the context is still small.
 */

export interface Plan {
  target: string
  title: string
  risk?: string
  expected_size?: "small" | "large"
  description: string
  steps: string[]
  verify?: string
  inquiries?: string[]
}

const BIG_STEPS = 3
const BIG_DESCRIPTION_CHARS = 400
const SOFT_BUDGET = 0.75
const LONG_BUDGET = 0.45

export function isBigTurn(plan: Plan): boolean {
  const steps = Array.isArray(plan.steps) ? plan.steps.length : 0
  return (
    steps >= BIG_STEPS ||
    String(plan.description ?? "").length > BIG_DESCRIPTION_CHARS ||
    String(plan.expected_size ?? "").toLowerCase() === "large"
  )
}

export function budgetFor(contextLength: number, big: boolean): number {
  return contextLength * (big ? LONG_BUDGET : SOFT_BUDGET)
}

export function outputBuffer(big: boolean): number {
  return big ? 3500 : 1400
}

export function estimateTokens(text: string): number {
  return Math.ceil(String(text ?? "").length / 3.5)
}

export function projectedTokens(
  usedTokens: number | null,
  planText: string,
  big: boolean,
): number | null {
  if (usedTokens == null) return null
  return usedTokens + estimateTokens(planText) + outputBuffer(big)
}

export function needsCompaction(projected: number | null, budget: number): boolean {
  return projected != null && projected > budget
}
