import { describe, expect, test } from "bun:test"
import { validateAgentResponse, validateResourceDescriptor, validateAgentWindow } from "../src/contracts"
import { ROLES, isRole, emptyFleetState, type AgentWindow, type ForumTally, type Role } from "../src/fleet"
import { makeDescriptor, runCleanup, registerCleanupHandler, type ResourceDescriptor } from "../src/registry/resources"
import { listResources, saveResources, addResource } from "../src/registry/store"
import type { EngageState } from "../src/infra/state"

// ── the static role list ─────────────────────────────────────────────────────
describe("roles", () => {
  test("the declared role list is the single source of truth", () => {
    expect([...ROLES].sort()).toEqual(["implementer", "planner", "reviewer"])
  })

  test("isRole accepts exactly the declared roles", () => {
    for (const role of ROLES) expect(isRole(role)).toBe(true)
    for (const bad of ["Planner", "reviewers", "", "vram-42", "node"]) {
      expect(isRole(bad)).toBe(false)
    }
  })
})

// ── agent responses (the discriminated union contract) ──────────────────────
describe("validateAgentResponse", () => {
  test("accepts a well-formed proposal", () => {
    const response = validateAgentResponse({
      kind: "proposal",
      operations: [{ action: "edit", path: "/x/a.ts", search: "a", replace: "b", why: "fix" }],
      summary: "does the thing",
      from: { node: "192.168.137.25:11434", model: "poolside/Laguna-XS-2.1-GGUF" },
    })
    expect(response.kind).toBe("proposal")
    if (response.kind === "proposal") {
      expect(response.operations).toHaveLength(1)
      expect(response.from.node).toBe("192.168.137.25:11434")
      expect(response.from.role).toBeUndefined() // an unknown role string is dropped
    }
  })

  test("rejects a proposal with no operations", () => {
    expect(() => validateAgentResponse({ kind: "proposal", operations: [], summary: "x" })).toThrow(/non-empty/)
    expect(() => validateAgentResponse({ kind: "proposal", summary: "x" })).toThrow(/non-empty/)
  })

  test("rejects an operation missing its path", () => {
    expect(() =>
      validateAgentResponse({ kind: "proposal", operations: [{ action: "edit" }], summary: "x" }),
    ).toThrow(/operations\[0\]\.path/)
  })

  test("rejects a review with an unknown verdict", () => {
    expect(() =>
      validateAgentResponse({ kind: "review", verdict: "maybe", comments: "hmm" }),
    ).toThrow(/approved/)
  })

  test("accepts a review and keeps only the contract fields", () => {
    const response = validateAgentResponse({ kind: "review", verdict: "approved", comments: "ok" })
    expect(response.kind).toBe("review")
    if (response.kind === "review") expect(response.verdict).toBe("approved")
  })

  test("a vote must rate roles within [0,1] and only declared roles", () => {
    const good = validateAgentResponse({
      kind: "vote",
      selfAssessment: [{ role: "implementer", confidence: 0.8, reasons: ["coding focus"] }],
    })
    expect(good.kind).toBe("vote")
    expect(() =>
      validateAgentResponse({
        kind: "vote",
        selfAssessment: [{ role: "implementer", confidence: 1.5, reasons: [] }],
      }),
    ).toThrow(/\[0,1\]/)
    expect(() =>
      validateAgentResponse({
        kind: "vote",
        selfAssessment: [{ role: " Janitor", confidence: 0.5, reasons: [] }],
      }),
    ).toThrow(/declared roles/)
  })

  test("error responses must declare retryability", () => {
    expect(() => validateAgentResponse({ kind: "error", text: "boom" })).toThrow(/retryable/)
    const response = validateAgentResponse({ kind: "error", text: "boom", retryable: true })
    expect(response.kind).toBe("error")
  })

  test("unknown kinds are rejected with the accepted list", () => {
    expect(() => validateAgentResponse({ kind: "manifesto", text: "x" })).toThrow(/not one of/)
  })

  test("non-object payloads are rejected", () => {
    expect(() => validateAgentResponse("proposal")).toThrow(/expected an object/)
    expect(() => validateAgentResponse(null)).toThrow(/expected an object/)
  })
})

// ── resource descriptors (the durable handle contract) ──────────────────────
describe("resource descriptors", () => {
  test("ids are canonical <kind>:<component>:<identity>", () => {
    const descriptor = makeDescriptor({
      kind: "window",
      component: "fleet-consoles",
      winid: "0x1",
      pid: 42,
      description: "a console",
    })
    expect(descriptor.id).toBe("window:fleet-consoles:0x1")
    expect(validateResourceDescriptor(descriptor)).toBeTruthy()
  })

  test("a window handle needs a winid or a pid", () => {
    expect(() =>
      validateResourceDescriptor({
        id: "window:fleet-consoles:x", kind: "window", component: "fleet-consoles",
        description: "d", registeredAt: "t", state: "live",
      }),
    ).toThrow(/neither winid nor pid/)
  })

  test("a workspace handle needs its tag", () => {
    expect(() =>
      validateResourceDescriptor({
        id: "workspace:project-tag:x", kind: "workspace", component: "project-tag",
        description: "d", registeredAt: "t", state: "live",
      }),
    ).toThrow(/no tag/)
  })

  test("an ipc handle needs its socket path or channel", () => {
    expect(() =>
      validateResourceDescriptor({
        id: "ipc:ipc-vote:x", kind: "ipc", component: "ipc-vote",
        description: "d", registeredAt: "t", state: "live",
      }),
    ).toThrow(/neither path nor channel/)
  })

  test("a misnamed id (kind/component mismatch) is rejected", () => {
    expect(() =>
      validateResourceDescriptor({
        id: "window:wrong-component:0x1", kind: "window", component: "fleet-consoles",
        winid: "0x1", description: "d", registeredAt: "t", state: "live",
      }),
    ).toThrow(/canonical/)
  })
})

