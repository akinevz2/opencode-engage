// tests/orchestrator.test.ts — the orchestrator acquisition (moved
// from herbctl into the plugin: src/editor/orchestrator.ts). The verdict
// laws are tested against injected reads — no live WM; the title-match
// law rides the OPENCODE-API identity.
import { describe, expect, test } from "bun:test"
import { acquireOrchestrator, titleMatchesSession, type AcquisitionReads } from "../src/editor/orchestrator"
import type { HlwmClient } from "herbctl/src/lib/hlwm"

const asClient = (c: { winid: string; title: string; tag: string }): HlwmClient => ({
  wid: c.winid,
  title: c.title,
  tag: c.tag,
  pid: 0,
  minimized: false,
  floating: false,
})

const reads = (
  focus: { winid: string; title: string; tag: string } | null,
  view = "glm-flash",
  sTitle = "this session",
): AcquisitionReads => ({
  sessionTitle: () => sTitle,
  focused: () => (focus ? Promise.resolve(asClient(focus)) : Promise.resolve(null)),
  viewedTag: () => view,
})

/* The session-title lookup is itself one of the injected reads (the
 * live set resolves it through the OPENCODE API and the focused
 * window through herbctl's typed focusedClient()); the verified path
 * is additionally pinned live (begin_project refuses/proceeds on the
 * real tool boundary). The typed stubs are HlwmClient-shaped. */
describe("titleMatchesSession — the identity match law", () => {
  test("the OC-prefixed window title matches its session", () => {
    expect(titleMatchesSession("engage plugin fixes", "OC | engage plugin fixes")).toBe(true)
  })
  test("another session's title never matches", () => {
    expect(titleMatchesSession("engage plugin fixes", "OC | a different session")).toBe(false)
  })
  test("the abbreviated live title (… after wrap) still matches by prefix", () => {
    expect(titleMatchesSession("a fairly long project title that wrapped", "OC | a fairly long project…")).toBe(true)
  })
  test("an EMPTY session title matches NOTHING (no identity, no claim)", () => {
    expect(titleMatchesSession("", "OC | anything")).toBe(false)
    expect(titleMatchesSession("session", "")).toBe(false)
  })
})

describe("acquireOrchestrator — the verdict shapes", () => {
  test("no focused client: refusal naming the view", async () => {
    const v = await acquireOrchestrator("sess-1", reads(null))
    expect(v.verified).toBe(false)
    expect(v.client).toBeNull()
    expect(v.reason).toContain("no client holds focus")
  })
  test("a focused foreign client: refusal carrying BOTH titles", async () => {
    const v = await acquireOrchestrator("sess-1", reads({ winid: "0xa", title: "OC | other", tag: "t" }))
    expect(v.verified).toBe(false)
    expect(v.client!.wid).toBe("0xa")
    expect(v.reason).toContain('"OC | other"')
    expect(v.reason).toContain("refusing")
  })
  test("no session identity (API down / no id): refusal, nothing guessed", async () => {
    const v = await acquireOrchestrator(undefined, reads({ winid: "0xb", title: "OC | me", tag: "t" }, "any-tag", ""))
    expect(v.verified).toBe(false)
    expect(v.client).toBeNull()
    expect(v.reason).toContain("identity is unavailable")
  })
  test("the verified path: focus + match → the TYPED client identity", async () => {
    const v = await acquireOrchestrator("sess-1", reads({ winid: "0x1", title: "OC | this session", tag: "glm-flash" }))
    expect(v.verified).toBe(true)
    expect(v.client!.wid).toBe("0x1")
    expect(v.client!.tag).toBe("glm-flash")
    expect(v.client!.title).toBe("OC | this session")
    expect(typeof v.client!.pid).toBe("number")
  })
})
