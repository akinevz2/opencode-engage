import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, For, Show } from "solid-js"

/** Bisect: which structural layer of the panel swallows the click? */
const hits: string[] = []
const NodeButton = (props: { label: string; variant: string }) => (
  <box
    flexDirection="column"
    marginBottom={1}
    paddingLeft={1}
    paddingRight={1}
    border
    onMouseDown={() => hits.push(props.variant)}
  >
    <box flexDirection="row" height={1}>
      <text>{props.label}</text>
    </box>
    <box flexDirection="row" height={1}>
      <text>status row</text>
    </box>
  </box>
)

describe("click bisect", () => {
  test("two-row button alone", async () => {
    hits.length = 0
    const setup = await testRender(() => <NodeButton label="a" variant="alone" />, { width: 60, height: 8 })
    try {
      await setup.renderOnce()
      await setup.mockMouse.click(10, 2)
      await setup.renderOnce()
      expect(hits).toContain("alone")
    } finally {
      setup.renderer.destroy()
    }
  })

  test("inside padded flex container", async () => {
    hits.length = 0
    const App = () => (
      <box flexDirection="column" width="100%" height="100%" backgroundColor="#0d0d0d">
        <box height={3} flexDirection="row" backgroundColor="#1a1a1a" paddingLeft={1} paddingRight={1}>
          <text>header</text>
        </box>
        <box flexGrow={1} flexDirection="column" paddingTop={1} paddingBottom={1} paddingLeft={1} paddingRight={1}>
          <NodeButton label="b" variant="padded" />
        </box>
      </box>
    )
    const setup = await testRender(() => <App />, { width: 60, height: 12 })
    try {
      await setup.renderOnce()
      await setup.mockMouse.click(10, 5)
      await setup.renderOnce()
      expect(hits).toContain("padded")
    } finally {
      setup.renderer.destroy()
    }
  })

  test("inside Show + For", async () => {
    hits.length = 0
    const App = () => {
      const [nodes] = createSignal(["c"])
      return (
        <box flexDirection="column" width="100%" height="100%">
          <Show when={nodes().length > 0} fallback={<text>none</text>}>
            <For each={nodes()}>
              {(n) => <NodeButton label={n} variant="showfor" />}
            </For>
          </Show>
        </box>
      )
    }
    const setup = await testRender(() => <App />, { width: 60, height: 8 })
    try {
      await setup.renderOnce()
      await setup.mockMouse.click(10, 2)
      await setup.renderOnce()
      expect(hits).toContain("showfor")
    } finally {
      setup.renderer.destroy()
    }
  })
})
