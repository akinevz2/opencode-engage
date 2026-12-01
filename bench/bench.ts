#!/usr/bin/env bun
/**
 * Context payload benchmark.
 *
 * Runs BOTH strategies (frontload vs budget-gated lazy injection) against the
 * same live state, the same plan, and the same freshly-captured observations,
 * measuring real tokenizer counts from the target's /v1/chat/count_tokens.
 *
 *   bun run bench/bench.ts [passes]
 *
 * Read-only: probes are GETs; no model generation is triggered.
 */
import { resolveConfig, type TandemOptions } from "../src/config"
import { openReconDb, seedIfEmpty, jsonStorage, listPaths } from "../src/recondb"
import { loadState, normalize } from "../src/state"
import { runRecon } from "../src/recon"
import { countTokens } from "../src/unsloth"
import { buildImplementerMessages } from "../src/context"

async function main(): Promise<number> {
  const options: TandemOptions = process.env.UNSLOTH_TANDEM_OPTIONS
    ? JSON.parse(process.env.UNSLOTH_TANDEM_OPTIONS)
    : {}
  const config = resolveConfig(options)
  const db = openReconDb(config.reconDbPath)
  seedIfEmpty(db)
  const storage = jsonStorage(db)
  const state = normalize(await loadState(storage), config.rotation, config.stateThreadLimit)

  // the task under test: the most recent proposal's plan (real, grounded)
  const proposals = Object.entries(await storage.get("state") as never as Record<string, unknown>)
  void proposals
  const stateRaw = (await storage.get("state")) as { proposals: { id: string }[] } | undefined
  void stateRaw
  let plan = null as unknown as Parameters<typeof buildImplementerMessages>[2]
  for (const key of ["proposals/" + (state.proposals.at(-1)?.id ?? "")]) {
    const proposal = (await storage.get(key)) as { plan?: unknown } | undefined
    if (proposal?.plan) plan = proposal.plan as typeof plan
  }
  if (!plan) {
    console.error("no proposal plan found in the store; run a tandem step first")
    return 2
  }

  console.log(`target: ${state.active} | plan: ${String((plan as { title?: string }).title)}`)
  console.log("capturing fresh observations (read-only probes)...")
  const bundle = await runRecon(config, (plan as { target?: string }).target ?? "ws-rarebox", listPaths(db), db)
  const bundles = [bundle]
  console.log(`observations: ${bundle.observations.length} ok, ${bundle.failed.length} failed\n`)

  const rows: string[] = []
  for (const strategy of ["frontload", "budget"] as const) {
    const started = Date.now()
    const { messages, meta } = await buildImplementerMessages(config, state, plan, bundles, {
      strategy,
      measure: (messages) => countTokens(config, state.active, messages),
    })
    const bytes = messages.reduce((n, m) => n + m.content.length, 0)
    const tokens = await countTokens(config, state.active, messages)
    const windowInfo = await (await import("../src/unsloth")).modelWindow(config, state.active)
    const window = windowInfo?.contextLength ?? config.maxSeqLength
    rows.push(
      [
        strategy.padEnd(10),
        `${bytes} B`.padStart(10),
        `${tokens ?? "?"} tok`.padStart(10),
        `${Math.round(((tokens ?? 0) / window) * 100)}% of window`.padStart(16),
        `${Date.now() - started} ms build`.padStart(14),
      ].join(" | "),
    )
    console.log(`--- ${strategy} ---`)
    console.log(`  core tokens: ${meta.coreTokens ?? "-"} | final: ${meta.finalTokens ?? "-"}`)
    console.log(`  injected: ${meta.injected.join(", ") || "-"}`)
    console.log(`  deferred: ${meta.deferred.join(", ") || "-"}\n`)
  }

  console.log("strategy   |    bytes |     tok |      % of window |     build ms")
  console.log(rows.join("\n"))

  // ---- stress scenario: the failure mode this feature exists for ----
  // 12-message thread backlog at the 1500-char cap + 40 observations,
  // evaluated at Laguna's UN-warmed serving window (8192).
  console.log("\n=== STRESS: 12x1500-char thread backlog, 40 observations, 8192-token window ===")
  const stressState: typeof state = {
    ...state,
    thread: Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      content: `${i}: ${"y".repeat(1490)}`,
    })),
  }
  const stressBundle = {
    target: "ws-rarebox",
    at: new Date().toISOString(),
    observations: listPaths(db).flatMap((p) => [
      { path: p, status: 200, snippet: "z".repeat(2000) },
      { path: p + "/detail", status: 200, snippet: "z".repeat(2000) },
      { path: p + "/extra", status: 200, snippet: "z".repeat(2000) },
    ]),
    failed: [],
  }
  const WINDOW = 8192
  const outBuf = 3500
  for (const strategy of ["frontload", "budget"] as const) {
    const { messages, meta } = await buildImplementerMessages(config, stressState, plan, [stressBundle], {
      strategy,
      measure: (messages) => countTokens(config, state.active, messages),
      budgetFraction: 0.8,
      outputBuffer: outBuf,
      windowTokens: WINDOW,
    })
    const bytes = messages.reduce((n, m) => n + m.content.length, 0)
    const tokens = await countTokens(config, state.active, messages)
    const overflow = (tokens ?? 0) + outBuf > WINDOW
    rows.length = 0
    console.log(
      `${strategy.padEnd(10)}| ${String(bytes + " B").padStart(10)} | ${String((tokens ?? "?") + " tok").padStart(9)} | ${String(Math.round(((tokens ?? 0) / WINDOW) * 100) + "% of window").padStart(14)} | ${overflow ? "OVERFLOW with output buffer" : "fits"}`
    )
    console.log(`  injected: ${meta.injected.join(", ") || "-"}`)
    console.log(`  deferred: ${meta.deferred.join(", ") || "-"}\n`)
  }
  return 0
}

process.exit(await main())
