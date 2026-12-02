#!/usr/bin/env bun
/** engage control panel entrypoint.
 * Runs with the OpenTUI Solid renderer (bun + the package preload in
 * bunfig.toml; the deploy Makefile compiles it with `bun build --compile`
 * from this package directory). Optional argv[2]: the project name (compat).
 * Signals collect to the engage log — console.error (the path OpenTUI's
 * error overlay paints from) is rerouted HERE, before any import runs. */
import { logger } from "../../../../src/infra/log"

const rawConsoleError = console.error.bind(console)
console.error = (...args: unknown[]) => {
  logger.error("panel", "console.error", {
    text: args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : String(a))).join(" ").slice(0, 2000),
  })
  rawConsoleError(...args)
}

import { render } from "@opentui/solid"
import { Panel } from "./app"

await render(Panel, { exitOnCtrlC: false })
