import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, For, Show } from "solid-js"

/** The interaction pipeline test: a minimal button row shaped like the
 * control panel's node buttons — does a mock click through the REAL parser
 * reach the onMouseDown handler in our two-stage build? */
describe("panel interaction pipeline", () => {
  test("mock click reaches onMouseDown on a node button", async () => {
    const hits: string[] = []
    const App = () => {
      const [nodes] = createSignal(["ws-rarebox:11434", "192.168.137.25:11434"])
      return (
        <box flexDirection="column" width="100%" height="100%">
          <For each={nodes()}>
            {(node, i) => (
              <box
                flexDirection="column"
                marginBottom={1}
                paddingLeft={1}
                border
                onMouseDown={() => {
                  hits.push(`clicked:${node}`)
                }}
              >
                <box flexDirection="row" height={1}>
                  <text>{node}</text>
                </box>
              </box>
            )}
          </For>
        </box>
      )
    }
    const setup = await testRender(() => <App />, { width: 60, height: 12 })
    try {
      await setup.renderOnce()
      // the first button spans roughly rows 0..3 (top row is its border);
      // click inside its content area
      await setup.mockMouse.click(10, 2)
      await setup.renderOnce()
      expect(hits).toContain("clicked:ws-rarebox:11434")
    } finally {
      setup.renderer.destroy()
    }
  })

})
