"use client"

// Single static entry point for `AA_MOBILE_EMBED=1` (`ios-v3` `aa-app://app/` & `android-v3` `WebViewAssetLoader`).
// Responds to `aa.native/3` `chrome.route` messages to switch between the 4 lazy-loaded views
// (`chat`, `panel`, `device`, `drive`) with zero white flash and zero full-page reloads.

import dynamic from "next/dynamic"
import { useEffect, useState, useSyncExternalStore } from "react"
import { LoaderCircleIcon, MoonIcon, SunIcon } from "lucide-react"

import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { Button } from "@/components/ui/button"
import { detectBridgeTransport } from "@/lib/mobile-embed/bridge"
import type { BridgeRouteKind } from "@/lib/mobile-embed/protocol"
import type { MockHarnessController } from "@/lib/mobile-embed/mock-harness"

function EmbedViewFallback() {
  return (
    <div
      className="aa-mobile-embed-root flex min-h-56 items-center justify-center p-6 text-muted-foreground"
      style={{ paddingTop: "calc(var(--aa-inset-top, 0px) + 3rem)" }}
    >
      <LoaderCircleIcon className="size-5 animate-spin" />
    </div>
  )
}

const loadEmbedChatView = () => import("@/components/mobile-embed/embed-chat-view")
const loadEmbedPanelView = () => import("@/components/mobile-embed/embed-panel-view")
const loadEmbedDeviceView = () => import("@/components/mobile-embed/embed-device-view")
const loadEmbedDeviceSettingsView = () => import("@/components/mobile-embed/embed-device-settings-view")
const loadEmbedDriveView = () => import("@/components/mobile-embed/embed-drive-view")
const loadEmbedOrchesView = () => import("@/components/mobile-embed/embed-orches-view")
const loadEmbedProvidersView = () => import("@/components/mobile-embed/embed-providers-view")

// Eagerly warm all 7 local `aa-app://` view chunks in the background as soon as the runtime boots,
// eliminating lazy chunk waterfalls and blank frames when opening conversations, panel sheets, or settings subpages.
if (typeof window !== "undefined") {
  void loadEmbedChatView()
  void loadEmbedPanelView()
  void loadEmbedDeviceView()
  void loadEmbedDeviceSettingsView()
  void loadEmbedDriveView()
  void loadEmbedOrchesView()
  void loadEmbedProvidersView()
}

const EmbedChatView = dynamic(loadEmbedChatView, { ssr: false, loading: EmbedViewFallback })
const EmbedPanelView = dynamic(loadEmbedPanelView, { ssr: false, loading: EmbedViewFallback })
const EmbedDeviceView = dynamic(loadEmbedDeviceView, { ssr: false, loading: EmbedViewFallback })
const EmbedDeviceSettingsView = dynamic(loadEmbedDeviceSettingsView, { ssr: false, loading: EmbedViewFallback })
const EmbedDriveView = dynamic(loadEmbedDriveView, { ssr: false, loading: EmbedViewFallback })
const EmbedOrchesView = dynamic(loadEmbedOrchesView, { ssr: false, loading: EmbedViewFallback })
const EmbedProvidersView = dynamic(loadEmbedProvidersView, { ssr: false, loading: EmbedViewFallback })

const ROUTE_KINDS: readonly BridgeRouteKind[] = [
  "chat",
  "panel",
  "device",
  "device_settings",
  "drive",
  "orches",
  "providers",
]

function parseMockQuery(): { enabled: boolean; kind: BridgeRouteKind; scheme: "light" | "dark" } {
  if (typeof window === "undefined") return { enabled: false, kind: "chat", scheme: "dark" }
  const transport = detectBridgeTransport(window)
  if (transport === "ios" || transport === "android-webmsg" || transport === "android-jsi") {
    return { enabled: false, kind: "chat", scheme: "dark" }
  }
  const params = new URLSearchParams(window.location.search)
  const mock = params.get("mock")
  if (!mock) return { enabled: false, kind: "chat", scheme: "dark" }
  const kind = (ROUTE_KINDS as readonly string[]).includes(mock)
    ? (mock as BridgeRouteKind)
    : "chat"
  const scheme = params.get("scheme") === "light" ? "light" : "dark"
  return { enabled: true, kind, scheme }
}

function MockHarnessChrome({ controller }: { controller: MockHarnessController }) {
  const snap = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState
  )
  return (
    <>
      <header
        data-mock-chrome="true"
        className="fixed inset-x-0 top-0 z-50 flex h-12 items-center gap-1.5 border-b border-border bg-background/85 px-2 backdrop-blur-md"
      >
        <div className="flex shrink-0 items-center gap-0.5" role="tablist" aria-label="Mock views">
          {ROUTE_KINDS.map((kind) => (
            <Button
              key={kind}
              type="button"
              size="xs"
              variant={snap.route.kind === kind ? "default" : "ghost"}
              onClick={() => controller.navigate(kind)}
            >
              {kind}
            </Button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-1 overflow-x-auto">
          {snap.chromeActions.length > 0 ? (
            snap.chromeActions.map((act) => (
              <Button
                key={act.id}
                type="button"
                size="xs"
                variant="outline"
                disabled={act.disabled}
                className="shrink-0"
                onClick={() => controller.triggerAction(act.id)}
              >
                {act.label}
              </Button>
            ))
          ) : (
            <span className="truncate text-xs font-medium text-muted-foreground">
              {snap.chromeTitle}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Toggle theme"
          className="shrink-0"
          onClick={() => controller.setScheme(snap.scheme === "dark" ? "light" : "dark")}
        >
          {snap.scheme === "dark" ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
        </Button>
      </header>
      {snap.lastToast && (
        <div
          role="status"
          data-mock-toast="true"
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full bg-popover px-4 py-1.5 text-xs text-popover-foreground shadow-md ring-1 ring-border"
        >
          {snap.lastToast.message}
        </div>
      )}
    </>
  )
}

export default function MobileEmbedPage() {
  const { bridge, route } = useMobileEmbed()
  const [mockController, setMockController] = useState<MockHarnessController | null>(null)

  // Dynamically load the mock harness ONLY when `?mock=` is requested in a standalone browser.
  useEffect(() => {
    const parsed = parseMockQuery()
    if (!parsed.enabled) return
    let active = true
    let ctrl: MockHarnessController | null = null
    void import("@/lib/mobile-embed/mock-harness").then(({ attachMockNativeHarness }) => {
      if (!active) return
      ctrl = attachMockNativeHarness(bridge, parsed.kind, parsed.scheme)
      setMockController(ctrl)
    })
    return () => {
      active = false
      ctrl?.dispose()
      setMockController(null)
    }
  }, [bridge])

  let content: React.ReactNode = null
  if (route?.kind === "chat") {
    content = <EmbedChatView route={route} />
  } else if (route?.kind === "panel") {
    content = <EmbedPanelView route={route} />
  } else if (route?.kind === "device") {
    content = <EmbedDeviceView route={route} />
  } else if (route?.kind === "device_settings") {
    content = <EmbedDeviceSettingsView route={route} />
  } else if (route?.kind === "drive") {
    content = <EmbedDriveView route={route} />
  } else if (route?.kind === "orches") {
    content = <EmbedOrchesView route={route} />
  } else if (route?.kind === "providers") {
    content = <EmbedProvidersView route={route} />
  } else {
    content = <EmbedViewFallback />
  }

  return (
    <>
      {mockController && <MockHarnessChrome controller={mockController} />}
      {content}
    </>
  )
}
