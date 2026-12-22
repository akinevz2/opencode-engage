// tests/layout-bst.test.ts — the frame helper's PURE parts: the
// composer (spec → hlwm load string) and the fleet spec shape. The
// producer/observer plumbing is exercised by the live suites.

import { describe, expect, test } from "bun:test"

import { compose, fleetSpecFor, type TagRoles } from "../src/layout/bst"

describe("compose", () => {
    test("a clients frame lists its clients maximised", () => {
        expect(compose({ kind: "clients", max: true, clients: ["0xa", "0xa", "0xb"] }))
            .toBe("(clients max:0 0xa 0xb)")
    })
    test("a split carries the fraction and the focus marker", () => {
        expect(
            compose({
                kind: "split", split: "vertical", fraction: 0.18, focus: 1,
                children: [
                    { kind: "clients", max: true, clients: [] },
                    { kind: "clients", max: true, clients: ["0xa"] },
                ],
            }),
        ).toBe("(split vertical:0.18:1 (clients max:0 ) (clients max:0 0xa))")
    })
})

describe("fleetSpecFor — the contract (panel ABOVE, agent + interact BELOW)", () => {
    const roles = (over: Partial<TagRoles> = {}): TagRoles => ({
        tag: "engage",
        mains: [],
        panel: null,
        consoles: [],
        interact: [],
        extra: [],
        ...over,
    })
    test("panel top, main left, interact tabs right", () => {
        const spec = fleetSpecFor(roles({
            mains: ["0xmain"],
            panel: "0xpanel",
            interact: ["0xinteract"],
        }))
        const text = compose(spec)
        expect(text).toContain("(split horizontal:0.3333:0 (clients max:0 0xmain) (clients max:0 0xinteract))")
        expect(text).toContain("(clients max:0 0xpanel)")
        expect(text).toContain("(split vertical:0.18:1")
    })
    test("a mainless tag still hosts the panel and consoles", () => {
        const spec = fleetSpecFor(roles({ panel: "0xpanel", consoles: ["0xc"] }))
        const text = compose(spec)
        expect(text).toContain("(clients max:0 0xpanel)")
        expect(text).toContain("(clients max:0 0xc)")
    })
})
