"use client"

// Desktop native translucent sidebar rows (Windows 11 Mica / optional Acrylic, macOS under-window blur),
// hosted inside Settings › This App › General › Appearance & Language on Desktop.
// Completely inert on Web and Linux.
import { useEffect, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Switch } from "@/components/ui/switch"
import { Row } from "@/components/workbench/settings-parts"
import type { MessageKey } from "@/lib/i18n"
import {
  getDesktopBridge,
  type DesktopSidebarTranslucencyLevel,
  type DesktopSidebarTranslucencyMaterial,
} from "@/lib/platform/desktop"
import {
  applySidebarTranslucencyToDocument,
  DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL,
  DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL,
  normalizeSidebarTranslucencyLevel,
  normalizeSidebarTranslucencyMaterial,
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

const MATERIAL_OPTIONS: readonly {
  material: DesktopSidebarTranslucencyMaterial
  labelKey: MessageKey
}[] = [
  { material: "mica", labelKey: "desktop.sidebarTranslucencyMaterialMica" },
  { material: "acrylic", labelKey: "desktop.sidebarTranslucencyMaterialAcrylic" },
]

export function DesktopSidebarTranslucencyRows() {
  const { t } = useI18n()
  const bridge = getDesktopBridge()
  const isWin = bridge?.platform === "win32"
  const cached = readCachedSidebarTranslucency()
  const [loaded, setLoaded] = useState(false)
  const [enabled, setEnabled] = useState(cached?.enabled ?? true)
  const [level, setLevel] = useState<DesktopSidebarTranslucencyLevel>(
    cached?.level ?? DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL
  )
  const [material, setMaterial] = useState<DesktopSidebarTranslucencyMaterial>(
    cached?.material ?? DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL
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
        const nextMaterial = normalizeSidebarTranslucencyMaterial(s.sidebarTranslucencyMaterial)
        setSupported(nextSupported)
        setEnabled(nextEnabled)
        setLevel(nextLevel)
        setMaterial(nextMaterial)
        setLoaded(true)
        applySidebarTranslucencyToDocument(
          document,
          {
            enabled: nextSupported && nextEnabled,
            level: nextLevel,
            ...(bridge.platform === "win32" ? { material: nextMaterial } : {}),
          },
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
    sidebarTranslucencyMaterial?: DesktopSidebarTranslucencyMaterial
  }) => {
    if (!bridge.settings.update) return
    const prevEnabled = enabled
    const prevLevel = level
    const prevMaterial = material
    const nextEnabled = patch.sidebarTranslucency ?? enabled
    const nextLevel = patch.sidebarTranslucencyLevel ?? level
    const nextMaterial = patch.sidebarTranslucencyMaterial ?? material
    setEnabled(nextEnabled)
    setLevel(nextLevel)
    setMaterial(nextMaterial)
    applySidebarTranslucencyToDocument(document, {
      enabled: supported && nextEnabled,
      level: nextLevel,
      ...(isWin ? { material: nextMaterial } : {}),
    })
    setBusy(true)
    try {
      const updated = await bridge.settings.update(patch)
      const resolvedSupported =
        typeof updated.sidebarTranslucencySupported === "boolean"
          ? updated.sidebarTranslucencySupported
          : supported
      const resolvedEnabled = updated.sidebarTranslucency !== false
      const resolvedLevel = normalizeSidebarTranslucencyLevel(updated.sidebarTranslucencyLevel)
      const resolvedMaterial = normalizeSidebarTranslucencyMaterial(updated.sidebarTranslucencyMaterial)
      setSupported(resolvedSupported)
      setEnabled(resolvedEnabled)
      setLevel(resolvedLevel)
      setMaterial(resolvedMaterial)
      applySidebarTranslucencyToDocument(document, {
        enabled: resolvedSupported && resolvedEnabled,
        level: resolvedLevel,
        ...(isWin ? { material: resolvedMaterial } : {}),
      })
    } catch (err) {
      setEnabled(prevEnabled)
      setLevel(prevLevel)
      setMaterial(prevMaterial)
      applySidebarTranslucencyToDocument(document, {
        enabled: supported && prevEnabled,
        level: prevLevel,
        ...(isWin ? { material: prevMaterial } : {}),
      })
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
      {isWin && supported && enabled && (
        <Row
          label={t("desktop.sidebarTranslucencyMaterial")}
          hint={t("desktop.sidebarTranslucencyMaterialHint")}
        >
          <div
            role="group"
            aria-label={t("desktop.sidebarTranslucencyMaterial")}
            className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1"
          >
            {MATERIAL_OPTIONS.map((opt) => (
              <button
                key={opt.material}
                type="button"
                data-translucency-material={opt.material}
                aria-pressed={material === opt.material}
                disabled={!loaded || busy}
                onClick={() => void updateTranslucency({ sidebarTranslucencyMaterial: opt.material })}
                className={cn(
                  "flex h-7 items-center rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
                  material === opt.material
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
