import { budgetFor, estimateTokens, isBigTurn, needsCompaction, type Plan } from "./governor"
import type { TandemConfig, Endpoint } from "./config"
import { chatJson, countTokens, modelWindow, warmup } from "./unsloth"
import { OPERATOR_NOTE_SYSTEM, PLANNER_SYSTEM, REVIEWER_SYSTEM, SUMMARIZER_SYSTEM, type ImplementerOutput, type ReviewOutput } from "./prompts"
import { buildPlannerContext, buildReviewerInvariants } from "./spec"
import { emptyStat, nextModel, record, shouldRotate } from "./rotation"
import { log, saveProposal, type Proposal, type ProposalMeta, type TandemState } from "./state"
import type { JsonStorage } from "./state"
import { reconRound, compactObservations, normalizeTarget, type ReconBundle } from "./recon"
import { inquire, type InquiryResult } from "./inquiry"
import { chat, setUsageSink, type UsageRecord } from "./unsloth"
import type { ReconDb } from "./recondb"
import { buildImplementerMessages, type ContextStrategy } from "./context"

export type StepOutcome =
  | { kind: "proposal"; proposal: Proposal; notes: string[] }
  | { kind: "none"; reason: string; notes: string[] }

const MAX_INQUIRIES = 3

/** Asks the reasoning model for an operator-facing rationale and forwards it. */
async function operatorRationale(
  config: TandemConfig,
  state: TandemState,
  endpoint: Endpoint,
  model: string,
  contextText: string,
  operator?: (text: string) => Promise<void>,
): Promise<string | null> {
  try {
    const note = await chat(endpoint, model, [
      { role: "system", content: OPERATOR_NOTE_SYSTEM },
      { role: "user", content: contextText },
    ], 512, 0.3).then((t) => t.trim().slice(0, 1200))
    state.operatorNotes.push(`${new Date().toISOString()} ${model}: ${note}`)
    if (state.operatorNotes.length > 10) state.operatorNotes = state.operatorNotes.slice(-10)
    if (operator) {
      await operator(
        `unsloth-tandem re-reason note from ${model}: ${note}\n\nSurface this to the operator via the question tool (offer continue / adjust / stop).`,
      ).catch(() => {})
    }
    return note
  } catch {
    return null
  }
}

const THREAD_SLICE = 1500

function summarizeInquiries(inquiries: InquiryResult[]): string {
  return inquiries
    .map((i) => `[${i.answer}] ${i.question}${i.reinvestigated ? " (re-investigated)" : ""}${i.ejected ? " (knowledge ejected)" : ""}`)
    .join("; ")
}

/** Compaction with predictive timing: tighten the budget BEFORE a long turn. */
async function govern(
  config: TandemConfig,
  state: TandemState,
  plan: Plan,
): Promise<{ ctx: number; budget: number; used: number | null; acted: string }> {
  const big = isBigTurn(plan)
  const window = await modelWindow(config, state.active)
  const ctxLength = window?.contextLength ?? config.maxSeqLength
  const budget = budgetFor(ctxLength, big)
  const planText = JSON.stringify(plan)
  const used = await countTokens(config, state.active, state.thread)
  const projected =
    used == null ? null : used + estimateTokens(planText) + (big ? 3500 : 1400)
  let acted = "none"
  if (needsCompaction(projected, budget)) {
    try {
      warmup(config, config.summarizer, { alongside: true, maxSeqLength: 4096 })
      const summarySource = JSON.stringify({
        summary: state.summary,
        thread: state.thread.slice(-10),
      })
      state.summary = await chat(
        config.minifridge,
        config.summarizer,
        [
          { role: "system", content: SUMMARIZER_SYSTEM },
          { role: "user", content: summarySource },
        ],
        512,
        0.1,
      )
      state.thread = []
      acted = "summarized"
    } catch {
      state.summary = `${state.summary} [compaction fallback ${new Date().toISOString()}]`.trim()
      state.thread = []
      acted = "truncate"
    }
  }
  return { ctx: ctxLength, budget: Math.round(budget), used: projected, acted }
}

async function implementOnce(
  config: TandemConfig,
  state: TandemState,
  plan: Plan,
  bundles: ReconBundle[],
  strategy: ContextStrategy = "frontload",
): Promise<{ implementation: ImplementerOutput | null; error: string | null; payloadBytes?: number; meta?: import("./context").PayloadMeta }> {
  const model = state.active
  warmup(config, model)
  try {
    const { messages, meta } = await buildImplementerMessages(config, state, plan, bundles, { strategy })
    const implementation = await chatJson<ImplementerOutput>(
      config.minifridge,
      model,
      [...messages.slice(0, -1), { role: "user", content: messages[messages.length - 1].content }],
      10240,
    )
    return { implementation, error: null, payloadBytes: messages.reduce((n, m) => n + m.content.length, 0), meta }
  } catch (e) {
    return { implementation: null, error: (e as Error).message }
  }
}

