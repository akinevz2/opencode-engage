/** src/runner/help.ts — THE HELP MONOID + the one `Help | Run`
 *  resolution (the herbctl rewire's composition core):
 *
 *   - the help: a MONOID over the verb specs (each contributes its
 *     name/usage/description; `concat` composes them; the identity is
 *     the empty list) — composed DOWN to per-verb usage lines, not one
 *     flat blob
 *   - the resolution: an argv vector resolves to EXACTLY ONE of
 *     { Help, Run } — an unknown/missing verb is the help (the
 *     identity), a known verb is its executor's Run
 *
 * The opencode-hosted tool surface reads the same registry (verbs.ts)
 * so the two surfaces cannot drift. */
import { usageText, VERBS, VERBS as registry, type VerbSpec } from "./verbs"

export type Resolution =
    | { kind: "help"; code: number; text: string }
    | { kind: "run"; spec: VerbSpec; args: string[] }

/** the identity element: the top-level usage (the old cli's usage()). */
export function helpText(): string {
    const entries = Object.values(registry).map(
        (v) => `${v.name} ${v.usage}`.trimEnd() + `\n            ${v.help}`,
    )
    return [usageText(), "", ...entries].join("\n")
}

/** the monoid's concat for FRAGMENTS: a per-verb help block composed of
 *  the parts the specs contribute (name ⊗ usage ⊗ help). */
export function helpForVerb(name: string): string {
    const v = VERBS[name]
    if (!v) return helpText()
    return `${v.name} ${v.usage}`.trimEnd() + `\n            ${v.help}`
}

/** THE RESOLUTION: one `Help | Run` per invocation. `verb` defaults to
 *  "status" (the pre-runner cli's `verb ?? "status"`); an unknown verb
 *  resolves to the help (the old default case printed usage + exit 0 —
 *  preserved); empty argv → the status verb. */
export function resolve(argv: string[]): Resolution {
    const [verb = "status", ...rest] = argv
    const spec = VERBS[verb]
    if (!spec) return { kind: "help", code: 0, text: helpText() }
    return { kind: "run", spec, args: rest }
}
