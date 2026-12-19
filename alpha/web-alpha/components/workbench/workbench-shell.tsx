"use client"

// The workbench frame, mounted once for every workbench page (app/(workbench)/layout.tsx):
//   - Local-First on Desktop (`isDesktopApp()`): works offline with zero account; never forces `/sign-in`.
//   - Left sidebar (folds away with ⌘B, dragged to resize) with symmetric drill-down between Classic and Orches modes.
//   - ⌘J navigates to `/orches` (and returns to the previous route when pressed again, spec §6.2).
//   - Global Desktop SAS pairing approval modal (`<SasApprovalDialog />`) plus command palette, shortcuts, settings,
//     device registration, and cross-device SAS pairing dialog.

import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { ChevronRightIcon, Minimize2Icon, SearchIcon } from "lucide-react"
import { toast } from "sonner"

import { AnnouncementGate } from "@/components/announcements/announcement-gate"
import { CollapsedNavBar } from "@/components/console/collapsed-nav-bar"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DeviceEnrollmentDialog } from "@/components/desktop/device-enrollment-dialog"
import { DesktopUpdateProvider } from "@/components/desktop/desktop-update-provider"
import { SasApprovalDialog } from "@/components/desktop/sas-approval-dialog"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { SidebarInset, SidebarProvider, useSidebar } from "@/components/ui/sidebar"
import { OrchesSheet } from "@/components/orches/orches-sheet"
import { AddLanDeviceDialog } from "@/components/workbench/add-lan-device-dialog"
import { AlphaChannelBanner } from "@/components/workbench/alpha-channel-banner"
import { CommandPalette } from "@/components/workbench/command-palette"
import { ClientTelemetryMonitor } from "@/components/workbench/client-telemetry-monitor"
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { GlobalStatusCapsule } from "@/components/workbench/global-status-capsule"
import { MobileLoginQrDialog } from "@/components/workbench/mobile-login-qr-dialog"
import { StatusCapsuleScope } from "@/components/workbench/status-capsule-context"
import { MobileSingleHistoryGuard, useMobileViewportLock } from "@/components/workbench/mobile-viewport-guard"
import { NotificationMonitor } from "@/components/workbench/notification-monitor"
import { OnboardingDialog, hasSeenOnboarding } from "@/components/workbench/onboarding-dialog"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { RegisterDeviceDialog, type RegisterDeviceMethod } from "@/components/workbench/register-device-dialog"
import { SettingsDialog, settingsSectionFrom, type SettingsSection } from "@/components/workbench/settings-dialog"
import { ShortcutsDialog } from "@/components/workbench/shortcuts-dialog"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { SignInDialog } from "@/components/workbench/sign-in-dialog"
import { WorkbenchSidebar } from "@/components/workbench/workbench-sidebar"
import { WorkbenchUiContext, type TopbarFullscreenExitAction, type WorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobileWeb } from "@/hooks/use-mobile"
import { usePanelWidth, type PanelWidthSpec } from "@/hooks/use-panel-width"
import { useViewportWidth } from "@/hooks/use-viewport-width"
import { appNavRouteToWebHref, type AppNavRoute } from "@/lib/nav-links"
import { safeNextPath } from "@/lib/oauth/consent"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { trackFeatureUsed } from "@/lib/telemetry/client-telemetry"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { resolveEffectiveHeaderBlur } from "@/lib/ui/header-blur"
import { cn } from "@/lib/utils"
import { getDesktopSingleDevice } from "@/lib/workbench/desktop-single-device"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { deviceHref } from "@/lib/workbench/tree"

const SIDEBAR_MIN = 240
const SIDEBAR_WIDTH: PanelWidthSpec = {
  key: "aa.sidebar.width",
  initial: 256,
  min: SIDEBAR_MIN,
  max: () => Math.max(SIDEBAR_MIN, Math.min(420, Math.round(window.innerWidth * 0.32))),
}
const SIDEBAR_OPEN_KEY = "aa.sidebar.open"

function storedSidebarOpen() {
  if (typeof window === "undefined") return true
  try {
    return window.localStorage.getItem(SIDEBAR_OPEN_KEY) !== "false"
  } catch {
    return true
  }
}

