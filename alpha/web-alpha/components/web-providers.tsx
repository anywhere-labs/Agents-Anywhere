"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { usePathname, useRouter } from "next/navigation"
import { ThemeProvider, useTheme } from "next-themes"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { DesktopHostSync } from "@/components/desktop/desktop-host-sync"
import { HtmlLang, useI18n } from "@/components/i18n-provider"
import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WebContextMenuHost } from "@/components/ui/web-context-menu-host"
import { driveFileHref, driveHref, driveTransfersHref } from "@/lib/drive/paths"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { ChatProvider } from "@/lib/chat/chat-context"
import {
  DEFAULT_HOST_BRIDGE_THEME,
  normalizeWorkspaceProjectPatch,
  useHostEnv,
  useKernelPlugin,
  useWebKernel,
  WebKernelProvider,
  type HostNavigationTarget,
} from "@/lib/kernel"
import {
  BrowserHostPlugin,
  createBrowserHostServices,
  DEFAULT_BROWSER_CAPABILITIES,
  DEFAULT_DESKTOP_CAPABILITIES,
} from "@/lib/plugins/browser-host-plugin"
import { registerBuiltinWebSlots } from "@/lib/plugins/builtin-web-slots"
import { DesktopHostPlugin } from "@/lib/plugins/desktop-host-plugin"
import { AccountProvidersProvider } from "@/lib/state/account-providers-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { WorkbenchProvider } from "@/lib/state/workbench-provider"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

/** Mounts `DesktopHostPlugin` post-hydration from the kernel's unified `hostEnv` truth source (zero SSR mismatch). */
function DesktopHostPluginMount() {
  const { isDesktop } = useHostEnv()
  useKernelPlugin(DesktopHostPlugin, isDesktop)
  return null
}

function resolveBrowserHref(target: HostNavigationTarget): { href: string; replace?: boolean } | null {
  switch (target.kind) {
    case "drive": {
      if (target.ref) return { href: `/drive?ref=${encodeURIComponent(target.ref)}` }
      if (target.fileId) return { href: driveFileHref(target.path ?? "/", target.fileId) }
      if (target.tab === "transfers") return { href: driveTransfersHref(target.path ?? "/") }
      return { href: driveHref(target.path ?? "/") }
    }
    case "device": {
      const base = `/devices/${encodeURIComponent(target.deviceId)}`
      const qs = new URLSearchParams()
      if (target.tab) qs.set("tab", target.tab)
      if (target.section) qs.set("section", target.section)
      const suffix = qs.toString() ? `?${qs.toString()}` : ""
      return { href: `${base}${suffix}` }
    }
    case "session":
      return {
        href: `/sessions/${encodeURIComponent(target.deviceId)}/${encodeURIComponent(target.sessionId)}`,
      }
    case "new_session": {
      const qs = new URLSearchParams()
      if (target.deviceId) qs.set("deviceId", target.deviceId)
      if (target.agentId) qs.set("agentId", target.agentId)
      if (target.cwd) qs.set("cwd", target.cwd)
      const suffix = qs.toString() ? `?${qs.toString()}` : ""
      return { href: `/${suffix}` }
    }
    case "settings":
      return {
        href: target.section ? `/settings?section=${encodeURIComponent(target.section)}` : "/settings",
      }
    case "orches":
      return { href: "/orches" }
    case "help":
      return { href: target.slug ? `/help/${target.slug}` : "/help" }
    case "path":
      return { href: target.href, replace: target.replace }
    case "panel":
    case "back":
      return null
  }
}

/**
 * Mounts `BrowserHostPlugin` inside `WorkbenchProvider` so Browser & Electron Desktop hosts
 * expose the 6 uniform Host Capability Services (`ctx.hostHttp`, `ctx.hostRpc`, `ctx.hostUi`,
 * `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`) from frame 0.
 */
