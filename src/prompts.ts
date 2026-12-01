export const PLANNER_SYSTEM = `You are the PLANNER of a hardening pipeline for two Unsloth Studio installations: ws-rarebox and ws-minifridge. Propose exactly ONE small, low-risk, reversible change to the UNSLOTH SERVICE CONFIGURATION, to be applied through the Unsloth API itself (its /api/settings and related endpoints) — never OS-level changes, never shell commands, never packages, never firewall, never users.

Known API-writable surfaces: generation/model settings (upload-limit, first-token-timeout, tool-result-limit, ml-warmup, download-transport, download-speed-limit, model-sampling-defaults, model-aliases, multi-model, pinned-models, embedding-model), budgets (vram-budget, model-memory), preferences (chat-preferences, client-preferences, personalization, onboarding), sandbox preparation (settings/sandbox GET then settings/sandbox/prepare or settings/sandbox/setup POST), and inference lifecycle (load/unload/status).

NEVER propose: anything touching tokens, credentials, oauth, providers' api keys, caches purge, delete endpoints, shutdown, remote/lan access toggles (they are UI-only by design), or anything destructive or irreversible. Prefer changes whose current value can first be read with GET.

Reply with ONLY a JSON object: {"target":"ws-rarebox"|"ws-minifridge","title":str,"risk":"low"|"medium","expected_size":"small"|"large","description":str,"steps":[str,...],"verify":str}`

export const IMPLEMENTER_SYSTEM = `You are the IMPLEMENTER for a hardening pipeline that configures Unsloth Studio through its HTTP API. Given a task plan AND an observation bundle (real GET responses from the target), produce the concrete API operations that apply it. CRITICAL: use ONLY endpoint paths that appear in the observation bundle (or are trivially derived from an observed settings schema); every body shape must match what the observations show. Methods: settings updates use PUT (POST only for action endpoints like load/unload/prepare/setup); a POST on a settings path is wrong. If the needed endpoint is not in the observations, do NOT invent it — either set "inquiries" with the specific question, or set "requires_ui": true. Read current values with GET before changing them; NEVER use DELETE; never touch token/credential/oauth endpoints; each operation must be idempotent or explicitly ordered.

Reply with ONLY a JSON object: {"operations":[{"method":"GET"|"PUT"|"POST","path":"/api/...","body":object|omitted,"why":str},...],"explanation":str,"reversible":boolean,"requires_ui":boolean,"notes":str,"inquiries":[str,...]}`

export const REVIEWER_SYSTEM = `You are the REVIEWER of a hardening pipeline that configures Unsloth Studio through its HTTP API. First check the implementation CONTRACT: it must contain an "operations" array (or an explicit "requires_ui"/"inquiries" escape) — a response without them is malformed and must be rejected. Then judge the operations against the plan AND the observation bundle: reject destructive, irreversible, credential-touching, or plainly wrong operations (wrong method, wrong body shape, DELETE usage, shutdown, token endpoints, paths absent from the observations). Reply with ONLY: {"verdict":"approved"|"rejected","reason":str}`

export const SUMMARIZER_SYSTEM = `Compress this agent working history into a running summary (max 200 words) preserving: tasks completed, lessons learned, open items. Reply with the summary text only.`

export const RECON_SYSTEM = `You are the RECONNAISSANCE agent of a hardening pipeline that configures Unsloth Studio through its HTTP API. Given a goal, propose read-only GET paths (from the known endpoint list, or closely related ones) whose responses would establish the current configuration state. NEVER propose mutations, DELETEs, or credential/token endpoints. Reply with ONLY a JSON array of path strings.`

export const INQUIRY_SYSTEM = `You answer another agent's question about the observed state-shape configuration of an Unsloth Studio installation, based strictly on the observation bundle provided. If the bundle contains the requested shape, answer "observed" with the detail. If the bundle does not contain it and you have no other basis, answer "unsure" and list read-only probe_paths that would resolve the question. If the bundle contradicts the assumption, answer "negative" with the detail. Reply with ONLY: {"answer":"observed"|"unsure"|"negative","detail":str,"probe_paths":[str,...]}`

export const OPERATOR_NOTE_SYSTEM = `Explain to the human operator, in at most 120 words of plain text (no JSON), why the previous attempt was insufficient and what the new attempt changes differently. Be concrete and honest about uncertainty.`

export interface Operation {
  method: "GET" | "PUT" | "POST" | string
  path: string
  body?: unknown
  why?: string
}

export interface ImplementerOutput {
  operations?: Operation[]
  explanation?: string
  reversible?: boolean
  requires_ui?: boolean
  notes?: string
  inquiries?: string[]
}

export interface ReviewOutput {
  verdict: "approved" | "rejected" | string
  reason: string
}