export async function runStep(
  config: TandemConfig,
  state: TandemState,
  storage: JsonStorage,
  db: ReconDb | null,
  operator?: (text: string) => Promise<void>,
  strategyOverride?: ContextStrategy,
  now = Date.now(),
): Promise<StepOutcome> {
  const strategy = strategyOverride ?? config.contextStrategy ?? "frontload"
  setUsageSink((usage: UsageRecord) => {
    state.usage.push(usage)
    if (state.usage.length > 50) state.usage = state.usage.slice(-50)
  })
  try {
    return await runStepInner(config, state, storage, db, operator, strategy, now)
  } finally {
    setUsageSink(null)
  }
}

async function runStepInner(
  config: TandemConfig,
  state: TandemState,
  storage: JsonStorage,
  db: ReconDb | null,
  operator: ((text: string) => Promise<void>) | undefined,
  strategy: ContextStrategy,
  now: number,
): Promise<StepOutcome> {
  const notes: string[] = []
  const note = async (endpoint: Endpoint, model: string, contextText: string): Promise<void> => {
    const added = await operatorRationale(config, state, endpoint, model, contextText, operator)
    if (added) notes.push(`${model}: ${added}`)
  }
  const pending = state.proposals.filter((p) => p.status === "proposed").length
  if (pending >= config.maxPendingProposals) {
    const reason = `skipped: ${pending} pending proposals`
    log(state, reason)
    return { kind: "none", reason, notes }
  }

  // ---- Plan ----
  let plan: Plan | null = null
  let planError: string | null = null
  for (let attempt = 0; attempt < 2 && !plan; attempt++) {
    try {
      const recent = state.proposals.slice(-5).map((p) => ({ title: p.title, status: p.status }))
      plan = await chatJson<Plan>(
        config.rarebox,
        config.planner,
        [
          { role: "system", content: PLANNER_SYSTEM },
          {
            role: "user",
            content: `${buildPlannerContext(state)}\n\nPropose the next task. Recent proposals: ${JSON.stringify(recent)}`,
          },
        ],
        8192,
      )
    } catch (e) {
      planError = (e as Error).message
    }
  }
  if (!plan) {
    const reason = `plan error: ${planError}`
    log(state, reason)
    return { kind: "none", reason, notes }
  }
  plan.target = normalizeTarget(plan.target)

  // ---- Planner inquiries (planner asks implementer) ----
  const plannerInquiries: InquiryResult[] = []
  const planQuestions = (plan.inquiries ?? []).slice(0, MAX_INQUIRIES)
  const bundles: ReconBundle[] = []
  if (planQuestions.length > 0) {
    for (const question of planQuestions) {
      plannerInquiries.push(await inquire(config, state, question, "planner-asks-implementer", bundles, db))
    }
    const open = plannerInquiries.some((i) => i.answer !== "observed")
    if (open && bundles.length === 0) {
      bundles.push(await reconRound(config, { rarebox: config.planner, minifridge: state.active }, plan.target, plan.description, db).catch(() => null as unknown as ReconBundle))
    }
    if (open) {
      try {
        const recent = state.proposals.slice(-5).map((p) => ({ title: p.title, status: p.status }))
        const replan = await chatJson<Plan>(
          config.rarebox,
          config.planner,
          [
            { role: "system", content: PLANNER_SYSTEM },
            {
              role: "user",
              content: `${buildPlannerContext(state)}\n\nRe-plan after investigation. Inquiry results: ${summarizeInquiries(plannerInquiries)}. Observations: ${JSON.stringify(bundles.map((b) => b.observations.slice(0, 6)))}. Recent proposals: ${JSON.stringify(recent)}`,
            },
          ],
          8192,
        )
        replan.target = normalizeTarget(replan.target)
        await note(config.rarebox, config.planner, `The plan "${plan.title}" was re-planned after open inquiry results (${summarizeInquiries(plannerInquiries)}). The new plan is titled "${replan.title}".`)
        plan = replan
      } catch {
        /* keep the original plan */
      }
    }
  }

  // ---- Reconnaissance (both models propose probes in parallel, then run) ----
  const recon = await reconRound(
    config,
    { rarebox: config.planner, minifridge: state.active },
    plan.target,
    `${plan.title}: ${plan.description}`,
    db,
  ).catch(() => null)
  if (recon) bundles.push(recon)
  const observationCount = bundles.reduce((n, b) => n + b.observations.length, 0)
  log(state, `recon on ${plan.target}: ${observationCount} observations, probes failed: ${recon?.failed.length ?? "n/a"}`)

  // ---- Govern (predictive compaction) then Implement ----
  const governInfo = await govern(config, state, plan)
  let { implementation, error: implError } = await implementOnce(config, state, plan, bundles, strategy)
  if (implementation && !implementation.operations?.length && !implementation.inquiries?.length && !implementation.explanation) {
    // Contract violation: neither operations, inquiries, nor an explanation.
    implementation = null
    implError = "malformed implementation shape (no operations/inquiries/explanation)"
  }

  // ---- Implementer inquiries (implementer asks planner) ----
  const implementerInquiries: InquiryResult[] = []
  if (implementation) {
    const questions = (implementation.inquiries ?? []).slice(0, MAX_INQUIRIES)
    for (const question of questions) {
      implementerInquiries.push(await inquire(config, state, question, "implementer-asks-planner", bundles, db))
    }
    if (implementerInquiries.some((i) => i.answer !== "observed")) {
      // Fresh observations are in the bundles; previous knowledge was ejected
      // by the inquiry handler. Re-implement once against the new ground truth.
      const retry = await implementOnce(config, state, plan, bundles, strategy)
      if (retry.implementation) {
        implementation = retry.implementation
        implError = null
        await note(config.minifridge, state.active, `Re-implemented "${plan.title}" after the inquiry loop answered: ${summarizeInquiries(implementerInquiries)}. Previous knowledge was ejected via compaction before the re-implementation.`)
      }
    }
  }

  // ---- Review (reviewer sees the observations too; one grounded retry) ----
  let review: ReviewOutput | null = null
  let ok = false
  for (let reviewAttempt = 0; reviewAttempt < 2; reviewAttempt++) {
    if (implementation) {
      try {
        review = await chatJson<ReviewOutput>(
          config.rarebox,
          config.planner,
          [
            { role: "system", content: REVIEWER_SYSTEM },
            {
              role: "user",
              content: JSON.stringify({
                plan,
                implementation,
                observations: compactObservations(bundles, 8, 500),
                invariants: buildReviewerInvariants(state),
              }),
            },
          ],
          4096,
        )
        ok = String(review.verdict).toLowerCase() === "approved"
      } catch (e) {
        review = { verdict: "rejected", reason: `reviewer error: ${(e as Error).message}` }
      }
    }
    if (ok || !implementation) break
    if (reviewAttempt === 0 && review) {
      // The rejection reason is the signal for targeted re-investigation:
      // fresh recon (both models propose probes over the catalog), then re-implement.
      const fresh = await reconRound(
        config,
        { rarebox: config.planner, minifridge: state.active },
        plan.target,
        `Reviewer rejected the previous implementation: ${String(review.reason ?? "").slice(0, 400)}. Find the observations needed to ground a correct implementation.`,
        db,
      ).catch(() => null)
      if (fresh && fresh.observations.length > 0) {
        bundles.push(fresh)
        const retry = await implementOnce(config, state, plan, bundles, strategy)
        if (retry.implementation) {
          implementation = retry.implementation
          implError = null
          await note(config.minifridge, state.active, `Re-implemented "${plan.title}" after the reviewer rejected the first attempt (${String(review.reason ?? "").slice(0, 200)}). A fresh recon round added ${fresh.observations.length} observations, and the implementation was regenerated against them.`)
          continue
        }
      }
      break
    }
  }

  // ---- Stats + rotation ----
  const model = state.active
  const stat = state.stats[model] ?? emptyStat()
  record(stat, ok && implementation != null)
  state.stats[model] = stat
  let rotated: string | null = null
  if (shouldRotate(stat)) {
    const next = nextModel(state.rotation, model)
    if (next !== model) {
      rotated = next
      state.active = next
    }
  }

  if (ok && implementation && review) {
    const id = `p${now}`
    const proposal: Proposal = {
      id,
      ts: new Date(now).toISOString(),
      target: plan.target ?? "unknown",
      title: plan.title ?? "",
      implementer: model,
      requiresUi: implementation.requires_ui === true,
      compaction: governInfo.acted,
      status: "proposed",
      plan,
      implementation,
      review,
      govern: governInfo,
    }
    const metaEntry: ProposalMeta = {
      id,
      ts: proposal.ts,
      target: proposal.target,
      title: proposal.title,
      implementer: model,
      requiresUi: proposal.requiresUi,
      compaction: governInfo.acted,
      status: "proposed",
    }
    state.proposals.push(metaEntry)
    if (state.proposals.length > 20) state.proposals = state.proposals.slice(-20)
    state.thread.push({
      role: "user",
      content: JSON.stringify({ title: plan.title, steps: plan.steps }).slice(0, THREAD_SLICE),
    })
    state.thread.push({
      role: "assistant",
      content: String(implementation.explanation ?? "").slice(0, THREAD_SLICE),
    })
    await saveProposal(storage, proposal)
    log(state, `proposal ${id} by ${model} [ctx:${governInfo.ctx} used:${governInfo.used}/${governInfo.budget} acted:${governInfo.acted} recon:${observationCount}]`)
    return { kind: "proposal", proposal, notes }
  }

  const inquiryNote = [
    ...plannerInquiries,
    ...implementerInquiries,
  ].filter((i) => i.answer !== "observed")
  const reason = `no proposal${implError ? ` impl-error: ${implError}` : ""}${review ? ` verdict: ${review.verdict}${review.reason ? ` (${String(review.reason).slice(0, 200)})` : ""}` : ""}${rotated ? ` rotated->${rotated}` : ""}${inquiryNote.length ? ` inquiries: ${summarizeInquiries(inquiryNote)}` : ""}`
  log(state, reason)
  return { kind: "none", reason, notes }
}