function BrowserHostPluginMount() {
  const kernel = useWebKernel()
  const { mode, isDesktop } = useHostEnv()
  const router = useRouter()
  const { resolvedTheme } = useTheme()
  const { locale } = useI18n()
  const {
    activeAccount,
    desktopState,
    devices,
    deviceProjectsMap,
    deviceTrusts,
    tunnelManager,
    getFreshAccessToken,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    updateDeviceAppearance,
  } = useWorkbench()

  const liveRef = useRef({
    activeAccount,
    devices,
    tunnelManager,
    getFreshAccessToken,
    router,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    updateDeviceAppearance,
  })
  liveRef.current = {
    activeAccount,
    devices,
    tunnelManager,
    getFreshAccessToken,
    router,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    updateDeviceAppearance,
  }

  const [handle] = useState(() =>
    createBrowserHostServices({
      mode,
      getServerUrl: () => liveRef.current.activeAccount?.serverUrl ?? null,
      getFreshAccessToken: () => liveRef.current.getFreshAccessToken(),
      getTunnelManager: () => liveRef.current.tunnelManager,
      getDeviceTarget: (deviceId) => {
        const dev = liveRef.current.devices.find((d) => d.id === deviceId)
        if (!dev) return null
        return { id: dev.id, mode_hint: dev.mode_hint, presence: dev.presence }
      },
      workspace: {
        refreshDeviceProjects: (deviceId) => liveRef.current.refreshDeviceProjects(deviceId),
        ensureDeviceProject: (deviceId, cwd, name) =>
          liveRef.current.ensureDeviceProject(deviceId, cwd, name),
        updateDeviceProject: (deviceId, projectId, patch) =>
          liveRef.current.updateDeviceProject(
            deviceId,
            projectId,
            normalizeWorkspaceProjectPatch(patch),
          ),
        reorderDeviceProject: (deviceId, projectId, prevId, nextId) =>
          liveRef.current.reorderDeviceProject(deviceId, projectId, prevId, nextId),
        deleteDeviceProject: (deviceId, projectId) =>
          liveRef.current.deleteDeviceProject(deviceId, projectId),
        reorderDeviceSession: (deviceId, sessionId, prevId, nextId) =>
          liveRef.current.reorderDeviceSession(deviceId, sessionId, prevId, nextId),
        setDeviceSessionHidden: (deviceId, sessionId, hidden, opts) =>
          liveRef.current.setDeviceSessionHidden(deviceId, sessionId, hidden, opts),
        updateDeviceAppearance: (deviceId, patch) =>
          liveRef.current.updateDeviceAppearance(deviceId, patch),
      },
      navigate: (target) => {
        if (target.kind === "back") {
          liveRef.current.router.back()
          return
        }
        const resolved = resolveBrowserHref(target)
        if (!resolved) return
        if (resolved.replace) liveRef.current.router.replace(resolved.href)
        else liveRef.current.router.push(resolved.href)
      },
    }),
  )

  const pluginConfig = useMemo(() => ({ handle }), [handle])
  useKernelPlugin(BrowserHostPlugin, true, pluginConfig)

  useIsomorphicLayoutEffect(() => {
    return kernel.host.bind(handle.bundle)
  }, [handle, kernel])

  useIsomorphicLayoutEffect(() => {
    handle.setTunnelManager(tunnelManager)
  }, [handle, tunnelManager])

  useIsomorphicLayoutEffect(() => {
    const pairedDeviceIds = new Set(Object.keys(deviceTrusts))
    const localDeviceId =
      desktopState?.status?.device_id ?? desktopState?.localConnection?.deviceId ?? null
    handle.patchMirror({
      hostMode: mode,
      accountId: activeAccount?.accountId ?? null,
      userId: activeAccount?.user.id ?? null,
      localDeviceId,
      devices,
      deviceProjectsMap,
      pairedDeviceIds,
      theme: {
        ...DEFAULT_HOST_BRIDGE_THEME,
        scheme: resolvedTheme === "light" ? "light" : "dark",
      },
      locale,
    })
    handle.setCapabilities(isDesktop ? DEFAULT_DESKTOP_CAPABILITIES : DEFAULT_BROWSER_CAPABILITIES)
  }, [
    activeAccount,
    desktopState,
    deviceProjectsMap,
    deviceTrusts,
    devices,
    handle,
    isDesktop,
    locale,
    mode,
    resolvedTheme,
  ])

  return null
}

function ChatProviderMount({ children }: { children: ReactNode }) {
  const { controlClient, activeAccount } = useWorkbench()
  return (
    <ChatProvider
      transport={controlClient}
      userId={activeAccount?.user.id ?? null}
      accountId={activeAccount?.accountId ?? null}
    >
      {children}
    </ChatProvider>
  )
}

export function WebProviders({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            staleTime: 15_000,
          },
        },
      }),
  )

  // Allow local `/embed` browser preview inside `next dev` without spinning up the full web WorkbenchProvider.
  if (pathname === "/embed" || pathname?.startsWith("/embed/")) {
    return <MobileEmbedProviders>{children}</MobileEmbedProviders>
  }

  return (
    <WebKernelProvider mode="web" registerStaticSlots={registerBuiltinWebSlots}>
      <DesktopHostPluginMount />
      <ThemeProvider
        attribute="class"
        defaultTheme="dark"
        enableSystem
        disableTransitionOnChange
      >
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <WorkbenchProvider>
              <BrowserHostPluginMount />
              <ChatProviderMount>
                <DriveTransfersProvider>
                  <AccountProvidersProvider>
                    <HtmlLang />
                    <DesktopHostSync />
                    {children}
                    <WebContextMenuHost />
                    <Toaster position="bottom-right" />
                  </AccountProvidersProvider>
                </DriveTransfersProvider>
              </ChatProviderMount>
            </WorkbenchProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </WebKernelProvider>
  )
}
