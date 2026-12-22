/** The ORCHESTRATOR ACQUISITION (the preamble identity): the focused
 *  client at the submit boundary, verified against THIS session's
 *  OPENCODE title — moved HERE from herbctl (an identity acquisition
 *  is not an operator/utility surface; it binds the plugin's tool
 *  boundary and lives with the plugin). The WINDOWS read through
 *  herbctl's typed hlwm domain model (herbctl@src/lib/hlwm — the
 *  HlwmClient identity); only the reads are injected so the verdict
 *  laws stay testable without a live WM.
 *
 *  The non-overrulable contract: ONE capture, one verdict, no
 *  fallbacks — a refusal is terminal for the caller (move nothing,
 *  surface the reason). */
import { focusedClient, type HlwmClient } from "herbctl/src/lib/hlwm"
import { hc } from "../registry/placement"

export interface OrchestratorAcquisition {
  /** false = REFUSAL: no window may be moved on the caller's behalf */
  verified: boolean
  client: HlwmClient | null
  title: string
  tag: string
  /** the human-readable verdict; the fail shape for refusals */
  reason: string
}

/** Title-match: the window's `OC | …` title against the OPENCODE-API
 *  session title. An EMPTY session title matches NOTHING (a missing
 *  identity can never be claimed as a match). */
export function titleMatchesSession(sTitle: string, winTitle: string): boolean {
  if (sTitle === "" || winTitle === "") return false
  if (winTitle.includes(sTitle)) return true
  const stripped = winTitle
    .replace(/^OC \| /, "")
    .replace(/…/g, "")
    .trim()
  return stripped !== "" && sTitle.startsWith(stripped)
}

/** THIS session's OPENCODE title, resolved through the session id (the
 *  tool boundary's context — the ambient env does not always carry
 *  OPENCODE_SESSION_ID). "" when the API is unreachable. */
export function sessionTitleFromApi(sessionID?: string): string {
  if (!sessionID) return ""
  try {
    const proc = Bun.spawnSync(
      ["opencode", "api", "session.list"],
      { stdout: "pipe", stderr: "ignore" },
    )
    const sessions = (JSON.parse(proc.stdout.toString()) as {
      data?: { id: string; title?: string }[]
    }).data ?? []
    return sessions.find((s) => s.id === sessionID)?.title ?? ""
  } catch {
    return ""
  }
}

/** The reads behind the verdict (injectable — tests pass stubs). The
 *  live set resolves the session title through the OPENCODE API and
 *  the focused window through herbctl's typed `focusedClient()`. */
export interface AcquisitionReads {
  sessionTitle(sessionID?: string): string
  focused(): Promise<HlwmClient | null>
  viewedTag(): string | null
}

const liveReads: AcquisitionReads = {
  sessionTitle: (sessionID) => sessionTitleFromApi(sessionID),
  focused: () => focusedClient(),
  viewedTag: () => hc(["attr", "tags.focus.name"]),
}

/** The acquisition verdict. `sessionID` is the tool boundary's
 *  context session id; without one (or with an unreachable API) the
 *  verdict is a refusal — identity is the verdict or nothing. */
export async function acquireOrchestrator(
  sessionID?: string,
  reads: AcquisitionReads = liveReads,
): Promise<OrchestratorAcquisition> {
  const sTitle = reads.sessionTitle(sessionID)
  if (sTitle === "") {
    return {
      verified: false,
      client: null,
      title: "",
      tag: "",
      reason:
        "orchestrator acquisition: the OPENCODE session identity is unavailable "
        + "(no session id / API unreachable) — refusing to identify the driving window",
    }
  }
  const focused = await reads.focused()
  if (!focused) {
    const view = reads.viewedTag() ?? "?"
    return {
      verified: false,
      client: null,
      title: "",
      tag: "",
      reason: `orchestrator acquisition: no client holds focus on view "${view}" — refusing`,
    }
  }
  if (titleMatchesSession(sTitle, focused.title)) {
    return {
      verified: true,
      client: focused,
      title: focused.title,
      tag: focused.tag,
      reason: "the focused client IS this session's window",
    }
  }
  const view = reads.viewedTag() ?? "?"
  return {
    verified: false,
    client: focused,
    title: focused.title,
    tag: focused.tag,
    reason:
      `orchestrator acquisition: the focused window "${focused.title}" on view "${view}" `
      + `belongs to a DIFFERENT session (this one is "${sTitle}") — refusing `
      + "(submit from the focused opencode client, or focus this session's window)",
  }
}
