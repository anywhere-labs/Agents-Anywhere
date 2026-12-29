"use client"

// Synchronizes Desktop Electron host state with the web-v3 renderer on EVERY route (including /sign-in & /claim):
//   - Tags `<html data-desktop-platform="...">` so frameless drag regions & macOS traffic-light insets activate.
//   - Syncs Light/Dark/System theme (`next-themes`) and locale (`useI18n`) into `DesktopSettings` (`nativeTheme` + menus).
//   - Consumes buffered cold-start deep links (`consumePendingDeepLinks`) and handles live `onDeepLink` events globally
//     (so OIDC / Tokens Anywhere callbacks work even while on `/sign-in`).
//   - Surfaces cross-device SAS brute-force lockout alerts pushed on `pairings.onEvent`.

import { useRouter } from "next/navigation"
import { useTheme } from "next-themes"
import { useEffect } from "react"
import { toast } from "sonner"

import { KeychainAccessDialog } from "@/components/desktop/keychain-access-dialog"
import { useI18n } from "@/components/i18n-provider"
import { getDesktopBridge, type DesktopThemeMode } from "@/lib/platform/desktop"
import {
  applySidebarTranslucencyToDocument,
  normalizeSidebarTranslucencyLevel,
  normalizeSidebarTranslucencyMaterial,
} from "@/lib/platform/sidebar-translucency"
import {
  applyPwaWcoToDocument,
  computePwaWcoMetrics,
  getWindowControlsOverlay,
  syncPwaThemeColorMeta,
} from "@/lib/platform/pwa-wco"

export function DesktopHostSync() {
  const router = useRouter()
  const { theme, resolvedTheme } = useTheme()
  const { locale, t } = useI18n()

  // Tag desktop platform immediately so frameless drag regions & macOS traffic-light padding apply cleanly.
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    document.documentElement.dataset.desktopPlatform = bridge.platform
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (!alive) return
        const supported =
          typeof s.sidebarTranslucencySupported === "boolean"
            ? s.sidebarTranslucencySupported
            : bridge.platform === "darwin"
        applySidebarTranslucencyToDocument(
          document,
          {
            enabled: supported && s.sidebarTranslucency !== false,
            level: normalizeSidebarTranslucencyLevel(s.sidebarTranslucencyLevel),
            ...(bridge.platform === "win32"
              ? { material: normalizeSidebarTranslucencyMaterial(s.sidebarTranslucencyMaterial) }
              : {}),
          },
          { notify: false }
        )
      })
      .catch(() => undefined)
    return () => {
      alive = false
      delete document.documentElement.dataset.desktopPlatform
      delete document.documentElement.dataset.desktopSidebarTranslucent
      delete document.documentElement.dataset.desktopSidebarTranslucency
      delete document.documentElement.dataset.desktopSidebarMaterial
    }
  }, [])

  // Sync Desktop PWA Window Controls Overlay (WCO) titlebar geometry & drag chrome when not running inside Electron.
  useEffect(() => {
    const isElectron = Boolean(getDesktopBridge())
    const wco = getWindowControlsOverlay()
    if (isElectron || !wco) {
      applyPwaWcoToDocument(
        document,
        computePwaWcoMetrics({ visible: false, rect: null, viewportWidth: 0, isElectron })
      )
      return
    }
    let rafId = 0
    const apply = () => {
      const rect = wco.visible ? wco.getTitlebarAreaRect() : null
      const metrics = computePwaWcoMetrics({
        visible: wco.visible,
        rect,
        viewportWidth: window.innerWidth,
        isElectron: false,
      })
      applyPwaWcoToDocument(document, metrics)
    }
    const scheduleApply = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        apply()
      })
    }
    apply()
    wco.addEventListener?.("geometrychange", scheduleApply)
    window.addEventListener("resize", scheduleApply, { passive: true })
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      wco.removeEventListener?.("geometrychange", scheduleApply)
      window.removeEventListener("resize", scheduleApply)
    }
  }, [])

  // Keep `<meta name="theme-color">` aligned with the active in-app theme so PWA titlebars/WCO stay matched.
  useEffect(() => {
    if (getDesktopBridge()) return
    if (resolvedTheme !== "dark" && resolvedTheme !== "light" && resolvedTheme !== "paper") return
    syncPwaThemeColorMeta(document, resolvedTheme)
  }, [resolvedTheme])

  // Sync theme and locale changes to Electron main process (`nativeTheme`, native menus, tray, dialogs).
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge?.settings.update) return
    const normalizedTheme: DesktopThemeMode =
      theme === "light" || theme === "dark" || theme === "system"
        ? theme
        : theme === "paper"
          ? "light"
          : "dark"
    void bridge.settings
      .update({
        theme: normalizedTheme,
        locale: locale === "en" ? "en" : "zh-CN",
      })
      .catch(() => undefined)
  }, [theme, locale])

  // Global deep-link listener + cold-start queue drain (`dev.agentsanywhere.desktop.v3://...` and notification clicks).
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    let alive = true
    const navigate = (route: string) => {
      if (!alive || !route || !route.startsWith("/")) return
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("aa:desktop-deep-link", { detail: { route } }))
      }
      router.push(route)
    }
    const drainPending = () => {
      if (!bridge.consumePendingDeepLinks) return
      void bridge
        .consumePendingDeepLinks()
        .then((queued) => {
          if (!alive || queued.length === 0) return
          const latest = queued[queued.length - 1]
          if (latest) navigate(latest)
        })
        .catch(() => undefined)
    }
    const unsub = bridge.onDeepLink(navigate)
    drainPending()
    window.addEventListener("focus", drainPending)
    return () => {
      alive = false
      unsub()
      window.removeEventListener("focus", drainPending)
    }
  }, [router])

  // Surface SAS brute-force lockout security alerts globally.
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    return bridge.pairings.onEvent((ev) => {
      if (ev.type === "lockout") {
        const minutes = Math.max(1, Math.ceil((ev.retry_after_seconds ?? 600) / 60))
        toast.warning(t("desktop.sasLockoutToast", { minutes }))
      }
    })
  }, [t])

  return <KeychainAccessDialog />
}