// ── the fleet view (agent window shapes) ─────────────────────────────────────
describe("agent windows", () => {
  const window = (): AgentWindow => ({
    winid: "0x2",
    pid: 7,
    title: "engage-console 192.168.137.25:11434",
    kind: "mini",
    node: "192.168.137.25:11434",
    spawnedAt: "2026-12-02T00:00:00.000Z",
    placement: { tag: "auto-coding", framePath: "root.1", relativeToMain: "right", focused: false, floating: false },
  })

  test("a well-formed window validates", () => {
    expect(validateAgentWindow(window())).toBeTruthy()
  })

  test("winids must be hlwm-shaped", () => {
    expect(() => validateAgentWindow({ ...window(), winid: "42" })).toThrow(/hlwm window id/)
  })

  test("placements keep their vocabulary", () => {
    const broken = { ...window(), placement: { ...window().placement, relativeToMain: "diagonal" } }
    expect(() => validateAgentWindow(broken as unknown as AgentWindow)).toThrow()
  })
})

// ── the durable registry (persistence + composition) ─────────────────────────
describe("the resource registry", () => {
  type MemEntry = { key: string; value: unknown }
  function memoryStorage(): { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> } & { dump: Map<string, unknown> } {
    const dump = new Map<string, unknown>()
    return {
      dump,
      async get(key: string) { return dump.get(key) },
      async set(key: string, value: unknown) { dump.set(key, value) },
    }
  }

  test("descriptors survive a storage round-trip (crash persistence)", async () => {
    const storage = memoryStorage()
    await addResource(storage, makeDescriptor({
      kind: "workspace", component: "project-tag", tag: "auto-coding", description: "workspace",
    }))
    await addResource(storage, makeDescriptor({
      kind: "window", component: "fleet-consoles", winid: "0x3", pid: 5, description: "console",
    }))
    const loaded = await listResources(storage)
    expect(loaded).toHaveLength(2)
    for (const descriptor of loaded) expect(validateResourceDescriptor(descriptor)).toBeTruthy()
    // a duplicate id does not double-register
    await addResource(storage, loaded[0])
    expect(await listResources(storage)).toHaveLength(2)
  })

  test("cleanup composition runs one handler per component and records outcomes", async () => {
    registerCleanupHandler("test-a", () => ({ ok: true, detail: "a released" }))
    registerCleanupHandler("test-b", () => { throw new Error("b exploded") })
    const descriptors: ResourceDescriptor[] = [
      makeDescriptor({ kind: "window", component: "test-a", winid: "0xa", description: "a" }),
      makeDescriptor({ kind: "ipc", component: "test-b", channel: "vote", description: "b" }),
      makeDescriptor({ kind: "workspace", component: "test-a", tag: "gone-tag", description: "reuse of the a handler" }),
    ]
    const report = await runCleanup(descriptors)
    expect(report).toHaveLength(3)
    expect(report.filter((r) => r.ok)).toHaveLength(2)
    expect(report.find((r) => !r.ok)?.detail).toContain("b exploded")
    // the outcomes are recorded on the descriptors themselves (persisted by
    // the close flow afterwards)
    expect(descriptors[0].state).toBe("closed")
    expect(descriptors[1].state).toBe("failed")
    expect(descriptors[2].state).toBe("closed")
  })

  test("a component without a handler FAILS loudly, never silently", async () => {
    const descriptor = makeDescriptor({ kind: "ipc", component: "no-such-component", channel: "x", description: "d" })
    const report = await runCleanup([descriptor])
    expect(report[0].ok).toBe(false)
    expect(report[0].detail).toContain("no cleanup handler")
    expect(descriptor.state).toBe("failed")
  })
})

// ── the fleet state shape ─────────────────────────────────────────────────────
describe("the fleet state", () => {
  test("emptyFleetState carries every collection", () => {
    const fleet = emptyFleetState()
    expect(fleet.consoles).toEqual({})
    expect(fleet.assignments).toEqual({})
    expect(fleet.votes).toEqual([])
    expect(fleet.main).toBeUndefined()
  })

  test("a tally aggregates confidence per role", () => {
    const tally: ForumTally = {
      ts: "t",
      votes: [
        { node: "a", selfAssessment: [{ role: "planner", confidence: 0.9, reasons: [] }, { role: "implementer", confidence: 0.3, reasons: [] }] },
        { node: "b", selfAssessment: [{ role: "planner", confidence: 0.2, reasons: [] }] },
      ],
      aggregate: {},
    }
    for (const vote of tally.votes) {
      for (const entry of vote.selfAssessment ?? []) {
        const role = entry.role as Role
        tally.aggregate[role] = (tally.aggregate[role] ?? 0) + entry.confidence
      }
    }
    expect(tally.aggregate.planner).toBeCloseTo(1.1)
    expect(tally.aggregate.implementer).toBeCloseTo(0.3)
  })

  test("normalize repairs a state missing its fleet view", async () => {
    const { normalize } = await import("../src/infra/state")
    const state = { fleet: undefined } as unknown as EngageState
    const repaired = normalize(state, ["m"], 12)
    expect(repaired.fleet.consoles).toEqual({})
  })
})
