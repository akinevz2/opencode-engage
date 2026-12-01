import type { TandemConfig } from "./config"
import { chat, warmup } from "./unsloth"
import { SUMMARIZER_SYSTEM } from "./prompts"
import type { TandemState } from "./state"

/** Manual compaction trigger (the governor normally fires opportunistically). */
export async function forceCompact(
  config: TandemConfig,
  state: TandemState,
): Promise<string> {
  if (!state.thread.length && !state.summary) return "nothing to compact"
  try {
    warmup(config, config.summarizer, { alongside: true, maxSeqLength: 4096 })
    state.summary = await chat(
      config.minifridge,
      config.summarizer,
      [
        { role: "system", content: SUMMARIZER_SYSTEM },
        {
          role: "user",
          content: JSON.stringify({ summary: state.summary, thread: state.thread.slice(-10) }),
        },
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
