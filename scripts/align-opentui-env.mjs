// scripts/align-opentui-env.mjs — the OTUI ENV ALIGNMENT PATCH.
//
// WHY THIS EXISTS: opencode's server process registers @opentui's
// environment variables from ITS OWN (newer) @opentui copy; this
// plugin's dependency graph (via @bunli runtime 0.3.2) still resolves
// opentui 0.1.97, which registers the SAME env-var names with
// DIFFERENT configurations (rewritten descriptions, boolean→string
// type changes, dropped `default` fields). opencode's Effect env
// registry DIES on a same-name/different-config registration —
// "Environment variable OTUI_TREE_SITTER_WORKER_PATH is already
// registered with different configuration" — and the whole plugin
// load Dies. Live evidence: development/broken-inventory.txt [B-009]
// (failures logged across boots since 2026-12-22T07:17).
//
// WHAT IT DOES: for every `registerEnvVar` call in THIS plugin's
// vendored opentui 0.1.97 copy whose name ALSO appears in the newer
// 0.9.12 copy (resolved through the same node_modules' .bun store),
// the 0.1.97 call's CONFIG BODY is rewritten to the 0.9.12 exact
// text. Effect env then treats the two registrations as one
// (same name + same config = idempotent).
//
// IDEMPOTENT by construction: after the first run the bodies already
// match and the rewrite is a no-op; a fresh `bun install` re-runs it
// (postinstall hook) over the fresh vendored copy. Runs only when
// both versions are present in the installed tree.
//
// DURABILITY NOTE: the true fix is upstreaming a single @opentui
// version across @bunli + @opencode/plugin (or dropping the TUI
// chain from the plugin's server-side graph). Until then this patch
// keeps the plugin loadable. See [B-009].
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = new URL("..", import.meta.url).pathname
const bunStore = join(root, "node_modules", ".bun")
if (!existsSync(bunStore)) process.exit(0)

// 1. find the newest opentui copy (the host-aligned config source)
const cores = readdirSync(bunStore).filter(
    (d) => d.startsWith("@opentui+core@") && d.includes("0.9"),
)
if (cores.length === 0) {
    console.log("align-opentui-env: no 0.9.x @opentui in the store — nothing to align to")
    process.exit(0)
}
const newBase = join(bunStore, cores[0], "node_modules", "@opentui", "core")
const newSources = readdirSync(newBase).filter((f) => f.endsWith(".js") || f.endsWith(".mjs"))

// every registerEnvVar body from the NEW version, keyed by name
const newConfigs = new Map()
for (const f of newSources) {
    const text = readFileSync(join(newBase, f), "utf8")
    for (const m of text.matchAll(/registerEnvVar\w*\(\{([^{}]*)\}\)/g)) {
        const name = /name:\s*"([^"]+)"/.exec(m[1])?.[1]
        if (name && !newConfigs.has(name)) newConfigs.set(name, m[1])
    }
}

// 2. rewrite the OLD copies' same-named calls
const oldDirs = readdirSync(bunStore).filter(
    (d) => d.startsWith("@opentui+core@") && !d.includes("0.9."),
)
let patched = 0
for (const dir of oldDirs) {
    const oldBase = join(bunStore, dir, "node_modules", "@opentui", "core")
    if (!existsSync(oldBase)) continue
    for (const f of readdirSync(oldBase).filter((f) => f.endsWith(".js"))) {
        const path = join(oldBase, f)
        const text = readFileSync(path, "utf8")
        let out = text
        for (const m of text.matchAll(/registerEnvVar\w*\(\{([^{}]*)\}\)/g)) {
            const name = /name:\s*"([^"]+)"/.exec(m[1])?.[1]
            if (!name || !newConfigs.has(name)) continue
            out = out.replace(`registerEnvVar({${m[1]}})`, `registerEnvVar({${newConfigs.get(name)}})`)
            patched += 1
            console.log(`align-opentui-env: ${dir}: aligned ${name}`)
        }
        if (out !== text) writeFileSync(path, out)
    }
}
if (patched === 0) console.log("align-opentui-env: all registrations already aligned")
