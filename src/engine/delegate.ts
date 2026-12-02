import type { EngageConfig } from "../config"
import { chat, chatJson, chatStream, extractJson, setUsageSink, type UsageRecord } from "../node/api"
import { IMPLEMENTER_SYSTEM, SUMMARIZER_SYSTEM, type ImplementerOutput } from "./prompts"
import { buildTaskMessages, type ContextStrategy } from "./context"
import { emptyStat, nextModel } from "./rotation"
import { gatherSources } from "./sources"
import { previewOperations } from "./patcher"
import type { TaskRecord } from "./operations"
import { saveTask, type TaskMeta } from "./tasks"
import { log, type EngageState } from "../infra/state"
import type { JsonStorage } from "../infra/state"
import { markNodeAvailability } from "../fleet"
import { emitEvent } from "../infra/events"
import { notifyProposal } from "../infra/notify"
import { logger } from "../infra/log"

/** The node key behind an endpoint URL (`http://host:port` → `host:port`). */
function nodeOfEndpoint(base: string): string {
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

export interface DelegateInput {
  task: string
  workdir: string
  files?: string[]
}

export type DelegateOutcome =
  | { kind: "task"; task: TaskRecord }
  | { kind: "none"; reason: string }

const THREAD_SLICE = 1500

/** Coalesces stream deltas into paragraph-sized events (flush on line
 * breaks, plus a size/time floor) — the monitor renders paragraphs, not
 * one token per line. */
function createStreamEmitter(host: "ws-rarebox" | "ws-minifridge"): {
  onDelta: (delta: { content?: string; reasoning?: string }) => void
  flush: () => void
} {
  let content = ""
  let reasoning = ""
  let lastFlush = Date.now()
  const flush = (force = false): void => {
    const now = Date.now()
    const big = content.length + reasoning.length > 400
    const stale = now - lastFlush > 900
    if (reasoning && (force || big || stale)) {
      emitEvent(host, "reasoning", "assistant", reasoning)
      reasoning = ""
    }
    if (content && (force || big || stale)) {
      emitEvent(host, "delta", "assistant", content)
      content = ""
    }
    if (force || big || stale) lastFlush = now
  }
  return {
    flush: () => flush(true),
    onDelta: (delta) => {
      if (delta.reasoning) {
        reasoning += delta.reasoning
        if (reasoning.endsWith("\n")) {
          flush(true)
          return
        }
      }
      if (delta.content) {
        content += delta.content
        if (content.includes("\n")) {
          flush(true)
          return
        }
      }
      flush()
    },
  }
}

/**
 * Delegates one implementation task to the local implementer model with
 * budget-balanced context (workspace recon -> relevance ranking -> gated
 * injection). Produces a previewed, unapplied task for operator review.
 */
export async function runDelegate(
  config: EngageConfig,
  state: EngageState,
  storage: JsonStorage,
  input: DelegateInput,
  strategyOverride?: ContextStrategy,
): Promise<DelegateOutcome> {
  const strategy = strategyOverride ?? config.contextStrategy ?? "budget"
  const usage: UsageRecord[] = []
  setUsageSink((u) => {
    usage.push(u)
    state.usage.push(u)
    if (state.usage.length > 50) state.usage = state.usage.slice(-50)
  })
  try {
    const sources = await gatherSources(input.workdir, input.task, { force: input.files })
    const constraints = operatorContext(state)
    const systemContent =
      IMPLEMENTER_SYSTEM + (constraints ? `\n\nOperator constraints (binding):\n${constraints}` : "")
    const { messages, meta } = await buildTaskMessages(config, state, {
      task: input.task,
      workdir: input.workdir,
      sources,
    }, { strategy, systemContent })

    emitEvent("ws-minifridge", "task", "user", `${input.task} (${input.workdir})`)
    // stream deltas COALESCE into paragraph-sized events: text accumulates
    // and flushes on line breaks (plus a size/time floor), so the monitor
    // sees paragraphs, not one token per line.
    // Resilience contract: the VALID model set is a ring — the primary runs
    // first; a HIGH ERROR RATE (recent window) engages the fallbacks; a FULL
    // CYCLE (every model tried, none produced) halts the pass and notifies
    // the operator loudly: none of the selected models can proceed.
    let parsed: ImplementerOutput | null = null
    let lastError = "no attempt"
    const tried: string[] = []
    let fullCycle = false
    const errorRate = (model: string): number => {
      const stat = state.stats[model]
      if (!stat || stat.recent.length === 0) return 0
      const fails = stat.recent.filter((r) => r === 0).length
      return fails / stat.recent.length
    }
    for (let attempt = 0; attempt < state.rotation.length; attempt++) {
      let model = state.active
      // error-rate fallback: a degraded model hands the pass to the next
      // fallback BEFORE wasting an attempt on it
      if (errorRate(model) >= 0.5 && !tried.includes(model)) {
        const next = nextModel(state.rotation, model)
        if (next !== model && !tried.includes(next)) {
          emitEvent("ws-minifridge", "note", "system", `${model} error rate high — falling back to ${next}`)
          state.active = next
          model = next
        }
      }
      if (tried.includes(model)) {
        fullCycle = true
        break
      }
      tried.push(model)
      const implementerStream = createStreamEmitter("ws-minifridge")
      if (attempt > 0) {
        emitEvent("ws-minifridge", "note", "system", `retrying with ${model} (attempt ${attempt + 1})`)
      }
      let raw: string | null = null
      try {
        raw = await chatStream(config.minifridge, model, messages, 10240, implementerStream.onDelta)
        implementerStream.flush()
        markNodeAvailability(state, nodeOfEndpoint(config.minifridge.base), true)
      } catch (e) {
        implementerStream.flush()
        lastError = `implementer ${model} error: ${(e as Error).message}`
        emitEvent("ws-minifridge", "error", "system", lastError)
        markNodeAvailability(state, nodeOfEndpoint(config.minifridge.base), false, lastError)
      }
      if (raw != null) {
        try {
          const attemptOutput = extractJson<ImplementerOutput>(raw)
          const ops = Array.isArray(attemptOutput.operations) ? attemptOutput.operations : []
          if (ops.length > 0 || attemptOutput.questions?.length) {
            parsed = attemptOutput
            break
          }
          lastError = `implementer ${model}: malformed implementation shape (no operations/questions)`
        } catch {
          // fenced/truncated JSON: try the network repair within the attempt
          try {
            const repaired = extractJson<ImplementerOutput>(
              await chat(config.minifridge, model, [
                { role: "system", content: "Repair the following into the exact JSON contract. Reply with ONLY the JSON object." },
                { role: "user", content: raw.slice(-8000) },
              ], 4096),
            )
            const ops = Array.isArray(repaired.operations) ? repaired.operations : []
            if (ops.length > 0 || repaired.questions?.length) {
              parsed = repaired
              break
            }
            lastError = `implementer ${model}: malformed implementation shape (no operations/questions)`
          } catch (repairError) {
            lastError = `implementer ${model} error: ${(repairError as Error).message} (raw output retained)`
          }
        }
      }
      // rotate within the pass
      const stat = state.stats[model] ?? emptyStat()
      stat.fails++
      stat.recent.push(0)
      if (stat.recent.length > 6) stat.recent = stat.recent.slice(-6)
      state.stats[model] = stat
      const next = nextModel(state.rotation, model)
      if (next === model || tried.includes(next)) {
        fullCycle = tried.length >= state.rotation.length
        break
      }
      log(state, `delegate ${input.workdir}: ${lastError} -> rotating to ${next} within the pass`)
      state.active = next
    }
    if (!parsed) {
      const reason = fullCycle
        ? `none of the selected models are able to proceed (full cycle: ${tried.join(" → ")})`
        : `no implementation: ${lastError}`
      if (fullCycle) {
        // the loud halt: the operator is notified directly; the delegation
        // stops — the session does not spin on a broken model set
        notifyProposal("engage: delegation halted", reason)
        logger.error("delegate", `full model cycle exhausted for ${input.workdir}`, { tried })
        emitEvent("operator", "error", "system", reason)
      }
      log(state, `delegate ${input.workdir}: ${reason}`)
      return { kind: "none", reason }
    }

    const operations = Array.isArray(parsed.operations) ? parsed.operations : []

    const preview = await previewOperations(input.workdir, operations)
    for (const op of operations) {
      emitEvent("ws-minifridge", "decision", "assistant", `${op.action} ${op.path}${op.why ? ` — ${op.why}` : ""}`)
    }

    // Streamed review on the other host closes the exchange (fail-soft).
    let review: { verdict: string; comments: string } | null = null
    try {
      emitEvent("ws-rarebox", "task", "user", `review ${operations.length} operation(s) for: ${input.task}`)
      const reviewStream = createStreamEmitter("ws-rarebox")
      const reviewRaw = await chatStream(
        config.rarebox,
        config.planner,
        [
          {
            role: "system",
            content:
              'You are the REVIEWER of delegated file operations. Judge each operation against the task: reject wrong paths, wrong actions, destructive or unrelated edits. Reply with ONLY: {"verdict":"approved"|"rejected","comments":str}',
          },
          { role: "user", content: JSON.stringify({ task: input.task, operations }) },
        ],
        3072,
        reviewStream.onDelta,
        0.2,
      )
      const parsedReview = JSON.parse(reviewRaw.slice(reviewRaw.indexOf("{"), reviewRaw.lastIndexOf("}") + 1)) as {
        verdict?: string
        comments?: string
      }
      review = { verdict: String(parsedReview.verdict ?? "unknown"), comments: String(parsedReview.comments ?? "") }
      emitEvent("ws-rarebox", "decision", "assistant", `verdict: ${review.verdict} — ${review.comments.slice(0, 300)}`)
      markNodeAvailability(state, nodeOfEndpoint(config.rarebox.base), true)
    } catch (e) {
      emitEvent("ws-rarebox", "error", "system", `review unavailable: ${(e as Error).message}`)
      markNodeAvailability(state, nodeOfEndpoint(config.rarebox.base), false, `reviewer: ${(e as Error).message}`)
    }

    const id = `t${Date.now()}`
    const task: TaskRecord = {
      id,
      ts: new Date().toISOString(),
      task: input.task,
      workdir: input.workdir,
      status: "implemented",
      implementer: state.active,
      operations,
      summary: String(parsed.summary ?? ""),
      questions: Array.isArray(parsed.questions) ? parsed.questions.map(String) : [],
      answers: [],
      preview,
      review,
      meta: {
        injected: meta.injected,
        deferred: meta.deferred,
        coreTokens: meta.coreTokens,
        finalTokens: meta.finalTokens,
      },
    }
    await saveTask(storage, task)
    const metaEntry: TaskMeta = {
      id,
      ts: task.ts,
      task: task.task,
      workdir: task.workdir,
      status: task.status,
      implementer: task.implementer,
    }
    state.tasks.push(metaEntry)
    if (state.tasks.length > 30) state.tasks = state.tasks.slice(-30)
    state.thread.push({ role: "user", content: `Task: ${input.task} (${input.workdir})`.slice(0, THREAD_SLICE) })
    state.thread.push({ role: "assistant", content: String(parsed.summary ?? "").slice(0, THREAD_SLICE) })
    emitEvent("ws-minifridge", "note", "system", `task ${id} ready for review — ${operations.length} op(s), preview ${preview.filter((p) => p.ok).length} ok`)
    log(state, `task ${id} by ${state.active}: ${operations.length} op(s) [ctx:${meta.finalTokens ?? "?"} injected:${meta.injected.length} deferred:${meta.deferred.length}]`)
    return { kind: "task", task }
  } finally {
    setUsageSink(null)
  }
}

export function operatorContext(state: EngageState): string {
  const parts: string[] = []
  if (state.spec.invariants.length > 0) {
    parts.push(`Binding invariants:\n${state.spec.invariants.map((i, n) => `${n + 1}. ${i}`).join("\n")}`)
  }
  if (state.steering.length > 0) {
    parts.push(`Operator steering (binding):\n${state.steering.slice(-5).map((s) => `- ${s.directive}`).join("\n")}`)
  }
  if (state.feedback.length > 0) {
    parts.push(`Operator feedback:\n${state.feedback.slice(-5).map((f) => `- ${f.feature}: ${f.note}`).join("\n")}`)
  }
  return parts.join("\n\n")
}

/** Compaction of the implementer working memory (kept from the governor). */
export async function compactMemory(
  config: EngageConfig,
  state: EngageState,
): Promise<string> {
  if (!state.thread.length && !state.summary) return "nothing to compact"
  try {
    state.summary = await chat(
      config.minifridge,
      config.summarizer,
      [
        { role: "system", content: SUMMARIZER_SYSTEM },
        { role: "user", content: JSON.stringify({ summary: state.summary, thread: state.thread.slice(-10) }) },
      ],
      512,
      0.1,
    )
    state.thread = []
    return "summarized"
  } catch {
    state.thread = state.thread.slice(-2)
    return "truncate (summarizer unavailable)"
  }
}