function SingleDeviceTopLink({ device }: { device: DeviceRecord }) {
  const { t } = useI18n()
  const name = device.name || t("desktop.thisComputer")
  return (
    <Link
      href={deviceHref(device.id)}
      data-slot="new-conv-single-device"
      aria-label={`${name} · ${t("conv.openDevice")}`}
      title={t("conv.openDevice")}
      className={cn(
        "desktop-no-drag group inline-flex h-[38px] max-w-[260px] items-center gap-2 rounded-full px-3 text-sm font-medium text-foreground transition-colors duration-150",
        "hover:bg-muted/75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        device.presence === "offline" && "text-muted-foreground"
      )}
    >
      <DeviceStatusIcon device={device} />
      <span className="min-w-0 truncate">{name}</span>
      <DeviceProblemIcon device={device} />
      <ChevronRightIcon
        className="size-3.5 shrink-0 text-muted-foreground/55 transition-all duration-150 group-hover:translate-x-0.5 group-hover:text-muted-foreground motion-reduce:transition-none"
        aria-hidden="true"
      />
    </Link>
  )
}

function FloatingTopLeftControls({ singleDevice }: { singleDevice: DeviceRecord | null }) {
  const { state, isMobile } = useSidebar()
  if (isMobile) return null
  const showReopen = state === "collapsed"
  if (!showReopen) return null
  return (
    <div
      className={cn(
        "desktop-no-drag absolute top-[9px] left-3 z-30 hidden items-center gap-1.5 md:inline-flex",
        showReopen && "desktop-mac-floating-reopen"
      )}
    >
      <SidebarReopen />
      {singleDevice && <SingleDeviceTopLink device={singleDevice} />}
    </div>
  )
}

