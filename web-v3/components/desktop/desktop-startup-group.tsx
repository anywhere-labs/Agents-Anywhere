"use client"

// Desktop login-item startup preferences (Launch at Login + Silent Tray Launch), hosted under
// Settings › This App › General on Desktop. Completely inert on Web.

import { useEffect, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { getDesktopBridge } from "@/lib/platform/desktop"

export function DesktopStartupGroup() {
  const { t } = useI18n()
  const bridge = getDesktopBridge()
  const [loaded, setLoaded] = useState(false)
  const [openAtLogin, setOpenAtLogin] = useState(false)
  const [silentLaunch, setSilentLaunch] = useState(true)
  const [supported, setSupported] = useState(true)
  const [requiresApproval, setRequiresApproval] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (!alive) return
        setOpenAtLogin(Boolean(s.openAtLogin))
        setSilentLaunch(s.silentLaunch !== false)
        setSupported(s.loginItemSupported !== false)
        setRequiresApproval(Boolean(s.loginItemRequiresApproval))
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

  const updateStartup = async (patch: { openAtLogin?: boolean; silentLaunch?: boolean }) => {
    if (!bridge.settings.update) return
    const prevOpen = openAtLogin
    const prevSilent = silentLaunch
    if (patch.openAtLogin !== undefined) setOpenAtLogin(patch.openAtLogin)
    if (patch.silentLaunch !== undefined) setSilentLaunch(patch.silentLaunch)
    setBusy(true)
    try {
      const updated = await bridge.settings.update(patch)
      setOpenAtLogin(Boolean(updated.openAtLogin))
      setSilentLaunch(updated.silentLaunch !== false)
      setSupported(updated.loginItemSupported !== false)
      setRequiresApproval(Boolean(updated.loginItemRequiresApproval))
    } catch (err) {
      setOpenAtLogin(prevOpen)
      setSilentLaunch(prevSilent)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const isMac = bridge.platform === "darwin"

  return (
    <Group title={t("desktop.startupSection")}>
      <Card>
        <Row
          label={t("desktop.openAtLogin")}
          hint={
            !supported
              ? t("desktop.openAtLoginUnsupported")
              : requiresApproval
                ? t("desktop.openAtLoginApproval")
                : t("desktop.openAtLoginHint")
          }
        >
          <Switch
            checked={openAtLogin}
            disabled={!loaded || !supported || busy}
            aria-label={t("desktop.openAtLogin")}
            onCheckedChange={(checked) => void updateStartup({ openAtLogin: Boolean(checked) })}
          />
        </Row>
        {supported && (
          <Row
            label={t("desktop.silentLaunch")}
            hint={isMac ? t("desktop.silentLaunchHintMac") : t("desktop.silentLaunchHint")}
          >
            <Switch
              checked={silentLaunch}
              disabled={!loaded || !openAtLogin || busy}
              aria-label={t("desktop.silentLaunch")}
              onCheckedChange={(checked) => void updateStartup({ silentLaunch: Boolean(checked) })}
            />
          </Row>
        )}
      </Card>
    </Group>
  )
}
