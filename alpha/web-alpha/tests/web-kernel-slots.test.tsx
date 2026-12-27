import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { Context } from "cordis"

import {
  ChainSlot,
  createWebKernel,
  KeyedSlot,
  ObservableStore,
  shallowEqual,
  SingleSlot,
  Slot,
  SlotRegistry,
  SlotRegistryContext,
  type SlotDefinition,
} from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import { registerBuiltinWebSlots } from "@/lib/plugins/builtin-web-slots"
import { DesktopHostPlugin } from "@/lib/plugins/desktop-host-plugin"
import { MobileEmbedHostPlugin } from "@/lib/plugins/mobile-embed-host-plugin"

declare module "@/lib/kernel/slots/types" {
  interface SlotMap {
    "test.single": SlotDefinition<"single", { label: string }>
    "test.list": SlotDefinition<"list", { prefix: string }, { group: string }>
    "test.keyed": SlotDefinition<"keyed", { value: number }, { icon: string }, "a" | "b">
    "test.chain": SlotDefinition<"chain", { tool: string }, Record<string, never>, string, string>
  }
}

describe("ObservableStore", () => {
  it("notifies listeners only on actual changes, supports patch(), and isolates throwing listeners", () => {
    const store = new ObservableStore({ count: 0, label: "init" })
    const seen: number[] = []
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    store.subscribe(() => {
      throw new Error("listener boom")
    })
    const unsub = store.subscribe(() => {
      seen.push(store.getSnapshot().count)
    })

    // No-op patch does not emit
    store.patch({ count: 0 })
    expect(seen).toEqual([])

    store.patch({ count: 1 })
    expect(seen).toEqual([1])
    expect(store.getSnapshot()).toEqual({ count: 1, label: "init" })

    unsub()
    store.setState((prev) => ({ ...prev, count: 2 }))
    expect(seen).toEqual([1])
    expect(store.getSnapshot().count).toBe(2)

    expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" })).toBe(true)
    expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "y" })).toBe(false)
    errSpy.mockRestore()
  })
})

