/** Runtime contract validators for the data-driven shapes (the response
 * union, resource descriptors, agent windows). Types alone do not assert:
 * the model-facing paths run these against REAL payloads, and the test
 * suite asserts both the accept and the reject side.
 *
 * Lint-level assertion: every validator's switch over the kind union is
 * exhaustive — adding a new kind without a validator is a typecheck error. */
import { isRole, type AgentResponse, type AgentResponseKind, type AgentWindow, type ClientPlacement, type Role } from "./fleet"
import type { ResourceDescriptor, ResourceKind } from "./registry/resources"

/** Narrow unknown → plain record. */
function rec(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`expected an object, got ${value === null ? "null" : typeof value}`)
  }
  return value as Record<string, unknown>
}

function str(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`)
  return value
}

function optStr(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  return str(value, field)
}

const RESPONSE_KINDS = ["proposal", "review", "vote", "question", "answer", "status", "steer", "error"] as const

function isResponseKind(value: string): value is AgentResponseKind {
  return (RESPONSE_KINDS as readonly string[]).includes(value)
}

/** Validates one response of a KNOWN kind (the payload contract per kind). */
function validatePayload(kind: AgentResponseKind, raw: Record<string, unknown>): AgentResponse {
  const base = { ts: new Date().toISOString() }
  switch (kind) {
    case "proposal": {
      const operationsRaw = raw.operations
      if (!Array.isArray(operationsRaw) || operationsRaw.length === 0) {
        throw new Error("proposal.operations must be a non-empty array")
      }
      const operations = operationsRaw.map((op, i) => {
        const r = rec(op)
        const path = str(r.path, `operations[${i}].path`)
        const action = str(r.action, `operations[${i}].action`)
        return {
          action,
          path,
          content: optStr(r.content, `operations[${i}].content`),
          search: optStr(r.search, `operations[${i}].search`),
          replace: optStr(r.replace, `operations[${i}].replace`),
          why: optStr(r.why, `operations[${i}].why`),
        }
      })
      return {
        kind: "proposal",
        ...base,
        from: {},
        operations,
        summary: str(raw.summary, "proposal.summary"),
        questions: Array.isArray(raw.questions) ? raw.questions.map((q) => String(q)) : undefined,
      } as AgentResponse
    }
    case "review": {
      const verdict = str(raw.verdict, "review.verdict")
      if (verdict !== "approved" && verdict !== "rejected") {
        throw new Error(`review.verdict must be "approved"|"rejected", got "${verdict}"`)
      }
      return { kind: "review", ...base, from: {}, verdict, comments: str(raw.comments, "review.comments") } as AgentResponse
    }
    case "vote": {
      if (!Array.isArray(raw.selfAssessment) || raw.selfAssessment.length === 0) {
        throw new Error("vote.selfAssessment must be a non-empty array")
      }
      const selfAssessment = raw.selfAssessment.map((entry, i) => {
        const r = rec(entry)
        const confidence = Number(r.confidence)
        if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
          throw new Error(`selfAssessment[${i}].confidence must be within [0,1]`)
        }
        const role = str(r.role, `selfAssessment[${i}].role`)
        if (!isRole(role)) throw new Error(`selfAssessment[${i}].role "${role}" is not one of the declared roles`)
        return {
          role: role as Role,
          confidence,
          reasons: Array.isArray(r.reasons) ? r.reasons.map((x) => String(x)) : [],
        }
      })
      return { kind: "vote", ...base, from: {}, selfAssessment } as AgentResponse
    }
    case "question":
      return { kind: "question", ...base, from: {}, text: str(raw.text, "question.text") } as AgentResponse
    case "answer":
      return { kind: "answer", ...base, from: {}, text: str(raw.text, "answer.text") } as AgentResponse
    case "status":
      return { kind: "status", ...base, from: {}, text: str(raw.text, "status.text") } as AgentResponse
    case "steer":
      return { kind: "steer", ...base, from: {}, directive: str(raw.directive, "steer.directive") } as AgentResponse
    case "error": {
      if (typeof raw.retryable !== "boolean") throw new Error("error.retryable must be a boolean")
      return { kind: "error", ...base, from: {}, text: str(raw.text, "error.text"), retryable: raw.retryable } as AgentResponse
    }
    default: {
      // lint-level assertion: an unhandled kind is a COMPILE error here
      const _exhaustive: never = kind
      throw new Error(`unvalidated response kind ${String(_exhaustive)}`)
    }
  }
}

/** Validates an unknown payload into a typed AgentResponse. Throws with a
 * precise field path on any contract violation. */
export function validateAgentResponse(raw: unknown): AgentResponse {
  const r = rec(raw)
  const kind = str(r.kind, "kind")
  if (!isResponseKind(kind)) {
    throw new Error(`kind "${kind}" is not one of: ${RESPONSE_KINDS.join(", ")}`)
  }
  const response = validatePayload(kind, r)
  const from = { ...response.from }
  if (r.from && typeof r.from === "object") {
    const f = rec(r.from)
    from.client = optStr(f.client, "from.client")
    from.sessionID = optStr(f.sessionID, "from.sessionID")
    from.model = optStr(f.model, "from.model")
    from.node = optStr(f.node, "from.node")
    from.role = isRole(f.role) ? f.role : undefined
  }
  return { ...response, from } as AgentResponse
}

const RESOURCE_KINDS = ["window", "workspace", "ipc", "watchdog"] as const

/** Validates a resource descriptor: canonical id, kind payload presence,
 * known state. */
export function validateResourceDescriptor(raw: unknown): ResourceDescriptor {
  const r = rec(raw)
  const kind = str(r.kind, "kind")
  if (!(RESOURCE_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`resource kind "${kind}" is not one of: ${RESOURCE_KINDS.join(", ")}`)
  }
  const component = str(r.component, "component")
  const id = str(r.id, "id")
  if (!id.startsWith(`${kind}:${component}:`)) {
    throw new Error(`resource id "${id}" must be canonical: <kind>:<component>:<identity>`)
  }
  if (kind === "window" && !r.winid && !r.pid) {
    throw new Error("window descriptor carries neither winid nor pid")
  }
  if (kind === "workspace" && !r.tag) throw new Error("workspace descriptor carries no tag")
  if (kind === "ipc" && !r.path && !r.channel) {
    throw new Error("ipc descriptor carries neither path nor channel")
  }
  const state = str(r.state, "state")
  if (!["live", "closed", "failed"].includes(state)) throw new Error(`state "${state}" is unknown`)
  return r as unknown as ResourceDescriptor
}

/** Validates an agent window record (the fleet view's window shapes). */
export function validateAgentWindow(raw: unknown): AgentWindow {
  const r = rec(raw)
  const winid = str(r.winid, "winid")
  if (!winid.startsWith("0x")) throw new Error(`winid "${winid}" is not a hlwm window id`)
  if (typeof r.pid !== "number") throw new Error("pid must be a number")
  const kind = str(r.kind, "kind")
  if (!["main", "mini", "monitor"].includes(kind)) throw new Error(`client kind "${kind}" is unknown`)
  const placementRaw = rec(r.placement)
  const RELATIVE = ["left", "right", "above", "below", "same-frame", "other-tag", "unknown"]
  const relativeToMain = str(placementRaw.relativeToMain, "placement.relativeToMain")
  if (!RELATIVE.includes(relativeToMain)) {
    throw new Error(`placement.relativeToMain "${relativeToMain}" is not one of: ${RELATIVE.join(", ")}`)
  }
  const placement: ClientPlacement = {
    tag: str(placementRaw.tag, "placement.tag"),
    framePath: optStr(placementRaw.framePath, "placement.framePath") ?? "",
    relativeToMain: relativeToMain as ClientPlacement["relativeToMain"],
    focused: placementRaw.focused === true,
    floating: placementRaw.floating === true,
  }
  return {
    winid,
    pid: r.pid as number,
    title: optStr(r.title, "title") ?? "",
    kind: kind as AgentWindow["kind"],
    sessionID: optStr(r.sessionID, "sessionID"),
    model: optStr(r.model, "model"),
    node: optStr(r.node, "node"),
    spawnedAt: optStr(r.spawnedAt, "spawnedAt") ?? new Date().toISOString(),
    placement,
  }
}
