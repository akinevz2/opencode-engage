/** src/runner/index.ts — the runner barrel: the one `Help | Run` per
 *  invocation, executed through the verb's context. THE THIN CLI: the
 *  entry (src/cli.ts) parses argv, calls `runVerb`, and exits with the
 *  returned code — the switch is gone. */
import { resolve } from "./help"
import { buildContext } from "./context"

export async function runVerb(argv: string[], dbPath?: string): Promise<number> {
    const resolved = resolve(argv)
    if (resolved.kind === "help") {
        console.log(resolved.text)
        return resolved.code
    }
    const ctx = await buildContext({ spec: resolved.spec, args: resolved.args, dbPath })
    if (ctx.refusals !== 0) return ctx.refusals
    return await resolved.spec.run(ctx)
}

export { resolve, helpText } from "./help"
export { VERBS, usageText, type VerbSpec, type VerbContext } from "./verbs"
export { buildContext, type BuiltContext, type ContextInput } from "./context"
