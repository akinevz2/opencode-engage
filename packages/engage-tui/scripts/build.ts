/** The engage-tui package build: TWO stages for the engage-panel (the
 * Solid TSX cannot go through bun's native transpiler — the OpenTUI mount
 * lifecycle (onMount / useKeyboard / mouse handlers) only binds when the
 * JSX goes through @opentui/solid's babel plugin; a directly-compiled TSX
 * renders a DEAD UI). Stage 1 bundles TSX -> JS with the solid plugin;
 * stage 2 compiles that bundle into the standalone artifact.
 *
 * The legacy ANSI monitor has no TSX — it compiles directly.
 *
 * Outputs (overridable, the deploy Makefile sets both):
 *   PANEL_OUT   (default build/engage-panel)
 *   LEGACY_OUT  (default build/engage-tui)
 */
import solidPlugin from "@opentui/solid/bun-plugin"
import { $ } from "bun"

// the optional native packages of every platform: externalised so the
// bundler never tries to resolve siblings we don't ship
const NATIVE_EXTERNALS = [
  "@opentui/core-darwin-arm64",
  "@opentui/core-darwin-x64",
  "@opentui/core-linux-arm64",
  "@opentui/core-linux-arm64-musl",
  "@opentui/core-linux-x64",
  "@opentui/core-linux-x64-musl",
  "@opentui/core-win32-arm64",
  "@opentui/core-win32-x64",
]

const PANEL_OUT = process.env.PANEL_OUT ?? "./build/engage-panel"
const LEGACY_OUT = process.env.LEGACY_OUT ?? "./build/engage-tui"

// stage 1 — Solid TSX -> JS (babel solid transform, universal semantics)
await Bun.build({
  entrypoints: ["./src/panel/main.tsx"],
  target: "bun",
  outdir: "./build",
  naming: "[dir]/[name].[ext]",
  plugins: [solidPlugin],
  external: NATIVE_EXTERNALS,
})

// stage 2 — JS -> standalone binary. The libc define prunes the unused
// native-selection branch (host is linux glibc on every dots machine).
await Bun.build({
  entrypoints: ["./build/main.js"],
  compile: {
    target: "bun-linux-x64",
    outfile: PANEL_OUT,
  },
  define: {
    "process.env.OPENTUI_LIBC": JSON.stringify("glibc"),
  },
})

// legacy ANSI monitor — no JSX, one direct compile
await Bun.build({
  entrypoints: ["./src/legacy.ts"],
  compile: {
    target: "bun-linux-x64",
    outfile: LEGACY_OUT,
  },
})

console.log(`engage-tui build ok -> ${PANEL_OUT} ${LEGACY_OUT}`)
