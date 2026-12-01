import type { TandemConfig } from "./config"
import { chat, chatJson, warmup } from "./unsloth"
import { INQUIRY_SYSTEM } from "./prompts"
import { forceCompact } from "./compact"
import { reconRound, type ReconBundle } from "./recon"
import type { ReconDb } from "./recondb"
import type { TandemState } from "./state"

export type InquiryAnswer = "observed" | "unsure" | "negative"

export interface InquiryResult {
  question: string
  answer: InquiryAnswer
  detail: string
  reinvestigated: boolean
  ejected: boolean
}

interface InquiryReply {
  answer: string
  detail?: string
  probe_paths?: string[]
}

/**
 * One model asks the other whether it has observed an abstract state-shape
 * configuration. On an unsure or negative answer the investigation step runs
 * again (fresh recon on both hosts' knowledge) and previous knowledge is
 * ejected from the asking model's thread via compaction.
 */
export async function inquire(
  config: TandemConfig,
  state: TandemState,
  question: string,
  direction: "implementer-asks-planner" | "planner-asks-implementer",
  observations: ReconBundle[],
  db: ReconDb | null,
): Promise<InquiryResult> {
  const askingModel =
    direction === "implementer-asks-planner" ? state.active : config.planner
  const answeringEndpoint =
    direction === "implementer-asks-planner" ? config.rarebox : config.minifridge
  const answeringModel =
    direction === "implementer-asks-planner" ? config.planner : state.active

  let reply: InquiryReply
  try {
    reply = await chatJson<InquiryReply>(
      answeringEndpoint,
      answeringModel,
      [
        { role: "system", content: INQUIRY_SYSTEM },
        {
          role: "user",
          content: JSON.stringify({ question, observed: observations.map((o) => o.observations) }),
        },
      ],
      2048,
      0.1,
    )
  } catch (e) {
    return {
      question,
      answer: "unsure",
      detail: `answering model failed: ${(e as Error).message}`,
      reinvestigated: false,
      ejected: false,
    }
  }

  const answer = normalizeAnswer(reply.answer)
  if (answer === "observed") {
    return { question, answer, detail: reply.detail ?? "", reinvestigated: false, ejected: false }
  }

  // Unsure or negative: investigate again, then eject previous knowledge.
  const goal = `Resolve this open question about the target's state shape: ${question}. Probe paths suggested: ${JSON.stringify(reply.probe_paths ?? [])}`
  const fresh = await reconRound(config, {
    rarebox: config.planner,
    minifridge: askingModel,
  }, observations[0]?.target ?? "ws-rarebox", goal, db).catch(() => null)
  if (fresh) observations.push(fresh)

  let ejected = false
  if (state.thread.length > 0) {
    // Previous knowledge (possibly stale) is ejected via compaction on any
    // unsure/negative answer, per the inquiry doctrine.
    try {
      await forceCompact(config, state)
      ejected = true
    } catch {
      ejected = false
    }
  }
  warmup(config, state.active)
  return {
    question,
    answer,
    detail: reply.detail ?? "",
    reinvestigated: fresh != null,
    ejected,
  }
}

function normalizeAnswer(raw: string): InquiryAnswer {
  const value = String(raw ?? "").toLowerCase()
  if (value.includes("observed") || value === "yes") return "observed"
  if (value.includes("negative") || value === "no") return "negative"
  return "unsure"
}
