/** Fleet vocabulary: the opencode agents running in hlwm clients, where
 * they sit on the screen relative to each other, the statically-declared
 * role list, and the discriminated kinds of responses the agents return. */

// ── roles ────────────────────────────────────────────────────────────────────
// The role list is STATIC: nodes are not assigned by VRAM size anymore. The
// operator assigns a role + model per node after the fleet windows spawn
// (fleet_assign), optionally informed by the forum vote (forum_vote).
export const ROLES = ["planner", "implementer", "reviewer"] as const
export type Role = (typeof ROLES)[number]

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value)
}

// ── hlwm client tracking ─────────────────────────────────────────────────────
/** What runs inside an hlwm-managed terminal client. */
export type AgentClientKind =
  | "main" // the controlling opencode TUI (the operator's client window)
  | "mini" // an auxiliary `opencode mini` instance bound to one inference node
  | "monitor" // the fleet-manager control panel
  | "interact" // a FULL opencode session bound to one inference node — the
  // engage agent manages it and submits additional context (the sessionID
  // is captured against the fleet console record)

/** Where a client sits on the hlwm screen, relative to the controlling
 * opencode TUI. */
export interface ClientPlacement {
  /** The tag the client lives on. */
  tag: string
  /** Path through the tag's tiling tree, e.g. "root.1.0" (empty when the
   * frame could not be resolved — floating or unresolvable). */
  framePath: string
  /** Position relative to the controlling opencode client. */
  relativeToMain: "left" | "right" | "above" | "below" | "same-frame" | "other-tag" | "unknown"
  focused: boolean
  floating: boolean
}

/** One agent inside one hlwm client. The session ID is optional: a `mini`
 * instance creates its own session in the shared opencode service, which is
 * not knowable at spawn time (filled in when the session is identified). */
export interface AgentWindow {
  winid: string
  pid: number
  title: string
  kind: AgentClientKind
  /** The opencode session running inside (main/mini when identified). */
  sessionID?: string
  /** The `provider/model` the instance was launched with (mini binding). */
  model?: string
  /** Which inference node backs this instance (`address:port`). */
  node?: string
  spawnedAt: string
  placement: ClientPlacement
}

/** The whole fleet view the plugin maintains; persisted inside EngageState
 * and mirrored (winid/pid/model) into fleet.json for the fleet-manager
 * panel. */
export interface FleetState {
  /** The controlling opencode TUI's client. */
  main?: AgentWindow
  /** The engage control panel's client. */
  monitor?: AgentWindow
  /** The auxiliary consoles, keyed by node (`address:port`). */
  consoles: Record<string, AgentWindow>
  /** Operator-assigned role per node (the static role list, assigned at
   * runtime — never derived from VRAM). */
  assignments: Record<string, { role: Role; model: string; ts: string }>
  /** Forum votes collected from the nodes. */
  votes: ForumTally[]
  /** Live node availability, recorded whenever the plugin talks to (or
   * fails to reach) a node — the disconnect record. */
  availability: Record<string, { reachable: boolean; lastChecked: string; error?: string }>
  /** The main agent windows by winid — MULTIPLE engage sessions may share
   * a workspace; the panel's focus-back picks the MOST RECENTLY USED. */
  mains: Record<string, { sessionID?: string; lastFocusedAt: string; title?: string }>
}

export function emptyFleetState(): FleetState {
  return { consoles: {}, assignments: {}, votes: [], availability: {}, mains: {} }
}

/** The queued independent jobs: submitted by a session, executed when the
 * session's agents are idle AND the required node (if any) is available —
 * the entry stays queued (blocking) until then. */
export interface QueuedJob {
  id: string
  sessionID: string
  task: string
  workdir: string
  /** The compute node this job needs (`address:port`); blocking until it is
   * reachable when set. */
  requiredNode?: string
  ts: string
  status: "queued" | "waiting"
  notifiedAt?: string
}

/** Records one availability observation (the disconnect handling). */
export function markNodeAvailability(
  state: EngageStateLike,
  node: string,
  reachable: boolean,
  error?: string,
): void {
  state.fleet.availability[node] = {
    reachable,
    lastChecked: new Date().toISOString(),
    ...(error ? { error } : {}),
  }
}

interface EngageStateLike {
  fleet: FleetState
}

// ── agent responses ──────────────────────────────────────────────────────────
/** Identity of the agent that produced a response. */
export interface AgentIdentity {
  /** hlwm client winid the agent runs in (when tracked). */
  client?: string
  /** The opencode session the agent answers from. */
  sessionID?: string
  /** The model behind the agent (`provider/model` or the node's model id). */
  model?: string
  /** The backing inference node (`address:port`). */
  node?: string
  /** The role the agent currently plays in the fleet. */
  role?: Role
}

export interface AgentResponseBase<K extends AgentResponseKind> {
  kind: K
  from: AgentIdentity
  ts: string
}

export type AgentResponseKind =
  | "proposal" // file operations for operator review (never applied directly)
  | "review" // a verdict on a proposal
  | "vote" // a forum-vote self-assessment
  | "question" // a question back to the operator
  | "answer" // an answer supplied to a prior question
  | "status" // progress/status chatter (streamed reasoning, notes)
  | "steer" // an operator steering directive
  | "error"

export interface ProposalResponse extends AgentResponseBase<"proposal"> {
  operations: {
    action: "create" | "edit" | "delete" | string
    path: string
    content?: string
    search?: string
    replace?: string
    why?: string
  }[]
  summary: string
  questions?: string[]
}

export interface ReviewResponse extends AgentResponseBase<"review"> {
  verdict: "approved" | "rejected" | string
  comments: string
}

export interface VoteResponse extends AgentResponseBase<"vote"> {
  selfAssessment: {
    role: Role | string
    confidence: number
    reasons: string[]
  }[]
}

export interface QuestionResponse extends AgentResponseBase<"question"> {
  text: string
  forTask?: string
}

export interface AnswerResponse extends AgentResponseBase<"answer"> {
  text: string
  forTask?: string
}

export interface StatusResponse extends AgentResponseBase<"status"> {
  text: string
  stream?: boolean
}

export interface SteerResponse extends AgentResponseBase<"steer"> {
  directive: string
}

export interface ErrorResponse extends AgentResponseBase<"error"> {
  text: string
  retryable: boolean
}

export type AgentResponse =
  | ProposalResponse
  | ReviewResponse
  | VoteResponse
  | QuestionResponse
  | AnswerResponse
  | StatusResponse
  | SteerResponse
  | ErrorResponse

/** A tallied forum vote: every node's self-assessment plus the aggregate. */
export interface ForumTally {
  ts: string
  votes: {
    node: string
    model?: string
    selfAssessment?: VoteResponse["selfAssessment"]
    error?: string
  }[]
  /** Role -> summed confidence across nodes. */
  aggregate: Partial<Record<Role, number>>
}
