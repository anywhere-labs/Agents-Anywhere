"use client"

// The workbench frame, mounted once for every workbench page (app/(workbench)/layout.tsx):
//   - Local-First on Desktop (`isDesktopApp()`): works offline with zero account; never forces `/sign-in`.
//   - Left sidebar (folds away with ⌘B, dragged to resize) with symmetric drill-down between Classic and Orches modes.
//   - ⌘J navigates to `/orches` (and returns to the previous route when pressed again, spec §6.2).
//   - Global Desktop SAS pairing approval modal (`<SasApprovalDialog />`) plus command palette, shortcuts, settings,
//     device registration, and cross-device SAS pairing dialog.

import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { SearchIcon } from "lucide-react"

import { CollapsedNavBar } from "@/components/console/collapsed-nav-bar"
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
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { CommandPalette } from "@/components/workbench/command-palette"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { RegisterDeviceDialog } from "@/components/workbench/register-device-dialog"
import { SettingsDialog, settingsSectionFrom, type SettingsSection } from "@/components/workbench/settings-dialog"
import { ShortcutsDialog } from "@/components/workbench/shortcuts-dialog"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { SignInDialog } from "@/components/workbench/sign-in-dialog"
import { WorkbenchSidebar } from "@/components/workbench/workbench-sidebar"
import { WorkbenchUiContext, type WorkbenchUi } from "@/components/workbench/workbench-ui"
import { usePanelWidth, type PanelWidthSpec } from "@/hooks/use-panel-width"
import { useViewportWidth } from "@/hooks/use-viewport-width"
import { safeNextPath } from "@/lib/oauth/consent"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"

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

export function WorkbenchShell({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const router = useRouter()
  const pathname = usePathname()
  const hideMobileBar = pathname.startsWith("/sessions/")
  const { ready, activeAccount } = useWorkbench()
  const desktopMode = isDesktopApp()
  const canRenderWorkbench = Boolean(ready && (activeAccount || desktopMode))

  const {
    pendingToolConfirm,
    answerToolConfirm,
    conflict,
    resolveConflictKeepLocal,
    resolveConflictUseCloud,
  } = useAssistant()

  const [registerOpen, setRegisterOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  const [signInOpen, setSignInOpen] = useState(false)
  const [signInAddAccount, setSignInAddAccount] = useState(false)
  const [signInNextPath, setSignInNextPath] = useState<string | null>(null)

  const lastNonOrchesPathRef = useRef<string>("/")
  const onOrchesRoute = pathname === "/orches" || pathname.startsWith("/orches/") || pathname === "/assistant"
  useEffect(() => {
    if (!onOrchesRoute) {
      lastNonOrchesPathRef.current = pathname || "/"
    }
  }, [onOrchesRoute, pathname])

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

  // Open a settings section (`?settings=<section>`) or the sign-in dialog (`?sign-in=1` / `?sign-in=add`) via URL query.
  useEffect(() => {
    if (typeof window === "undefined") return
    const url = new URL(window.location.href)
    const rawSettings = url.searchParams.get("settings")
    const rawSignIn = url.searchParams.get("sign-in")
    if (!rawSettings && !rawSignIn) return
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
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`)
  }, [pathname])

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
      } else if (key === "j" && !e.shiftKey) {
        e.preventDefault()
        if (onOrchesRoute) {
          router.push(lastNonOrchesPathRef.current || "/")
        } else {
          router.push("/orches")
        }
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
  }, [onOrchesRoute, router])

  const ui = useMemo<WorkbenchUi>(
    () => ({
      openPalette: () => setPaletteOpen(true),
      openRegisterDevice: () => setRegisterOpen(true),
      openSettings: (section?: SettingsSection) => {
        setSettingsSection(section ?? null)
        setSettingsOpen(true)
      },
      openSignIn: (opts) => {
        setSignInAddAccount(Boolean(opts?.addAccount))
        setSignInNextPath(null)
        setSignInOpen(true)
      },
    }),
    []
  )

  if (!canRenderWorkbench) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  return (
    <WorkbenchUiContext.Provider value={ui}>
      <SidebarProvider
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        data-resizing={sidebarResizing ? "true" : undefined}
        style={{ "--sidebar-width": `${sidebarShown}px` } as CSSProperties}
        className="relative h-dvh overflow-hidden"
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

        <SidebarInset className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
          {!hideMobileBar && (
            <div className="flex shrink-0 items-center justify-between border-b md:hidden">
              <CollapsedNavBar openLabel={t("shell.openNavigation")} className="border-b-0" />
              <div className="flex items-center gap-1 pr-3">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("wb.search")}
                  onClick={() => setPaletteOpen(true)}
                >
                  <SearchIcon className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("shell.quickAssistant")}
                  aria-pressed={onOrchesRoute}
                  onClick={() =>
                    router.push(onOrchesRoute ? lastNonOrchesPathRef.current || "/" : "/orches")
                  }
                >
                  <OrchesIcon className="size-4" />
                </Button>
              </div>
            </div>
          )}

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {!hideMobileBar && <SidebarReopen floating />}
            {children}
          </div>
        </SidebarInset>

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

        {/* Global Desktop SAS Pairing Approval Modal */}
        {desktopMode && <SasApprovalDialog />}

        {/* Global Orches `beforeToolCall` High-Risk Confirmation Dialog */}
        <Dialog
          open={Boolean(pendingToolConfirm)}
          onOpenChange={(open) => {
            if (!open) answerToolConfirm(false)
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("assistant.toolConfirmTitle")}</DialogTitle>
              <DialogDescription>{t("assistant.toolConfirmDesc")}</DialogDescription>
            </DialogHeader>
            {pendingToolConfirm && (
              <div className="space-y-2 rounded-xl bg-background p-4 text-xs">
                <div className="font-mono font-semibold text-foreground">
                  {pendingToolConfirm.name}
                </div>
                {typeof pendingToolConfirm.args.code === "string" ? (
                  <>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-foreground">
                      {pendingToolConfirm.args.code}
                    </pre>
                    {Object.keys(pendingToolConfirm.args).some((k) => k !== "code") && (
                      <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-muted-foreground">
                        {JSON.stringify(
                          Object.fromEntries(
                            Object.entries(pendingToolConfirm.args).filter(([k]) => k !== "code")
                          ),
                          null,
                          2
                        )}
                      </pre>
                    )}
                  </>
                ) : (
                  <pre className="max-h-52 overflow-auto whitespace-pre-wrap font-mono text-muted-foreground">
                    {JSON.stringify(pendingToolConfirm.args, null, 2)}
                  </pre>
                )}
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => answerToolConfirm(false)}>
                {t("assistant.toolDeny")}
              </Button>
              <Button onClick={() => answerToolConfirm(true)}>
                {t("assistant.toolApprove")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Global Dual-Fingerprint Assistant Sync Conflict Dialog */}
        <Dialog open={Boolean(conflict)} onOpenChange={() => undefined}>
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

        <RegisterDeviceDialog open={registerOpen} onOpenChange={setRegisterOpen} />
      </SidebarProvider>
    </WorkbenchUiContext.Provider>
  )
}
