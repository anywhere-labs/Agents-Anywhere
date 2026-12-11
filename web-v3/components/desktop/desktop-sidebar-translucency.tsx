"use client"

// Desktop native translucent sidebar rows (Windows 11 Mica / macOS under-window blur),
// hosted inside Settings › This App › General › Appearance & Language on Desktop.
// Completely inert on Web and Linux.
import { useEffect, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Switch } from "@/components/ui/switch"
import { Row } from "@/components/workbench/settings-parts"
import type { MessageKey } from "@/lib/i18n"
import { getDesktopBridge, type DesktopSidebarTranslucencyLevel } from "@/lib/platform/desktop"
import {
  applySidebarTranslucencyToDocument,
  DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL,
  normalizeSidebarTranslucencyLevel,
  readCachedSidebarTranslucency,
} from "@/lib/platform/sidebar-translucency"
import { cn } from "@/lib/utils"

const LEVEL_OPTIONS: readonly {
  level: DesktopSidebarTranslucencyLevel
  labelKey: MessageKey
}[] = [
  { level: 10, labelKey: "desktop.sidebarTranslucencySubtle" },
  { level: 20, labelKey: "desktop.sidebarTranslucencyBalanced" },
  { level: 30, labelKey: "desktop.sidebarTranslucencyAiry" },
]

export function DesktopSidebarTranslucencyRows() {
  const { t } = useI18n()
  const bridge = getDesktopBridge()
  const cached = readCachedSidebarTranslucency()
  const [loaded, setLoaded] = useState(false)
  const [enabled, setEnabled] = useState(cached?.enabled ?? true)
  const [level, setLevel] = useState<DesktopSidebarTranslucencyLevel>(
    cached?.level ?? DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL
  )
  const [supported, setSupported] = useState(bridge?.platform === "darwin" || bridge?.platform === "win32")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!bridge || (bridge.platform !== "darwin" && bridge.platform !== "win32")) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (!alive) return
        const nextSupported =
          typeof s.sidebarTranslucencySupported === "boolean"
            ? s.sidebarTranslucencySupported
            : bridge.platform === "darwin"
        const nextEnabled = s.sidebarTranslucency !== false
        const nextLevel = normalizeSidebarTranslucencyLevel(s.sidebarTranslucencyLevel)
        setSupported(nextSupported)
        setEnabled(nextEnabled)
        setLevel(nextLevel)
        setLoaded(true)
        applySidebarTranslucencyToDocument(
          document,
          { enabled: nextSupported && nextEnabled, level: nextLevel },
          { notify: false }
        )
      })
      .catch(() => {
        if (alive) setLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [bridge])

  if (!bridge || (bridge.platform !== "darwin" && bridge.platform !== "win32")) return null

  const updateTranslucency = async (patch: {
    sidebarTranslucency?: boolean
    sidebarTranslucencyLevel?: DesktopSidebarTranslucencyLevel
  }) => {
    if (!bridge.settings.update) return
    const prevEnabled = enabled
    const prevLevel = level
    const nextEnabled = patch.sidebarTranslucency ?? enabled
    const nextLevel = patch.sidebarTranslucencyLevel ?? level
    setEnabled(nextEnabled)
    setLevel(nextLevel)
    applySidebarTranslucencyToDocument(document, { enabled: supported && nextEnabled, level: nextLevel })
    setBusy(true)
    try {
      const updated = await bridge.settings.update(patch)
      const resolvedSupported =
        typeof updated.sidebarTranslucencySupported === "boolean"
          ? updated.sidebarTranslucencySupported
          : supported
      const resolvedEnabled = updated.sidebarTranslucency !== false
      const resolvedLevel = normalizeSidebarTranslucencyLevel(updated.sidebarTranslucencyLevel)
      setSupported(resolvedSupported)
      setEnabled(resolvedEnabled)
      setLevel(resolvedLevel)
      applySidebarTranslucencyToDocument(document, {
        enabled: resolvedSupported && resolvedEnabled,
        level: resolvedLevel,
      })
    } catch (err) {
      setEnabled(prevEnabled)
      setLevel(prevLevel)
      applySidebarTranslucencyToDocument(document, { enabled: supported && prevEnabled, level: prevLevel })
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Row
        label={t("desktop.sidebarTranslucency")}
        hint={
          !supported
            ? t("desktop.sidebarTranslucencyUnsupportedWin")
            : t("desktop.sidebarTranslucencyHint")
        }
      >
        <Switch
          checked={supported && enabled}
          disabled={!loaded || !supported || busy}
          aria-label={t("desktop.sidebarTranslucency")}
          onCheckedChange={(checked) => void updateTranslucency({ sidebarTranslucency: Boolean(checked) })}
        />
      </Row>
      {supported && enabled && (
        <Row
          label={t("desktop.sidebarTranslucencyLevel")}
          hint={t("desktop.sidebarTranslucencyLevelHint")}
        >
          <div
            role="group"
            aria-label={t("desktop.sidebarTranslucencyLevel")}
            className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1"
          >
            {LEVEL_OPTIONS.map((opt) => (
              <button
                key={opt.level}
                type="button"
                data-translucency-level={opt.level}
                aria-pressed={level === opt.level}
                disabled={!loaded || busy}
                onClick={() => void updateTranslucency({ sidebarTranslucencyLevel: opt.level })}
                className={cn(
                  "flex h-7 items-center rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
                  level === opt.level
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
        </Row>
      )}
    </>
  )
}