describe("SlotRegistry & Cordis SlotRegistryService", () => {
  it("resolves single (priority), list (order + id shadowing + meta), keyed, and chain slots deterministically", () => {
    const registry = new SlotRegistry()

    // single: lower priority wins
    const DefaultSingle = ({ label }: { label: string }) => <span>default:{label}</span>
    const OverrideSingle = ({ label }: { label: string }) => <span>override:{label}</span>
    registry.register({ name: "test.single", id: "default", priority: 100 }, DefaultSingle)
    const disposeOverride = registry.register(
      { name: "test.single", id: "custom", priority: 10 },
      OverrideSingle,
    )
    expect(registry.getSingle("test.single")?.id).toBe("custom")
    expect(
      renderToStaticMarkup(
        <SlotRegistryContext.Provider value={registry}>
          <SingleSlot name="test.single" props={{ label: "hi" }} />
        </SlotRegistryContext.Provider>,
      ),
    ).toBe("<span>override:hi</span>")

    disposeOverride()
    expect(registry.getSingle("test.single")?.id).toBe("default")

    // list: order sorting + same-id shadowing + typed meta
    const ItemA = ({ prefix }: { prefix: string }) => <li>{prefix}:A</li>
    const ItemB = ({ prefix }: { prefix: string }) => <li>{prefix}:B</li>
    const ItemBShadow = ({ prefix }: { prefix: string }) => <li>{prefix}:B2</li>
    registry.register({ name: "test.list", id: "b", order: 20, meta: { group: "g1" } }, ItemB)
    registry.register({ name: "test.list", id: "a", order: 10, meta: { group: "g1" } }, ItemA)
    registry.register(
      { name: "test.list", id: "b", order: 20, priority: 5, meta: { group: "g2" } },
      ItemBShadow,
    )

    const entries = registry.getEntries("test.list")
    expect(entries.map((e) => [e.id, e.meta.group])).toEqual([
      ["a", "g1"],
      ["b", "g2"],
    ])
    expect(
      renderToStaticMarkup(
        <SlotRegistryContext.Provider value={registry}>
          <ul>
            <Slot name="test.list" props={{ prefix: "p" }} />
          </ul>
        </SlotRegistryContext.Provider>,
      ),
    ).toBe("<ul><li>p:A</li><li>p:B2</li></ul>")

    // keyed: dispatches by entryKey and falls back cleanly
    const KeyA = ({ value }: { value: number }) => <div>keyA:{value}</div>
    registry.register({ name: "test.keyed", key: "a", meta: { icon: "star" } }, KeyA)
    expect(registry.getKeyed("test.keyed", "a")?.meta.icon).toBe("star")
    expect(
      renderToStaticMarkup(
        <SlotRegistryContext.Provider value={registry}>
          <KeyedSlot name="test.keyed" entryKey="a" props={{ value: 42 }} fallback={<div>none</div>} />
          <KeyedSlot name="test.keyed" entryKey="b" props={{ value: 42 }} fallback={<div>none</div>} />
        </SlotRegistryContext.Provider>,
      ),
    ).toBe("<div>keyA:42</div><div>none</div>")

    // chain: priority-ordered pure match(props) with matched payload passed into component
    const MatchImg = ({ matched }: { tool: string; matched: string }) => <b>img:{matched}</b>
    const MatchAny = ({ matched }: { tool: string; matched: string }) => <i>any:{matched}</i>
    registry.register(
      {
        name: "test.chain",
        id: "generic",
        priority: 100,
        match: ({ tool }) => (tool.startsWith("fs_") ? tool : null),
      },
      MatchAny,
    )
    registry.register(
      {
        name: "test.chain",
        id: "image",
        priority: 10,
        match: ({ tool }) => (tool === "fs_read_image" ? "png" : null),
      },
      MatchImg,
    )
    expect(
      renderToStaticMarkup(
        <SlotRegistryContext.Provider value={registry}>
          <ChainSlot name="test.chain" props={{ tool: "fs_read_image" }} fallback={<span>fb</span>} />
          <ChainSlot name="test.chain" props={{ tool: "fs_read_file" }} fallback={<span>fb</span>} />
          <ChainSlot name="test.chain" props={{ tool: "bash" }} fallback={<span>fb</span>} />
        </SlotRegistryContext.Provider>,
      ),
    ).toBe("<b>img:png</b><i>any:fs_read_file</i><span>fb</span>")
  })

  it("automatically retracts slot registrations when a Cordis plugin Fiber disposes", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    const FeatureA = ({ prefix }: { prefix: string }) => <span>{prefix}-feature-a</span>
    const FeaturePlugin = (ctx: Context) => {
      ctx.slots.register({ name: "test.list", id: "feat-a", order: 1, meta: { group: "x" } }, FeatureA)
    }
    FeaturePlugin.inject = ["slots"] as const

    const notifications: number[] = []
    kernel.slots.subscribe("test.list", () => {
      notifications.push(kernel.slots.getEntries("test.list").length)
    })

    const mounted = await kernel.usePlugin(FeaturePlugin)
    expect(kernel.slots.getEntries("test.list").map((e) => e.id)).toEqual(["feat-a"])
    expect(notifications).toEqual([1])

    // Disposing the plugin Fiber automatically removes the registered slot and notifies subscribers!
    await mounted.dispose()
    expect(kernel.slots.getEntries("test.list")).toEqual([])
    expect(notifications).toEqual([1, 0])

    await kernel.dispose()
  })

  it("mounts built-in SidePanel/Sidebar slots, DesktopHostPlugin (with clean Fiber retraction), and MobileEmbedHostPlugin toolbar override", async () => {
    const webKernel = createWebKernel({
      mode: "desktop",
      registerStaticSlots: registerBuiltinWebSlots,
    })
    await webKernel.ready

    // Built-in sidepanel views registered with metadata & NewTab launch order
    const panelViews = webKernel.slots.getEntries("sidepanel.view")
    expect(panelViews.map((v) => v.key)).toEqual([
      "blank",
      "files",
      "diff",
      "terminal",
      "browser",
      "file",
      "subagent",
    ])
    expect(panelViews.filter((v) => v.meta.showInNewTab).map((v) => v.key)).toEqual([
      "files",
      "diff",
      "terminal",
      "browser",
    ])
    expect(webKernel.slots.getKeyed("sidepanel.view", "file")?.meta.capsuleTopClass).toBe("top-[3.25rem]")
    expect(webKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe("default-web")

    // Built-in left sidebar drill panes (with declarative route matching & availability)
    const drillPanes = webKernel.slots.getEntries("sidebar.drill.pane")
    expect(drillPanes.map((p) => p.key)).toEqual(["admin", "device", "groups"])
    const baseRouteCtx = {
      pathname: "/",
      prevTarget: null,
      groupsDrill: false,
      isAdmin: true,
      onAdminRoute: false,
      devices: [],
      isIsolatedDrill: () => false,
    }
    const matchDrill = (overrides: Partial<typeof baseRouteCtx>) => {
      const ctx = { ...baseRouteCtx, ...overrides }
      for (const pane of drillPanes) {
        const hit = pane.meta.matchRoute(ctx)
        if (hit) return hit
      }
      return null
    }
    expect(matchDrill({ pathname: "/admin/users", onAdminRoute: true })).toEqual({ kind: "admin" })
    expect(matchDrill({ pathname: "/sessions/dev-enc/s1" })).toEqual({ kind: "device", id: "dev-enc" })
    expect(matchDrill({ pathname: "/groups/demo" })).toBeNull()
    expect(matchDrill({ pathname: "/groups/demo", groupsDrill: true })).toEqual({ kind: "groups" })
    expect(matchDrill({ pathname: "/", groupsDrill: true })).toBeNull()
    expect(matchDrill({ pathname: "/" })).toBeNull()

    // Built-in left sidebar top-nav open slot (list rows render directly without row-level slots)
    expect(webKernel.slots.getEntries("sidebar.nav.top").map((e) => e.id)).toEqual([
      "new-conversation",
      "orches",
      "drive",
      "mobile-connect",
    ])

    // DesktopHostPlugin mounts all Desktop overlays, settings groups/rows, and sidebar footer items
    expect(webKernel.slots.getEntries("shell.overlays")).toHaveLength(0)
    const desktopHandle = await webKernel.usePlugin(DesktopHostPlugin)
    expect(webKernel.slots.getEntries("shell.overlays").map((e) => e.id)).toEqual([
      "desktop.enrollment",
      "desktop.sas-approval",
      "desktop.add-lan-device",
    ])
    expect(webKernel.slots.getEntries("settings.general.appearance.rows").map((e) => e.id)).toEqual([
      "desktop.sidebar-translucency",
      "group-sidebar",
    ])
    expect(webKernel.slots.getEntries("settings.general.groups").map((e) => e.id)).toEqual([
      "desktop.startup",
      "desktop.service-proxy",
    ])
    expect(webKernel.slots.getEntries("settings.advanced.interface.rows").map((e) => e.id)).toEqual([
      "desktop.onboarding-replay",
    ])
    expect(webKernel.slots.getEntries("settings.advanced.reset.rows").map((e) => e.id)).toEqual([
      "desktop.factory-reset",
    ])
    expect(webKernel.slots.getEntries("sidebar.footer.indicator").map((e) => e.id)).toEqual([
      "desktop.update-indicator",
    ])
    expect(webKernel.slots.getEntries("sidebar.footer.offline.banner").map((e) => e.id)).toEqual([
      "desktop.continue-on-mobile",
    ])
    expect(webKernel.slots.getEntries("sidebar.footer.offline.actions").map((e) => e.id)).toEqual([
      "desktop.lan-qr",
    ])

    // Disposing DesktopHostPlugin atomically retracts every Desktop UI contribution
    await desktopHandle.dispose()
    expect(webKernel.slots.getEntries("shell.overlays")).toHaveLength(0)
    expect(webKernel.slots.getEntries("settings.general.groups")).toHaveLength(0)
    expect(webKernel.slots.getEntries("sidebar.footer.indicator")).toHaveLength(0)
    await webKernel.dispose()

    // MobileEmbedHostPlugin overrides sidepanel.toolbar.actions by priority (10 < 100)
    const mobileKernel = createWebKernel({
      mode: "mobile-embed",
      registerStaticSlots: registerBuiltinSidePanelSlots,
    })
    await mobileKernel.ready
    expect(mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe("default-web")
    const mobileHandle = await mobileKernel.usePlugin(MobileEmbedHostPlugin)
    expect(mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe("mobile-embed-toolbar")
    await mobileHandle.dispose()
    expect(mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe("default-web")
    await mobileKernel.dispose()
  })
})
