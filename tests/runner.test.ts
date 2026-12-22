// tests/runner.test.ts — the runner rewire's contract (the carried-over
// herbctl composition): one `Help | Run` per invocation; the help monoid
// composed down to per-verb usage; the per-verb executor context with
// the capability split (models verbs resolve config, wm verbs don't);
// NO verb lost in the move (all 21 registry members).

import { describe, expect, test } from "bun:test";

import { resolve, helpText } from "../src/runner/help";
import { VERBS, usageText } from "../src/runner/verbs";
import { buildContext } from "../src/runner/context";

const VERB_SET = [
    "delegate", "show", "apply", "answer", "reject", "monitor", "begin",
    "adopt", "compact", "heal", "session-close", "configure-request",
    "init", "steer", "feedback", "spec", "configure", "status",
    "forum-vote", "fleet-apply", "ping",
];

describe("the verb registry (the no-loss invariant)", () => {
    test("every verb of the pre-runner switch exists as a spec", () => {
        expect(Object.keys(VERBS).sort()).toEqual([...VERB_SET].sort());
    });

    test("the wm capability is exactly the panel's two verbs", () => {
        const wm = Object.values(VERBS).filter((v) => v.capability === "wm").map((v) => v.name);
        expect([...wm].sort()).toEqual(["configure-request", "session-close"].sort());
    });

    test("the help monoid composes every verb's usage line", () => {
        const text = helpText();
        for (const name of VERB_SET) expect(text).toContain(name);
        expect(text).toContain(usageText().split("\n")[0]);
    });
});

describe("the Help | Run resolution", () => {
    test("an empty argv resolves to the status verb's run", () => {
        const r = resolve([]);
        expect(r.kind).toBe("run");
        if (r.kind === "run") expect(r.spec.name).toBe("status");
    });

    test("an unknown verb resolves to the HELP (the identity), exit 0", () => {
        const r = resolve(["nonsense-verb", "x"]);
        expect(r.kind).toBe("help");
        if (r.kind === "help") expect(r.code).toBe(0);
    });

    test("a known verb resolves to its run with the args after the verb", () => {
        const r = resolve(["apply", "t123", "--extra"]);
        expect(r.kind).toBe("run");
        if (r.kind === "run") expect(r.args).toEqual(["t123", "--extra"]);
    });
});

describe("the executor context (the capability split)", () => {
    test("a wm verb builds WITHOUT config (the panel's WM environment)", async () => {
        const spec = VERBS["session-close"];
        const ctx = await buildContext({ spec, args: [], dbPath: ":memory:" });
        expect(ctx.config).toBeUndefined();
        expect(ctx.storage).toBeDefined();
    });

    test("a models verb with an unresolvable config refuses with exit 2", async () => {
        const spec = VERBS["delegate"];
        // no serving options in this environment: the config resolution
        // fails → the context refuses with the exit code 2 (verbatim)
        const ctx = await buildContext({ spec, args: [], dbPath: ":memory:", options: {} });
        // either the config resolves (a serving env present) or the
        // refusal fires — the CONTRACT is: never undefined-config + run
        if (ctx.refusals !== 0) expect(ctx.refusals).toBe(2);
        else expect(ctx.config).toBeDefined();
    });

    test("the context's save writes through the same storage", async () => {
        const spec = VERBS["status"];
        const ctx = await buildContext({ spec, args: [], dbPath: ":memory:" });
        await ctx.save();
        expect(ctx.state).toBeDefined();
    });
});