export function WorkbenchShell({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const router = useRouter()
  const pathname = usePathname()
  const {
    ready,
    activeAccount,
    devices,
    devicesLoaded,
    preferences,
    getFreshAccessToken,
    remoteLogoutPromptSeq,
    normalModeDowngradeDevices,
    confirmNormalModeFallback,
  } = useWorkbench()
  const desktopMode = isDesktopApp()
  const isMobileWeb = useIsMobileWeb()
  const canRenderWorkbench = Boolean(ready && (activeAccount || desktopMode))
  const [localPrefs] = useLocalPrefs(activeAccount?.accountId)
  const [desktopWindowFocused, setDesktopWindowFocused] = useState(true)
  const [fullscreenExit, setFullscreenExit] = useState<TopbarFullscreenExitAction | null>(null)
  useEffect(() => {
    if (!desktopMode || typeof window === "undefined" || typeof document === "undefined") return
    let blurTimer: number | null = null
    const sync = () => {
      setDesktopWindowFocused(document.hasFocus() && document.visibilityState !== "hidden")
    }
    const onBlur = () => {
      sync()
      if (blurTimer !== null) window.clearTimeout(blurTimer)
      blurTimer = window.setTimeout(() => {
        blurTimer = null
        sync()
      }, 0)
    }
    queueMicrotask(sync)
    window.addEventListener("focus", sync)
    window.addEventListener("blur", onBlur)
    document.addEventListener("visibilitychange", sync)
    return () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer)
      window.removeEventListener("focus", sync)
      window.removeEventListener("blur", onBlur)
      document.removeEventListener("visibilitychange", sync)
    }
  }, [desktopMode])
  const headerBlur = resolveEffectiveHeaderBlur({
    preferenceEnabled: localPrefs.headerBlur !== false,
    isDesktop: desktopMode,
    windowFocused: desktopWindowFocused,
  })
  const shellRef = useRef<HTMLDivElement | null>(null)
  useMobileViewportLock(shellRef, canRenderWorkbench && isMobileWeb)

  const {
    conflict,
    resolveConflictKeepLocal,
    resolveConflictUseCloud,
  } = useAssistant()

  const [registerOpen, setRegisterOpen] = useState(false)
  const [registerMethod, setRegisterMethod] = useState<RegisterDeviceMethod>("choose")
  const [addLanDeviceOpen, setAddLanDeviceOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  const [signInOpen, setSignInOpen] = useState(false)
  const [signInAddAccount, setSignInAddAccount] = useState(false)
  const [signInNextPath, setSignInNextPath] = useState<string | null>(null)
  const [mobileLoginQrOpen, setMobileLoginQrOpen] = useState(false)
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const [onboardingConfiguredIdentity, setOnboardingConfiguredIdentity] = useState(false)
  const [orchesSheetOpen, setOrchesSheetOpen] = useState(false)
  const [manualFallbackDeviceId, setManualFallbackDeviceId] = useState<string | null>(null)
  const [dismissedFallbackIds, setDismissedFallbackIds] = useState<Set<string>>(() => new Set())
  const [clearingFallbackPin, setClearingFallbackPin] = useState(false)
  const onboardingAutoCheckedRef = useRef(false)
  const lastRemoteLogoutPromptRef = useRef(remoteLogoutPromptSeq)

  const activeFallbackDevice = useMemo(() => {
    if (manualFallbackDeviceId) {
      const explicit = normalModeDowngradeDevices.find((d) => d.id === manualFallbackDeviceId)
      if (explicit) return explicit
    }
    return normalModeDowngradeDevices.find((d) => !dismissedFallbackIds.has(d.id)) ?? null
  }, [dismissedFallbackIds, manualFallbackDeviceId, normalModeDowngradeDevices])

  const requestNormalFallbackConfirm = useCallback((deviceId: string) => {
    setDismissedFallbackIds((prev) => {
      if (!prev.has(deviceId)) return prev
      const next = new Set(prev)
      next.delete(deviceId)
      return next
    })
    setManualFallbackDeviceId(deviceId)
  }, [])

  const lastNonOrchesPathRef = useRef<string>("/")
  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const assistantPrimary = orchesAssistantEnabled && preferences.assistantPrimary
  const onOrchesRoute =
    pathname === "/orches" ||
    pathname.startsWith("/orches/") ||
    pathname === "/assistant" ||
    (assistantPrimary && pathname === "/")
  const isNewConversationRoute =
    pathname === "/new" || (pathname === "/" && !assistantPrimary)
  const singleDesktopDevice = getDesktopSingleDevice({ desktopMode, devicesLoaded, devices })
  const newConvTopDevice = isNewConversationRoute ? singleDesktopDevice : null
  const hideMobileBar =
    pathname.startsWith("/sessions/") ||
    (onOrchesRoute && orchesAssistantEnabled)
  useEffect(() => {
    if (!onOrchesRoute) {
      lastNonOrchesPathRef.current = pathname || "/"
    }
  }, [onOrchesRoute, pathname])

  // Close the floating Orches sheet when entering a dedicated Orches or new-conversation route, or when assistant is disabled.
  const [lastOrchesResetPath, setLastOrchesResetPath] = useState(pathname)
  if (pathname !== lastOrchesResetPath) {
    setLastOrchesResetPath(pathname)
    if (orchesSheetOpen && (onOrchesRoute || isNewConversationRoute)) {
      setOrchesSheetOpen(false)
    }
  }
  const [prevOrchesAssistantEnabled, setPrevOrchesAssistantEnabled] = useState(orchesAssistantEnabled)
  if (orchesAssistantEnabled !== prevOrchesAssistantEnabled) {
    setPrevOrchesAssistantEnabled(orchesAssistantEnabled)
    if (!orchesAssistantEnabled && orchesSheetOpen) {
      setOrchesSheetOpen(false)
    }
  }

  // Dismiss open workbench modals/sheets when a Desktop notification click or deep link navigates to a conversation/device.
  useEffect(() => {
    if (typeof window === "undefined") return
    const onDeepLinkNav = (event: Event) => {
      const route = (event as CustomEvent<{ route?: string }>).detail?.route
      if (!route || route === "/settings" || route.startsWith("/settings#")) return
      setSettingsOpen(false)
      setPaletteOpen(false)
      setOrchesSheetOpen(false)
      setRegisterOpen(false)
      setAddLanDeviceOpen(false)
      setMobileLoginQrOpen(false)
      setShortcutsOpen(false)
    }
    window.addEventListener("aa:desktop-deep-link", onDeepLinkNav)
    return () => window.removeEventListener("aa:desktop-deep-link", onDeepLinkNav)
  }, [])

  // Leave /orches routes automatically if Orches is turned off (keeping SettingsDialog open if active).
  useEffect(() => {
    if (!orchesEnabled && (pathname === "/orches" || pathname.startsWith("/orches/"))) {
      router.replace("/")
    }
  }, [orchesEnabled, pathname, router])

  const toggleOrches = useCallback(() => {
    if (!orchesAssistantEnabled) return
    if (onOrchesRoute) {
      setOrchesSheetOpen(false)
      router.push(lastNonOrchesPathRef.current || "/")
    } else if (isNewConversationRoute) {
      trackFeatureUsed(activeAccount ? "orches_cloud" : "orches_local")
      setOrchesSheetOpen(false)
      router.push("/orches")
    } else {
      setOrchesSheetOpen((open) => {
        if (!open) trackFeatureUsed(activeAccount ? "orches_cloud" : "orches_local")
        return !open
      })
    }
  }, [activeAccount, isNewConversationRoute, onOrchesRoute, orchesAssistantEnabled, router])

  const onSettingsRoute = pathname === "/settings"
  const [wasOnSettingsRoute, setWasOnSettingsRoute] = useState(false)
  if (onSettingsRoute !== wasOnSettingsRoute) {
    setWasOnSettingsRoute(onSettingsRoute)
    if (onSettingsRoute) {
      const hash = typeof window === "undefined" ? "" : window.location.hash
      setSettingsSection(settingsSectionFrom(hash) ?? "general")
      setSettingsOpen(true)
    }
  }

  // Open a settings section (`?settings=<section>`), sign-in (`?sign-in=1` / `?sign-in=add`), or onboarding (`?onboarding=1`) via URL query.
  useEffect(() => {
    if (typeof window === "undefined") return
    const url = new URL(window.location.href)
    const isDeviceRoute = pathname.startsWith("/devices/")
    const rawSettings = isDeviceRoute ? null : url.searchParams.get("settings")
    const rawSignIn = url.searchParams.get("sign-in")
    const rawOnboarding = url.searchParams.get("onboarding")
    if (!rawSettings && !rawSignIn && !rawOnboarding) return
    if (rawSettings) {
      const sec = settingsSectionFrom(rawSettings) ?? "general"
      queueMicrotask(() => {
        setSettingsSection(sec)
        setSettingsOpen(true)
      })
      url.searchParams.delete("settings")
    }
    if (rawSignIn) {
      const next = safeNextPath(url.searchParams.get("next"))
      queueMicrotask(() => {
        setSignInAddAccount(rawSignIn === "add")
        setSignInNextPath(next)
        setSignInOpen(true)
      })
      url.searchParams.delete("sign-in")
      url.searchParams.delete("next")
    }
    if (rawOnboarding) {
      queueMicrotask(() => {
        setOnboardingOpen(true)
      })
      url.searchParams.delete("onboarding")
    }
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`)
  }, [pathname])

  // Auto-open the welcome onboarding flow once on first Desktop launch (never on Web).
  useEffect(() => {
    if (!desktopMode || !canRenderWorkbench || onboardingAutoCheckedRef.current) return
    onboardingAutoCheckedRef.current = true
    if (hasSeenOnboarding()) return
    if (signInOpen || settingsOpen || paletteOpen) return
    queueMicrotask(() => {
      setOnboardingOpen(true)
    })
  }, [canRenderWorkbench, desktopMode, paletteOpen, settingsOpen, signInOpen])

  // Remote device sign-out ("在此设备上登出"): return to offline mode and open the standard SignInDialog.
  useEffect(() => {
    if (!desktopMode || remoteLogoutPromptSeq === lastRemoteLogoutPromptRef.current) return
    lastRemoteLogoutPromptRef.current = remoteLogoutPromptSeq
    queueMicrotask(() => {
      setSettingsOpen(false)
      setPaletteOpen(false)
      setShortcutsOpen(false)
      setRegisterOpen(false)
      setOnboardingOpen(false)
      setOrchesSheetOpen(false)
      setSignInAddAccount(false)
      setSignInNextPath(null)
      setSignInOpen(true)
      if (pathname !== "/") {
        router.replace("/")
      }
    })
  }, [desktopMode, pathname, remoteLogoutPromptSeq, router])

  const [sidebarOpen, setSidebarOpenState] = useState(storedSidebarOpen)
  const setSidebarOpen = useCallback((open: boolean) => {
    setSidebarOpenState(open)
    try {
      window.localStorage.setItem(SIDEBAR_OPEN_KEY, String(open))
    } catch {
      // Ignore storage failures
    }
  }, [])
  const sidebarWidth = usePanelWidth(SIDEBAR_WIDTH)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const viewport = useViewportWidth()
  const sidebarMax = Math.max(SIDEBAR_WIDTH.min, Math.min(420, Math.round(viewport * 0.32)))
  const sidebarShown = Math.min(sidebarWidth.width, sidebarMax)

  // Web browser requires an active account; Desktop works Local-First offline without sign-in.
  useEffect(() => {
    if (ready && !activeAccount && !desktopMode) {
      router.replace("/sign-in")
    }
  }, [ready, activeAccount, desktopMode, router])

  // Desktop menu `Cmd+,` opens SettingsDialog in-place without navigating away from current conversation.
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge?.onOpenSettings) return
    return bridge.onOpenSettings(() => {
      setSettingsSection(null)
      setSettingsOpen(true)
    })
  }, [])

  // Workbench-wide keys: ⌘K search, ⌘J jump to /orches (or back), ⌘⇧O new conversation, ⌘/ shortcuts, ⌘, settings.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.target instanceof Element && e.target.closest(".xterm")) return
      const key = e.key.toLowerCase()
      if (key === "k" && !e.shiftKey) {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      } else if (key === "j" && !e.shiftKey && orchesAssistantEnabled) {
        e.preventDefault()
        toggleOrches()
      } else if (key === "o" && e.shiftKey) {
        e.preventDefault()
        router.push("/new")
      } else if (key === "/" && !e.shiftKey) {
        e.preventDefault()
        setShortcutsOpen((v) => !v)
      } else if (key === "," && !e.shiftKey) {
        e.preventDefault()
        setSettingsSection(null)
        setSettingsOpen(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [orchesAssistantEnabled, router, toggleOrches])

  const ui = useMemo<WorkbenchUi>(
    () => ({
      openPalette: () => setPaletteOpen(true),
      openRegisterDevice: (method?: RegisterDeviceMethod) => {
        setRegisterMethod(method === "desktop" || method === "cli" ? method : "choose")
        setRegisterOpen(true)
      },
      openAddLanDevice: () => {
        setAddLanDeviceOpen(true)
      },
      openSettings: (section?: SettingsSection) => {
        setSettingsSection(section ?? null)
        setSettingsOpen(true)
      },
      navigateAppRoute: (route: AppNavRoute) => {
        setOrchesSheetOpen(false)
        if (route.kind === "settings") {
          setSettingsSection(route.section ?? "general")
          setSettingsOpen(true)
          return
        }
        router.push(appNavRouteToWebHref(route))
      },
      openSignIn: (opts) => {
        setSignInAddAccount(Boolean(opts?.addAccount))
        setSignInNextPath(null)
        setSignInOpen(true)
      },
      openMobileLoginQr: () => {
        setMobileLoginQrOpen(true)
      },
      openOnboarding: () => {
        setOnboardingOpen(true)
      },
      requestNormalFallbackConfirm,
      setFullscreenExit,
      orchesEnabled,
      orchesAssistantEnabled,
      orchesSheetOpen: orchesAssistantEnabled && orchesSheetOpen,
      headerBlur,
      toggleOrches,
      closeOrchesSheet: () => setOrchesSheetOpen(false),
    }),
    [headerBlur, orchesAssistantEnabled, orchesEnabled, orchesSheetOpen, requestNormalFallbackConfirm, router, toggleOrches]
  )

  return (
    <>
      {!desktopMode && <MobileSingleHistoryGuard enabled={isMobileWeb} />}
      {!canRenderWorkbench ? (
        <FullPageSpinner label={t("common.loading")} />
      ) : (
        <WorkbenchUiContext.Provider value={ui}>
      <DesktopUpdateProvider>
      <SidebarProvider
        ref={shellRef}
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        data-workbench-shell=""
        data-mobile-shell={isMobileWeb ? "true" : undefined}
        data-resizing={sidebarResizing ? "true" : undefined}
        style={{ "--sidebar-width": `${sidebarShown}px` } as CSSProperties}
        className="relative h-dvh min-h-0 overflow-hidden"
      >
        <WorkbenchSidebar
          resize={{
            width: sidebarShown,
            min: SIDEBAR_WIDTH.min,
            max: sidebarMax,
            preview: sidebarWidth.preview,
            commit: sidebarWidth.commit,
            reset: sidebarWidth.reset,
            onResizing: setSidebarResizing,
          }}
        />

        <SidebarInset className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <StatusCapsuleScope>
            <div
              data-soft-edge-scroll-scope={!hideMobileBar ? "" : undefined}
              className="group/workbench-pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            >
              {children}
              {/* Render top drag strip & floating header controls after children so scrolled content never masks -webkit-app-region: drag in Electron. */}
              {!hideMobileBar && (
                <>
                  <div
                    aria-hidden="true"
                    className="desktop-top-drag-strip absolute inset-x-0 top-0 z-20 h-14"
                  />
                  <CollapsedNavBar
                    overlay
                    openLabel={t("shell.openNavigation")}
                    brand={newConvTopDevice ? <SingleDeviceTopLink device={newConvTopDevice} /> : undefined}
                    actions={
                      <GlassPillGroup aria-label={t("wb.search")}>
                        {fullscreenExit && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fullscreenExit.label}
                            title={fullscreenExit.label}
                            onClick={fullscreenExit.onExit}
                          >
                            <Minimize2Icon className="size-4" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("wb.search")}
                          onClick={() => setPaletteOpen(true)}
                        >
                          <SearchIcon className="size-4" />
                        </Button>
                        {orchesAssistantEnabled && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("shell.quickAssistant")}
                            aria-pressed={onOrchesRoute || orchesSheetOpen}
                            onClick={toggleOrches}
                          >
                            <OrchesIcon className="size-4" />
                          </Button>
                        )}
                      </GlassPillGroup>
                    }
                  />
                  <FloatingTopLeftControls singleDevice={newConvTopDevice} />
                  <GlassPillGroup
                    aria-label={orchesAssistantEnabled ? t("shell.quickAssistant") : t("wb.search")}
                    className="desktop-no-drag desktop-win-floating-end absolute top-[9px] right-4 z-30 hidden md:inline-flex"
                  >
                    {fullscreenExit && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={fullscreenExit.label}
                        title={fullscreenExit.label}
                        onClick={fullscreenExit.onExit}
                      >
                        <Minimize2Icon className="size-4" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("wb.search")}
                      onClick={() => setPaletteOpen(true)}
                    >
                      <SearchIcon className="size-4" />
                    </Button>
                    {orchesAssistantEnabled && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("shell.quickAssistant")}
                        aria-pressed={onOrchesRoute || orchesSheetOpen}
                        onClick={toggleOrches}
                      >
                        <OrchesIcon className="size-4" />
                      </Button>
                    )}
                  </GlassPillGroup>
                </>
              )}
              <AlphaChannelBanner
                offsetBelowHeader={hideMobileBar}
                serverUrl={activeAccount?.serverUrl ?? preferences.defaultServerUrl ?? null}
              />
              <GlobalStatusCapsule />
            </div>
          </StatusCapsuleScope>
        </SidebarInset>

        {orchesAssistantEnabled && <OrchesSheet open={orchesSheetOpen} onOpenChange={setOrchesSheetOpen} />}

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          onRegisterDevice={() => setRegisterOpen(true)}
          onShortcuts={() => setShortcutsOpen(true)}
        />
        <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        <SettingsDialog
          open={settingsOpen}
          onOpenChange={(open) => {
            setSettingsOpen(open)
            if (!open && pathname === "/settings") router.replace("/")
          }}
          section={settingsSection}
          onSection={setSettingsSection}
        />
        <OnboardingDialog
          open={onboardingOpen}
          onOpenChange={setOnboardingOpen}
          signedIn={Boolean(activeAccount)}
          onIdentityConfigured={() => setOnboardingConfiguredIdentity(true)}
          onRequestSignIn={() => {
            setSignInAddAccount(false)
            setSignInNextPath(null)
            setSignInOpen(true)
          }}
        />
        <SignInDialog
          open={signInOpen}
          onOpenChange={(open) => {
            setSignInOpen(open)
            if (!open) setSignInNextPath(null)
          }}
          addAccount={signInAddAccount}
          returnTo={signInNextPath ?? (pathname || "/")}
          onSignedIn={() => {
            if (signInNextPath) {
              const dest = signInNextPath
              setSignInNextPath(null)
              router.push(dest)
            }
          }}
        />

        {/* Global Desktop Post-Login Remote Access Enrollment & Lock-Conflict Modals */}
        {desktopMode && (
          <DeviceEnrollmentDialog
            suppressed={onboardingOpen || signInOpen || settingsOpen}
            skipIdentityRow={onboardingConfiguredIdentity}
          />
        )}

        {/* Global Desktop SAS Pairing Approval Modal */}
        {desktopMode && <SasApprovalDialog />}

        {/* Global Dual-Fingerprint Assistant Sync Conflict Dialog */}
        <Dialog open={orchesAssistantEnabled && Boolean(conflict)} onOpenChange={() => undefined}>
          <DialogContent showCloseButton={false} className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("assistant.conflictTitle")}</DialogTitle>
              <DialogDescription>{t("assistant.conflictDesc")}</DialogDescription>
            </DialogHeader>
            {conflict && (
              <div className="space-y-1.5 rounded-xl bg-background p-4 text-xs">
                <div>
                  <span className="text-muted-foreground">{t("assistant.conflictLocal")}: </span>
                  <span className="font-medium text-foreground">{conflict.localTitle}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">{t("assistant.conflictCloud")}: </span>
                  <span className="font-medium text-foreground">{conflict.cloudTitle}</span>
                </div>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => void resolveConflictUseCloud()}>
                {t("assistant.conflictUseCloud")}
              </Button>
              <Button onClick={() => void resolveConflictKeepLocal()}>
                {t("assistant.conflictKeepLocal")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Conservative confirmation when a pinned E2EE device switches back to normal mode */}
        <ConfirmDialog
          open={Boolean(activeFallbackDevice)}
          onOpenChange={(open) => {
            if (!open && activeFallbackDevice) {
              const targetId = activeFallbackDevice.id
              setManualFallbackDeviceId((cur) => (cur === targetId ? null : cur))
              setDismissedFallbackIds((prev) => {
                if (prev.has(targetId)) return prev
                const next = new Set(prev)
                next.add(targetId)
                return next
              })
            }
          }}
          title={t("devices.normalFallbackTitle")}
          description={t("devices.normalFallbackDesc", {
            name: activeFallbackDevice?.name ?? "",
          })}
          confirmLabel={t("devices.normalFallbackConfirm")}
          cancelLabel={t("devices.normalFallbackCancel")}
          destructive
          pending={clearingFallbackPin}
          onConfirm={async () => {
            if (!activeFallbackDevice) return
            const target = activeFallbackDevice
            setClearingFallbackPin(true)
            try {
              await confirmNormalModeFallback(target.id)
              setManualFallbackDeviceId((cur) => (cur === target.id ? null : cur))
              toast.success(t("devices.normalFallbackDone", { name: target.name }))
            } finally {
              setClearingFallbackPin(false)
            }
          }}
        />

        <RegisterDeviceDialog
          open={registerOpen}
          onOpenChange={setRegisterOpen}
          initialMethod={registerMethod}
        />
        {desktopMode && (
          <AddLanDeviceDialog open={addLanDeviceOpen} onOpenChange={setAddLanDeviceOpen} />
        )}
        <MobileLoginQrDialog open={mobileLoginQrOpen} onOpenChange={setMobileLoginQrOpen} />
        <AnnouncementGate
          serverUrl={activeAccount?.serverUrl ?? preferences.defaultServerUrl ?? null}
          getAccessToken={activeAccount ? getFreshAccessToken : undefined}
        />
        <NotificationMonitor />
        <ClientTelemetryMonitor />
      </SidebarProvider>
      </DesktopUpdateProvider>
    </WorkbenchUiContext.Provider>
      )}
    </>
  )
}
