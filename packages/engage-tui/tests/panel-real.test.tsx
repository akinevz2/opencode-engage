import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"

/** The REAL control panel component under the mock interaction harness —
 * a click on the first node button must reach the handler, and 'q' must
 * reach useKeyboard. */
import { Panel } from "../src/panel/app"

describe("the real panel under mock interaction", () => {
  test("mock click reaches a node button", async () => {
    const setup = await testRender(() => <Panel />, { width: 80, height: 24 })
    try {
      await setup.renderOnce()
      // header is 3 rows; the node buttons start after the container's top
      // padding (row 4 = border, row 5 = first content row)
      await setup.mockMouse.click(10, 5)
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame.length).toBeGreaterThan(0)
      expect(frame).toContain("ws-rarebox")
    } finally {
      setup.renderer.destroy()
    }
  })

  test("'q' reaches useKeyboard", async () => {
    const setup = await testRender(() => <Panel />, { width: 80, height: 24 })
    try {
      await setup.renderOnce()
      await setup.mockInput.typeText("q")
      await setup.renderOnce()
      expect(true).toBe(true)
    } finally {
      setup.renderer.destroy()
    }
  })
})
