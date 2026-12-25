// @vitest-environment happy-dom

import { act, cleanup, render } from "@testing-library/react"
import { memo, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createScopedStoreContext, createStreamCoalescer } from "@/lib/kernel"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("createScopedStoreContext", () => {
  it("keeps action references stable while calling latest handlers, isolates slice subscribers, and preserves owned keys", () => {
    interface DemoState {
      readonly count: number
      readonly label: string
      readonly hoveredId: string | null
    }
    interface DemoActions {
      readonly readLabel: () => string
      readonly setHovered: (id: string | null) => void
    }

    const DemoScope = createScopedStoreContext<DemoState, DemoActions>("Demo")
    const seenActions: DemoActions[] = []
    const seenReadFns: Array<() => string> = []
    let labelRenders = 0
    let hoveredRenders = 0
    let actionOnlyRenders = 0

    const LabelChip = memo(function LabelChip() {
      labelRenders += 1
      const label = DemoScope.useSlice((s) => s.label)
      return <span data-testid="label">{label}</span>
    })

    const HoverChip = memo(function HoverChip() {
      hoveredRenders += 1
      const hoveredId = DemoScope.useSlice((s) => s.hoveredId)
      return <span data-testid="hovered">{hoveredId ?? "none"}</span>
    })

    const ActionConsumer = memo(function ActionConsumer() {
      actionOnlyRenders += 1
      const actions = DemoScope.useActions()
      seenActions.push(actions)
      seenReadFns.push(actions.readLabel)
      return null
    })

    let setLabelExternal!: (next: string) => void
    let setCountExternal!: (next: number) => void
    let actionsHandle!: DemoActions

    function Host() {
      const [label, setLabel] = useState("v1")
      const [count, setCount] = useState(0)
      setLabelExternal = setLabel
      setCountExternal = setCount
      const { store, actions } = DemoScope.useCreateScope<"hoveredId">(
        { count, label },
        (s) => ({
          readLabel: () => `${label}#${count}`,
          setHovered: (id) => s.patch({ hoveredId: id }),
        }),
        { hoveredId: null },
      )
      actionsHandle = actions
      return (
        <DemoScope.Provider store={store} actions={actions}>
          <LabelChip />
          <HoverChip />
          <ActionConsumer />
        </DemoScope.Provider>
      )
    }

    const view = render(<Host />)
    expect(view.getByTestId("label").textContent).toBe("v1")
    expect(view.getByTestId("hovered").textContent).toBe("none")
    expect(actionsHandle.readLabel()).toBe("v1#0")

    // Ephemeral owned-key update re-renders ONLY HoverChip, not Host or LabelChip or ActionConsumer.
    act(() => {
      actionsHandle.setHovered("row-7")
    })
    expect(view.getByTestId("hovered").textContent).toBe("row-7")
    expect(hoveredRenders).toBe(2)
    expect(labelRenders).toBe(1)
    expect(actionOnlyRenders).toBe(1)

    // Parent synced-state update preserves owned `hoveredId`, updates latest closure in stable action,
    // and triggers 0 renders on ActionConsumer or HoverChip.
    act(() => {
      setLabelExternal("v2")
      setCountExternal(3)
    })
    expect(view.getByTestId("label").textContent).toBe("v2")
    expect(view.getByTestId("hovered").textContent).toBe("row-7")
    expect(actionsHandle.readLabel()).toBe("v2#3")
    expect(labelRenders).toBe(2)
    expect(hoveredRenders).toBe(2)
    expect(actionOnlyRenders).toBe(1)
    expect(seenActions).toHaveLength(1)
    expect(seenReadFns).toHaveLength(1)
  })
})

describe("createStreamCoalescer", () => {
  it("flushes snapshots synchronously, coalesces deltas, throttles persistence, and clears timers on dispose", () => {
    vi.useFakeTimers()
    type Ev = { kind: "snap"; v: number } | { kind: "delta"; v: number }
    const batches: Array<readonly Ev[]> = []
    const persisted: number[] = []

    const coalescer = createStreamCoalescer<Ev, number>({
      batchMs: 32,
      persistDebounceMs: 500,
      isSnapshot: (e) => e.kind === "snap",
      onFlush: (events) => {
        batches.push(events)
        return events[events.length - 1]!.v
      },
      onPersist: (v) => persisted.push(v),
    })

    coalescer.push({ kind: "delta", v: 1 })
    coalescer.push({ kind: "snap", v: 10 })
    expect(batches).toEqual([[{ kind: "snap", v: 10 }]])
    expect(persisted).toEqual([])

    coalescer.push({ kind: "delta", v: 11 })
    coalescer.push({ kind: "delta", v: 12 })
    vi.advanceTimersByTime(32)
    expect(batches).toHaveLength(2)
    expect(batches[1]).toHaveLength(2)

    vi.advanceTimersByTime(500)
    expect(persisted).toEqual([12])

    coalescer.push({ kind: "delta", v: 99 })
    coalescer.dispose()
    vi.advanceTimersByTime(2_000)
    expect(batches).toHaveLength(2)
    expect(persisted).toEqual([12])
  })
})
