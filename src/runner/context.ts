/** src/runner/context.ts — the EXECUTOR CONTEXT factory (the per-verb
 *  capability tensor): the context is built for ONE verb invocation,
 *  carrying only what that verb's capability serves:
 *
 *   - `wm` verbs: NO EngageConfig (undefined) and a FLEET-ONLY state
 *     normalize (normalizeFleet) — the panel's buttons execute in the
 *     WM environment where serving tokens are not guaranteed
 *   - `models` verbs: the EngageConfig resolved (a failed resolution →
 *     exit 2 with the diagnosed message, the pre-runner behavior)
 *   - every context: the store opened + the state loaded, with `save`
 *     bound to the SAME loaded object the body mutates
 *
 * The factories are injectable (the test surface overrides the store
 * path + env). */
import type { EngageConfig, EngageOptions } from "../config"
import { resolveConfig } from "../config"
import { openReconDb, seedIfEmpty, jsonStorage, type ReconDb } from "../infra/recondb"
import { loadState, normalize, normalizeFleet, saveState, type EngageState, type JsonStorage } from "../infra/state"
import type { VerbContext, VerbSpec } from "./verbs"

export interface ContextInput {
    /** the resolved verb spec */
    spec: VerbSpec
    /** the args AFTER the verb name */
    args: string[]
    /** the store file (tests point this at a temp db) */
    dbPath?: string
    /** the serving options (the OPENCODE_ENGAGE_OPTIONS env is the
     *  production source; tests inject directly) */
    options?: EngageOptions
}

export interface BuiltContext extends VerbContext {
    /** exit code 2 = the config front door refused (models verbs only) */
    refusals: number
}

export async function buildContext(input: ContextInput): Promise<BuiltContext> {
    const envOptions = process.env.OPENCODE_ENGAGE_OPTIONS
        ? (JSON.parse(process.env.OPENCODE_ENGAGE_OPTIONS) as EngageOptions)
        : {}
    const options = input.options ?? envOptions

    let config: EngageConfig | undefined
    let refusals = 0
    if (input.spec.capability === "wm") {
        config = undefined
    } else {
        try {
            config = resolveConfig(options)
        } catch (e) {
            console.error(`config: ${(e as Error).message}`)
            return {
                refusals: 2,
                verb: input.spec.name,
                args: input.args,
                config: undefined,
                state: normalizeFleet(await loadState({} as JsonStorage)),
                storage: {} as JsonStorage,
                db: {} as ReconDb,
                save: async () => {},
            }
        }
    }

    const dbPath = config?.engageDbPath ?? `${process.env.HOME}/.local/state/opencode-engage/engage.db`
    const db = openReconDb(input.dbPath ?? dbPath)
    seedIfEmpty(db)
    const storage = jsonStorage(db)
    const state: EngageState = config
        ? normalize(await loadState(storage), config.rotation, config.stateThreadLimit)
        : normalizeFleet(await loadState(storage))

    return {
        refusals: 0,
        verb: input.spec.name,
        args: input.args,
        config,
        state,
        storage,
        db,
        save: () => saveState(storage, state),
    }
}
