// @vitest-environment happy-dom

/**
 * Interactive React 19 DOM regression suite for Phase 0 Web Kernel P0 fixes:
 *   #1 `useStore` selector/store cache invalidation & `shallowEqual` render stability
 *   #2 `HostEnvironmentService` Electron Desktop auto-sync, `WebKernelProvider` StrictMode-safe
 *      unmount disposal, and `useKernelPlugin` in-place `fiber.update(config)` hot-config updates
 *   #4 `SidePanel` registry-scoped `panelStatusCapsuleClass` & `SlotErrorBoundary` recovery on
 *      same-id re-registration (`entry.seq`)
 */

import { act, StrictMode, useState, type ReactNode } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Context } from "cordis"
import { SparklesIcon } from "lucide-react"

import { panelStatusCapsuleClass, SidePanel, type PanelTabSpec } from "@/components/conversation/side-panel"
import { useSidePanelSession } from "@/components/conversation/side-panel-context"
import {
  ObservableStore,
  shallowEqual,
  SingleSlot,
  Slot,
  SlotRegistry,
  SlotRegistryContext,
  useHostEnv,
  useKernelPlugin,
  useStore,
  useWebKernel,
  WebKernelProvider,
  type SlotDefinition,
  type WebKernel,
} from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"

declare module "@/lib/kernel/slots/types" {
  interface SlotMap {
    "react.test.single": SlotDefinition<"single">
    "react.test.list": SlotDefinition<"list">
  }
}

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function flushMicrotasksAndTimers(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

function mountInContainer(node: ReactNode) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(node)
  })
  return {
    container,
    rerender(next: ReactNode) {
      act(() => {
        root.render(next)
      })
    },
    unmount() {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

afterEach(() => {
  delete (window as unknown as { aaDesktop?: unknown }).aaDesktop
  document.body.innerHTML = ""
})

describe("Phase 0 #1: useStore selector/store cache invalidation & shallowEqual stability", () => {
  it("re-evaluates immediately when inline selector closure or store instance changes without store mutation", () => {
    interface DevicesState {
      devices: Record<string, string>
      unrelated: number
    }
    const storeA = new ObservableStore<DevicesState>({
      devices: { A: "Alpha", B: "Bravo" },
      unrelated: 0,
    })
    const storeB = new ObservableStore<DevicesState>({
      devices: { A: "Other-Alpha", B: "Other-Bravo" },
      unrelated: 0,
    })

    function DeviceLabel({ store, deviceId }: { store: ObservableStore<DevicesState>; deviceId: string }) {
      const name = useStore(store, (s) => s.devices[deviceId] ?? "none")
      return <span data-testid="label">{name}</span>
    }

    const view = mountInContainer(<DeviceLabel store={storeA} deviceId="A" />)
    expect(view.container.textContent).toBe("Alpha")

    // Prop changes selector closure on the SAME store while store state has NOT mutated:
    view.rerender(<DeviceLabel store={storeA} deviceId="B" />)
    expect(view.container.textContent).toBe("Bravo")

    // Switching to a different store instance immediately reads the new store's slice:
    view.rerender(<DeviceLabel store={storeB} deviceId="B" />)
    expect(view.container.textContent).toBe("Other-Bravo")

    view.unmount()
  })

  it("avoids infinite loops with derived object selectors + shallowEqual and skips re-renders on unrelated updates", () => {
    const store = new ObservableStore({ count: 1, tag: "a", unrelated: 0 })
    let renders = 0

    function CounterSlice() {
      renders += 1
      const slice = useStore(store, (s) => ({ count: s.count, tag: s.tag }), shallowEqual)
      return <span>{`${slice.tag}:${slice.count}`}</span>
    }

    const view = mountInContainer(<CounterSlice />)
    expect(view.container.textContent).toBe("a:1")
    const afterMountRenders = renders

    // Unrelated field mutation must not trigger a re-render.
    act(() => {
      store.patch({ unrelated: 1 })
      store.patch({ unrelated: 2 })
    })
    expect(renders).toBe(afterMountRenders)

    // Relevant field mutation updates cleanly.
    act(() => {
      store.patch({ count: 2 })
    })
    expect(view.container.textContent).toBe("a:2")
    expect(renders).toBe(afterMountRenders + 1)

    view.unmount()
  })
})

describe("Phase 0 #2: HostEnvironmentService desktop sync, WebKernelProvider disposal, and useKernelPlugin hot update", () => {
  it("detects window.aaDesktop post-hydration on WebKernelProvider(mode='web') and disposes root Fiber on genuine unmount (StrictMode-safe)", async () => {
    const fakeBridge = { platform: "darwin", version: "3.0.1-alpha" }
    ;(window as unknown as { aaDesktop?: unknown }).aaDesktop = fakeBridge

    let capturedKernel: WebKernel | null = null
    let pluginSawHostEnv: { mode: string; isDesktop: boolean; bridgeMatches: boolean } | null = null
    let pluginDisposed = false

    function HostEnvReaderPlugin(ctx: Context) {
      pluginSawHostEnv = {
        mode: ctx.hostEnv.mode,
        isDesktop: ctx.hostEnv.isDesktop,
        bridgeMatches: ctx.hostEnv.desktopBridge === fakeBridge,
      }
      ctx.effect(() => () => {
        pluginDisposed = true
      })
    }
    HostEnvReaderPlugin.inject = ["hostEnv"] as const

    function Inspector() {
      const kernel = useWebKernel()
      const env = useHostEnv()
      capturedKernel = kernel
      useKernelPlugin(HostEnvReaderPlugin, env.isDesktop)
      return (
        <div data-mode={env.mode} data-desktop={String(env.isDesktop)}>
          {env.desktopBridge === fakeBridge ? "bridge-ok" : "no-bridge"}
        </div>
      )
    }

    const view = mountInContainer(
      <StrictMode>
        <WebKernelProvider mode="web">
          <Inspector />
        </WebKernelProvider>
      </StrictMode>,
    )

    await flushMicrotasksAndTimers(30)

    expect(capturedKernel).not.toBeNull()
    expect(capturedKernel!.ctx.fiber.isLive).toBe(true)
    expect(capturedKernel!.ctx.get("hostEnv")?.mode).toBe("desktop")
    expect(capturedKernel!.ctx.get("hostEnv")?.isDesktop).toBe(true)
    expect(capturedKernel!.ctx.get("hostEnv")?.desktopBridge).toBe(fakeBridge)
    expect(pluginSawHostEnv).toEqual({ mode: "desktop", isDesktop: true, bridgeMatches: true })
    expect(pluginDisposed).toBe(false)
    expect(view.container.textContent).toBe("bridge-ok")

    // Genuine unmount must dispose the root Cordis Fiber and every child service/plugin cleanly.
    view.unmount()
    await flushMicrotasksAndTimers(30)
    expect(capturedKernel!.ctx.fiber.isLive).toBe(false)
    expect(capturedKernel!.ctx.get("hostEnv")).toBeUndefined()
    expect(pluginDisposed).toBe(true)
  })

  it("updates plugin config via Cordis fiber.update() without tearing down Slot React state on inline config objects", async () => {
    interface BannerConfig {
      readonly label: string
    }

    let mountCount = 0
    let updateCount = 0

    function ConfigurableSlotPlugin(ctx: Context, initialConfig: BannerConfig) {
      mountCount += 1
      const cfgStore = new ObservableStore<BannerConfig>(initialConfig)

      ctx.on("internal/update", (next: BannerConfig) => {
        updateCount += 1
        cfgStore.setState(next)
      })

      function StatefulBanner() {
        const label = useStore(cfgStore, (s) => s.label)
        const [clicks, setClicks] = useState(0)
        return (
          <button type="button" onClick={() => setClicks((c) => c + 1)}>
            {`${label}#${clicks}`}
          </button>
        )
      }

      ctx.slots.register({ name: "react.test.single", id: "banner", priority: 10 }, StatefulBanner)
    }
    ConfigurableSlotPlugin.inject = ["slots"] as const

    function Harness({ label, active = true }: { label: string; active?: boolean }) {
      // Deliberately pass a fresh inline object literal on every render!
      useKernelPlugin(ConfigurableSlotPlugin, active, { label })
      return <SingleSlot name="react.test.single" fallback={<span>empty</span>} />
    }

    const view = mountInContainer(
      <WebKernelProvider mode="web">
        <Harness label="v1" />
      </WebKernelProvider>,
    )
    await flushMicrotasksAndTimers(30)

    const button = view.container.querySelector("button")
    expect(button?.textContent).toBe("v1#0")
    expect(mountCount).toBe(1)
    expect(updateCount).toBe(0)

    // Mutate local React state inside the Slot component.
    act(() => {
      button!.click()
    })
    expect(view.container.querySelector("button")?.textContent).toBe("v1#1")

    // Re-render with a fresh inline object having identical shallow values -> zero update/teardown.
    view.rerender(
      <WebKernelProvider mode="web">
        <Harness label="v1" />
      </WebKernelProvider>,
    )
    await flushMicrotasksAndTimers(20)
    expect(mountCount).toBe(1)
    expect(updateCount).toBe(0)
    expect(view.container.querySelector("button")?.textContent).toBe("v1#1")

    // Re-render with a changed config value -> in-place fiber.update(), local click state preserved!
    view.rerender(
      <WebKernelProvider mode="web">
        <Harness label="v2" />
      </WebKernelProvider>,
    )
    await flushMicrotasksAndTimers(20)
    expect(mountCount).toBe(1)
    expect(updateCount).toBe(1)
    expect(view.container.querySelector("button")?.textContent).toBe("v2#1")

    // Deactivating plugin retracts the slot cleanly.
    view.rerender(
      <WebKernelProvider mode="web">
        <Harness label="v2" active={false} />
      </WebKernelProvider>,
    )
    await flushMicrotasksAndTimers(20)
    expect(view.container.textContent).toBe("empty")

    view.unmount()
    await flushMicrotasksAndTimers(20)
  })
})

describe("Phase 0 #4: SidePanel registry isolation & SlotErrorBoundary same-id recovery", () => {
  it("resolves panelStatusCapsuleClass from the active SlotRegistry without bypassing to global singleton", () => {
    const customRegistry = new SlotRegistry()
    registerBuiltinSidePanelSlots(customRegistry)
    let observedPropKeys: string[] = []
    function CustomFilesSlotView(props: { tab: PanelTabSpec; active: boolean }) {
      observedPropKeys = Object.keys(props).sort()
      const session = useSidePanelSession()
      return <div>{`custom-files:${session.sessionId}:${session.cwd ?? ""}`}</div>
    }

    customRegistry.register(
      {
        name: "sidepanel.view",
        key: "files",
        priority: 1,
        meta: {
          icon: SparklesIcon,
          labelKey: "panel.files",
          capsuleTopClass: "top-24",
        },
      },
      CustomFilesSlotView,
    )

    // Passing customRegistry observes the overridden metadata; default fallback stays untouched.
    expect(panelStatusCapsuleClass("files", customRegistry)).toBe("top-24")
    expect(panelStatusCapsuleClass("files")).toBe("top-12")

    // SidePanel itself renders ScopedStatusCapsule with the local provider's capsuleTopClass,
    // provides SidePanelSessionContext, and passes only the 5 slim tab-level fields.
    const tabs: PanelTabSpec[] = [{ id: "tab:files", kind: "files" }]
    const view = mountInContainer(
      <SlotRegistryContext.Provider value={customRegistry}>
        <SidePanel
          tunnelManager={null}
          device={null}
          sessionId="sess-1"
          cwd="/workspace/demo"
          messages={[]}
          control={null}
          tabs={tabs}
          activeId="tab:files"
          onActivate={() => {}}
          onCloseTab={() => {}}
          onNewTab={() => {}}
          onOpenView={() => {}}
          onOpenPath={() => {}}
          onOpenSubagent={() => {}}
          onTerminal={() => {}}
          onClose={() => {}}
        />
      </SlotRegistryContext.Provider>,
    )
    expect(view.container.innerHTML).toContain("custom-files:sess-1:/workspace/demo")
    expect(observedPropKeys).toEqual([
      "active",
      "activeFileEditVersion",
      "browserReloadNonce",
      "tab",
      "tabReloadNonce",
    ])
    view.unmount()
  })

  it("recovers SlotErrorBoundary when a crashed slot entry is re-registered under the same id (new entry.seq)", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const registry = new SlotRegistry()

    function BrokenEntry(): ReactNode {
      throw new Error("slot boom")
    }
    function HealthyEntry(): ReactNode {
      return <span data-ok="true">recovered</span>
    }

    const disposeBroken = registry.register(
      { name: "react.test.list", id: "same-id", order: 1 },
      BrokenEntry,
    )

    const view = mountInContainer(
      <SlotRegistryContext.Provider value={registry}>
        <Slot name="react.test.list" errorFallback={<span>crashed</span>} />
      </SlotRegistryContext.Provider>,
    )
    expect(view.container.textContent).toBe("crashed")

    // Unregister crashed entry and re-register under the EXACT SAME `id` (producing a new `entry.seq`).
    act(() => {
      disposeBroken()
      registry.register({ name: "react.test.list", id: "same-id", order: 1 }, HealthyEntry)
    })

    expect(view.container.textContent).toBe("recovered")
    view.unmount()
    errSpy.mockRestore()
  })

  it("supports interactive @testing-library/react render + fireEvent on happy-dom with ObservableStore", () => {
    const store = new ObservableStore({ count: 0 })
    function Counter() {
      const count = useStore(store, (s) => s.count)
      return (
        <button type="button" onClick={() => store.setState((s) => ({ count: s.count + 1 }))}>
          clicks:{count}
        </button>
      )
    }

    render(<Counter />)
    const button = screen.getByRole("button")
    expect(button.textContent).toBe("clicks:0")
    fireEvent.click(button)
    expect(button.textContent).toBe("clicks:1")
    cleanup()
  })
})
