// tests/worker-layout.test.ts — the interact-worker frame composition:
//
//   - with NO interact consoles: the legacy fleet composition is
//     byte-identical (fleetSpecFor) — no silent behavior change
//   - WITH an interact console (the delegate worker-agent TUI): the
//     bottom row splits main | VISIBLE worker frame (max:0 — the
//     delegation surface lives in front of the operator), with the
//     read-only consoles still hidden tabs in a leftover frame

import { describe, expect, test } from "bun:test";

import { compose, fleetSpecFor, workerSpecFor } from "../src/layout/bst";

const ROLES_PLAIN = {
  tag: "worksession",
  mains: ["0xaaa"],
  panel: "0xppp",
  consoles: ["0xccc"],
  interact: [],
  extra: [],
} as const;

const ROLES_WORKER = {
  tag: "worksession",
  mains: ["0xaaa"],
  panel: "0xppp",
  consoles: ["0xccc"],
  interact: ["0xwww"],
  extra: [],
} as const;

describe("workerSpecFor (the delegate-TUI composition)", () => {
  test("no interact consoles → identical to the legacy fleet compose", () => {
    expect(compose(workerSpecFor(ROLES_PLAIN))).toBe(compose(fleetSpecFor(ROLES_PLAIN)));
  });

  test("with an interact console → main | VISIBLE worker | hidden tabs", () => {
    const spec = workerSpecFor(ROLES_WORKER);
    const out = compose(spec);
    // the worker frame is NOT max — its client is visible
    expect(out).toContain("(clients horizontal:0 0xwww)");
    // the read-only console stays a hidden (max) tab
    expect(out).toContain("(clients max:0 0xccc)");
    // the main stays stacked in its frame
    expect(out).toContain("0xaaa");
  });

  test("no interact AND no consoles → main frame only on the right", () => {
    const out = compose(workerSpecFor({
      ...ROLES_WORKER,
      consoles: [],
      interact: [],
    }));
    expect(out).toBe(compose(fleetSpecFor({
      ...ROLES_WORKER,
      consoles: [],
      interact: [],
    })));
  });
});
