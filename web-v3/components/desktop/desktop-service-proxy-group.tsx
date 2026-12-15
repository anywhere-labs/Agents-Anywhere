"use client"

// Desktop Agents Anywhere service proxy settings (login, tunnel, Cloud Drive, updates — never Agents),
// hosted under Settings › This App › General on Desktop. Accessible offline and before sign-in.

import { useEffect, useState } from "react"
import { toast } from "sonner"

import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { ProxyConfigCard, validateProxyUrlClient } from "@/components/workbench/proxy-controls"
import { Group } from "@/components/workbench/settings-parts"
import { getDesktopBridge, type DesktopProxyMode } from "@/lib/platform/desktop"

interface SavedProxyState {
  mode: DesktopProxyMode
  url: string
  noProxy: string
}

const DEFAULT_SAVED: SavedProxyState = { mode: "system", url: "", noProxy: "" }

export function DesktopServiceProxyGroup({ onNavigateHelp }: { onNavigateHelp?: () => void } = {}) {
  const { t } = useI18n()
  const bridge = getDesktopBridge()
  const [loaded, setLoaded] = useState(false)
  const [saved, setSaved] = useState<SavedProxyState>(DEFAULT_SAVED)
  const [mode, setMode] = useState<DesktopProxyMode>("system")
  const [url, setUrl] = useState("")
  const [noProxy, setNoProxy] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (!alive) return
        const nextMode: DesktopProxyMode =
          s.serviceProxyMode === "direct" || s.serviceProxyMode === "custom" ? s.serviceProxyMode : "system"
        const nextUrl = s.serviceProxyUrl ?? ""
        const nextNoProxy = s.serviceProxyNoProxy ?? ""
        setSaved({ mode: nextMode, url: nextUrl, noProxy: nextNoProxy })
        setMode(nextMode)
        setUrl(nextUrl)
        setNoProxy(nextNoProxy)
        setLoaded(true)
      })
      .catch(() => {
        if (alive) setLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [bridge])

  if (!bridge) return null

  const applyUpdate = async (next: SavedProxyState) => {
    if (!bridge.settings.update) return
    setSaving(true)
    setError(null)
    try {
      const updated = await bridge.settings.update({
        serviceProxyMode: next.mode,
        serviceProxyUrl: next.url.trim() ? next.url.trim() : null,
        serviceProxyNoProxy: next.noProxy.trim() ? next.noProxy.trim() : null,
      })
      const persisted: SavedProxyState = {
        mode:
          updated.serviceProxyMode === "direct" || updated.serviceProxyMode === "custom"
            ? updated.serviceProxyMode
            : "system",
        url: updated.serviceProxyUrl ?? "",
        noProxy: updated.serviceProxyNoProxy ?? "",
      }
      setSaved(persisted)
      setMode(persisted.mode)
      setUrl(persisted.url)
      setNoProxy(persisted.noProxy)
      toast.success(t("proxy.saved"))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg)
    } finally {
      setSaving(false)
    }
  }

  const handleModeChange = (nextMode: DesktopProxyMode) => {
    setError(null)
    setMode(nextMode)
    if (nextMode === "custom") return
    if (nextMode === saved.mode) return
    void applyUpdate({ mode: nextMode, url: saved.url, noProxy: saved.noProxy })
  }

  const handleSaveCustom = () => {
    const invalid = validateProxyUrlClient(url)
    if (invalid === "required") {
      setError(t("proxy.urlRequired"))
      return
    }
    if (invalid === "invalid") {
      setError(t("proxy.urlInvalid"))
      return
    }
    void applyUpdate({ mode: "custom", url: url.trim(), noProxy: noProxy.trim() })
  }

  const customDirty =
    mode === "custom" &&
    (saved.mode !== "custom" || url.trim() !== saved.url.trim() || noProxy.trim() !== saved.noProxy.trim())

  const modeHint =
    mode === "system"
      ? t("proxy.serviceHintSystem")
      : mode === "direct"
        ? t("proxy.serviceHintDirect")
        : t("proxy.serviceHintCustom")

  return (
    <Group
      title={t("proxy.serviceTitle")}
      description={
        <>
          {t("proxy.serviceDesc")}
          <HelpLearnMoreLink href="/help/proxies#why-isolated" onNavigate={onNavigateHelp} />
        </>
      }
    >
      <ProxyConfigCard
        idPrefix="desktop-service"
        mode={mode}
        url={url}
        noProxy={noProxy}
        disabled={!loaded}
        saving={saving}
        dirty={customDirty}
        error={error}
        modeHint={modeHint}
        onModeChange={handleModeChange}
        onUrlChange={(nextUrl) => {
          setUrl(nextUrl)
          if (error) setError(null)
        }}
        onNoProxyChange={setNoProxy}
        onSaveCustom={handleSaveCustom}
      />
    </Group>
  )
}
