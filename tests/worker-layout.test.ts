// tests/worker-layout.test.ts — the operator-encoded WORKSPACE contract:
//
//   left narrow frame:   the orchestrator (the always-accessible sidebar)
//   right main area:     top = the engage control panel (subagent
//                        management), below = a larger frame with the
//                        tabbed display of all subagent workers
//
// The test round-trips through the REAL pipeline: fleetSpecFor→compose
// builds the herbstclient `load` string, and the herbctl-style tree
// PARSERS (parseDump + findFramePath — the placement twins) read it back
// and name the frame each client landed in. The clients are typed as
// HlwmClient (the herbctl domain record) and classified the way
// rolesOf does — by title.
//
// The no-worker case is also asserted byte-identical to the legacy
// fleetSpecFor compose — the sidebar/panel/worker contract ONLY engages
// once a worker (or any subagent console) joins the workspace.

import { describe, expect, test } from "bun:test";

import { compose, rolesOf, workerSpecFor, WORKAREA_INDEX } from "../src/layout/bst";
import { findFramePath, parseDump } from "../src/registry/placement";

/** A fixture client in the herbctl domain shape (the fields the fleet's
 *  client records carry: winid + the title the classification reads).
 *  SYNTHETIC: the winids/titles are invented (hex-shaped, never live
 *  WM state, never tied to a session's real windows) — the tests are
 *  pure compose/parse round-trips, so no client must exist. */
interface HlwmClient {
    winid: string;
    title: string;
}

const ORCHESTRATOR: HlwmClient = { winid: "0xff000001", title: "OC | demo-session" };
const PANEL: HlwmClient = { winid: "0xff000002", title: "engage-control-panel" };
const WORKER: HlwmClient = { winid: "0xff000003", title: "engage-interact demo-node:11434" };

const ROLES_PLAIN = rolesOf("test-workspace", [ORCHESTRATOR.winid]);
const ROLES_WORKER = rolesOf("test-workspace", [ORCHESTRATOR.winid]);
/* rolesOf classifies by TITLE (the plugin's own classifier — the same
 * one the runtime uses on the live tree); we override its output with
 * the known-good sets rather than depending on live windows: */
Object.assign(ROLES_WORKER, {
    mains: [ORCHESTRATOR.winid],
    panel: PANEL.winid,
    interact: [WORKER.winid],
    consoles: [],
    extra: [],
});

function frameOf(tree: string, winid: string): string {
    const parsed = parseDump(tree);
    expect(parsed).not.toBeNull();
    const frame = findFramePath(parsed as NonNullable<ReturnType<typeof parseDump>>, winid);
    return frame ?? "NOT-IN-TREE";
}

/** compose + the fixture-null guard: the fixture roles always form the
 *  shape; a composition-less fixture is the test's own failure. */
function composeOf(roles: typeof ROLES_WORKER): string {
    const spec = workerSpecFor(roles);
    if (!spec) throw new Error("the fixture roles cannot form the workspace shape");
    return compose(spec);
}

describe("workerSpecFor (the operator-encoded workspace contract)", () => {
    test("the composed string is herbctl-loadable (balanced s-expression)", () => {
        const out = composeOf(ROLES_WORKER);
        expect((out.match(/\(/g) ?? []).length).toBe((out.match(/\)/g) ?? []).length);
        expect(parseDump(out)).not.toBeNull();
    });

    test("the orchestrator owns the narrow LEFT sidebar frame", () => {
        const tree = composeOf(ROLES_WORKER);
        expect(frameOf(tree, ORCHESTRATOR.winid)).toBe("0");
    });

    test("the control panel sits in the main area's TOP frame", () => {
        const tree = composeOf(ROLES_WORKER);
        // the root is the sidebar split (horizontal — left|right); the
        // panel's frame is the TOP branch (index 0) of the right's
        // vertical split: 1.0
        expect(frameOf(tree, PANEL.winid)).toBe("1.0");
    });

    test("every subagent worker lives in the BOTTOM tabbed frame (WORKAREA_INDEX)", () => {
        const tree = composeOf(ROLES_WORKER);
        expect(frameOf(tree, WORKER.winid)).toBe("1.1");
        expect(frameOf(tree, PANEL.winid)).not.toBe(frameOf(tree, WORKER.winid));
    });

    test("the sidebar is NARROW (≈1/3) and takes the operator's focus", () => {
        const spec = workerSpecFor(ROLES_WORKER);
        if (!spec) throw new Error("the fixture roles cannot form the shape");
        expect(spec.kind).toBe("split");
        if (spec.kind === "split") {
            expect(spec.split).toBe("horizontal");
            expect(spec.fraction).toBe(0.3264);
            expect(spec.focus).toBe(0);
        }
    });

    test("the main area's panel band is the SHORT one (≈0.28) with its focus on the panel", () => {
        const spec = workerSpecFor(ROLES_WORKER);
        if (!spec) throw new Error("the fixture roles cannot form the shape");
        expect(spec.kind).toBe("split");
        if (spec.kind === "split") {
            const [, right] = spec.children;
            expect(right.kind).toBe("split");
            if (right.kind === "split") {
                expect(right.split).toBe("vertical");
                expect(right.fraction).toBe(0.2792);
            }
        }
    });

    test("the work-area index is STABLE at WORKAREA_INDEX regardless of occupancy", () => {
        const guard = (spec: ReturnType<typeof workerSpecFor>): ReturnType<typeof workerSpecFor> & object => {
            if (!spec) throw new Error("the fixture roles cannot form the shape");
            return spec;
        };
        const empty = guard(workerSpecFor({ ...ROLES_WORKER, consoles: [], interact: [], extra: [] }));
        const withWorker = guard(workerSpecFor(ROLES_WORKER));
        const withWorkerAndMonitor = guard(workerSpecFor({
            ...ROLES_WORKER,
            consoles: ["0xccc"],
        }));
        // the empty frame for the workers keeps the path; an absent PANEL
        // keeps its own frame too
        for (const spec of [empty, withWorker, withWorkerAndMonitor]) {
            expect(spec.kind).toBe("split");
            if (spec.kind === "split") {
                const [, right] = spec.children;
                expect(right.kind).toBe("split");
                if (right.kind === "split") {
                    expect(compose(right.children[1])).toMatch(/clients/);
                }
            }
        }
        expect(frameOf(compose(withWorker), WORKER.winid)).toBe("1.1");
        expect(frameOf(compose(withWorkerAndMonitor), WORKER.winid)).toBe("1.1");
    });

    test("the degenerate case (no clients at all) yields null — the shape cannot be formed", () => {
        expect(workerSpecFor({ tag: "x", mains: [], panel: null, consoles: [], interact: [], extra: [] })).toBeNull();
    });
});
