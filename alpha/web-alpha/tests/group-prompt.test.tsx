// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import type { TimelineState } from "@/lib/timeline/store"

const Item: ThreadItem = ({ children }) => <div>{children}</div>

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.mobileEmbed
  vi.unstubAllGlobals()
})

it.each([false, true])("keeps expanded group notices readable (mobile embed: %s)", (mobile) => {
  if (mobile) document.documentElement.dataset.mobileEmbed = "true"
  const callbacks = new Map<Element, () => void>()
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) { callbacks.set(el, this.callback) }
    disconnect() { callbacks.clear() }
  })
  const text = '<aa-group room="rm_1" role="primary" as="@a">\n' + "group activity\n".repeat(50) + "</aa-group>"
  const state: TimelineState = {
    session: null, outgoing: [], requests: {}, has_more: false, loadingOlder: false, epoch: 0,
    initialMessageIds: new Set(["group"]),
    messages: [{ id: "group", seq: 1, role: "user", parts: [{ type: "text", text }], done: true, created_at: "" }],
    control: { state: "idle", steer: "none", pending: [], answered: [], queued: [] },
  }
  const { container } = render(<Thread state={state} Item={Item} />)
  const details = container.querySelector<HTMLDetailsElement>('details[data-slot="group-prompt"]')!
  const wrapper = details.closest<HTMLElement>("[data-user-text-collapsed]")!
  expect(details.open).toBe(false)
  fireEvent.click(details.querySelector("summary")!)
  expect(details.open).toBe(true)
  Object.defineProperty(wrapper, "scrollHeight", { value: 1200 })
  act(() => callbacks.get(wrapper)?.())
  expect(wrapper.style.maxHeight).toBe("")
  expect(wrapper.style.overflow).toBe("")
  expect(wrapper.textContent).toContain(text)
})
