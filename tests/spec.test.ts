import { describe, expect, test } from "bun:test"
import { buildPlannerContext, buildReviewerInvariants, DEFAULT_MISSION } from "../src/spec"
import { emptyState, normalize, type TandemState } from "../src/state"

function stateWith(patch: Partial<TandemState>): TandemState {
  const state = normalize({ ...emptyState(), ...patch }, ["m"], 12)
  return state
}

describe("planner context contract", () => {
  test("without a brief, the default unsloth-hardening mission applies", () => {
    const context = buildPlannerContext(stateWith({}))
    expect(context).toContain(DEFAULT_MISSION)
  })
  test("an initialised brief replaces the default mission", () => {
    const context = buildPlannerContext(
      stateWith({ brief: { goal: "build a docs site", systems: ["ws-minifridge"], constraints: ["no sudo"] } }),
    )
    expect(context).toContain("build a docs site")
    expect(context).toContain("ws-minifridge")
    expect(context).toContain("no sudo")
    expect(context).not.toContain(DEFAULT_MISSION)
  })
  test("failing sample guard: steering reaches the planner verbatim", () => {
    const state = stateWith({ steering: [{ ts: "t", directive: "drop the idea of editing dunst" }] })
    const context = buildPlannerContext(state)
    expect(context).toContain("drop the idea of editing dunst")
    expect(context).toContain("binding")
  })
  test("failing sample guard: feedback reaches the planner verbatim", () => {
    const state = stateWith({ feedback: [{ ts: "t", feature: "recon", note: "too chatty, trim snippets" }] })
    expect(buildPlannerContext(state)).toContain("too chatty, trim snippets")
  })
  test("failing sample guard: spec invariants reach the planner numbered", () => {
    const state = stateWith({ spec: { invariants: ["a changed password must verify at login"] } })
    const context = buildPlannerContext(state)
    expect(context).toContain("1. a changed password must verify at login")
  })
  test("reviewer receives the same invariant list", () => {
    const state = stateWith({ spec: { invariants: ["i1", "i2"] } })
    expect(buildReviewerInvariants(state)).toEqual(["i1", "i2"])
  })
  test("legacy states without the new fields normalize safely", () => {
    const legacy = { rotation: ["m"], active: "m", stats: {}, proposals: [], thread: [], summary: "", log: [] }
    const state = normalize(legacy as never, ["m"], 12)
    expect(state.steering).toEqual([])
    expect(state.feedback).toEqual([])
    expect(state.spec.invariants).toEqual([])
    expect(state.brief).toBeNull()
  })
})
