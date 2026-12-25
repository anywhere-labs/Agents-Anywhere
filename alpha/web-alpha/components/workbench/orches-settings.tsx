"use client"

// Settings › Account & Cloud › Orches:
//   1. Orches sidebar entry toggle + Desktop one-click `orches` CLI & Skill install
//   2. Bottom cross-layer signpost to Device Settings › External Tool Control

import { useCallback, useEffect, useState } from "react"
import { BookOpenIcon, DownloadIcon, LoaderCircleIcon, TerminalIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { DeviceSettingsSignpost } from "@/components/workbench/device-settings-signpost"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { getDesktopBridge, type DesktopCliStatus } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

export function OrchesSettings({
  onClose,
}: {
  onClose: () => void
  driveEnabled?: boolean
  onOpenSyncPin?: () => void
  onOpenProviders?: () => void
}) {
  const { t } = useI18n()
  const { preferences, setOrchesEnabled } = useWorkbench()
  const desktopBridge = getDesktopBridge()
  const hasDesktopCli = Boolean(desktopBridge?.cli)

  const [cliStatus, setCliStatus] = useState<DesktopCliStatus | null>(null)
  const [cliError, setCliError] = useState<string | null>(null)
  const [cliBusy, setCliBusy] = useState(false)
  const [confirmUninstallCli, setConfirmUninstallCli] = useState(false)
  const [skillBusy, setSkillBusy] = useState(false)

  const refreshCli = useCallback(async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliError(null)
    try {
      setCliStatus(await cliApi.getStatus())
    } catch (err) {
      setCliError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (!hasDesktopCli) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void refreshCli()
    })
    return () => {
      alive = false
    }
  }, [hasDesktopCli, refreshCli])

  const handleInstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliBusy(true)
    setCliError(null)
    try {
      const res = await cliApi.install()
      setCliStatus(res.status)
      if (!res.ok) toast.error(res.error ?? t("orches.cliInstallFailed"))
      else toast.success(t("orches.installPathSuccess", { dir: res.status.binDir }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCliBusy(false)
    }
  }

  const handleUninstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliBusy(true)
    try {
      const res = await cliApi.uninstall()
      setCliStatus(res.status)
      if (!res.ok) {
        toast.error(res.error ?? t("orches.cliUninstallFailed"))
      } else {
        setConfirmUninstallCli(false)
        toast.success(t("orches.uninstallPathSuccess"))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCliBusy(false)
    }
  }

  const handleInstallSkill = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setSkillBusy(true)
    try {
      const res = await cliApi.installSkill()
      setCliStatus(res.status)
      if (!res.ok) toast.error(res.error ?? t("orches.skillInstallFailed"))
      else toast.success(t("orches.skillInstallSuccess", { count: res.entries.length }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSkillBusy(false)
    }
  }

  const orchesEnabled = preferences.orchesEnabled !== false

  return (
    <>
      <Group>
        <Card>
          <Row label={t("settings.orchesEnabled")} hint={t("settings.orchesEnabledDesc")}>
            <Switch
              checked={orchesEnabled}
              aria-label={t("settings.orchesEnabled")}
              onCheckedChange={(checked) => void setOrchesEnabled(Boolean(checked))}
            />
          </Row>
        </Card>
      </Group>

      {orchesEnabled && hasDesktopCli && (
        <Group title={t("orches.settingsCliTitle")} description={t("orches.settingsCliDesc")}>
          <Card>
            <Row
              label={
                <span className="inline-flex items-center gap-2">
                  <TerminalIcon className="size-3.5 text-muted-foreground" />
                  <span>{t("orches.installCardTitle")}</span>
                </span>
              }
              hint={
                cliError && !cliStatus
                  ? `${t("orches.cliStatusFailed")} (${cliError})`
                  : cliStatus
                    ? cliStatus.installed && cliStatus.upToDate
                      ? `${t("orches.installDesktopReady")} (${cliStatus.binDir})`
                      : cliStatus.installed
                        ? `${t("orches.installDesktopUpdateNeeded")} (${cliStatus.binDir})`
                        : t("orches.installDesktopNotInstalled")
                    : t("common.loading")
              }
            >
              {cliError && !cliStatus && (
                <Button size="sm" variant="outline" onClick={() => void refreshCli()}>
                  {t("wb.retry")}
                </Button>
              )}
              <Button
                size="sm"
                variant={cliStatus?.installed && cliStatus.upToDate ? "outline" : "default"}
                disabled={cliBusy}
                onClick={() => void handleInstallCli()}
              >
                {cliBusy ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : (
                  <DownloadIcon className="size-3.5" />
                )}
                {cliStatus?.installed ? t("orches.updatePathBtn") : t("orches.installPathBtn")}
              </Button>
              {(cliStatus?.installed ||
                cliStatus?.commands?.orches?.managed ||
                cliStatus?.commands?.anywhereCli?.managed) && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("orches.uninstallPathBtn")}
                  className="text-muted-foreground hover:text-destructive"
                  disabled={cliBusy}
                  onClick={() => setConfirmUninstallCli(true)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              )}
            </Row>
            {cliStatus?.installed &&
              (cliStatus.needsShellRestart || !cliStatus.inPath) &&
              cliStatus.pathExportLine && (
                <div className="flex flex-wrap items-center gap-2 py-2.5 text-xs">
                  <span className="text-warning">{t("orches.pathConfigLabel")}</span>
                  <code
                    className="min-w-0 flex-1 truncate font-mono text-foreground"
                    title={cliStatus.pathExportLine}
                  >
                    {cliStatus.pathExportLine}
                  </code>
                  <CopyButton
                    value={cliStatus.pathExportLine}
                    copyLabel={t("orches.copyCommandAria", { cmd: cliStatus.pathExportLine })}
                    copyFailedLabel={t("orches.copyFailed")}
                  />
                </div>
              )}
            <Row
              label={
                <span className="inline-flex items-center gap-2">
                  <BookOpenIcon className="size-3.5 text-muted-foreground" />
                  <span>{t("orches.skillCardTitle")}</span>
                </span>
              }
              hint={
                cliStatus
                  ? t("orches.skillInstalledCount", {
                      count: (Array.isArray(cliStatus.skillTargets)
                        ? cliStatus.skillTargets
                        : []
                      ).filter((s) => s.installed).length,
                    })
                  : t("orches.skillCardDesc")
              }
            >
              <Button
                size="sm"
                variant="outline"
                disabled={skillBusy}
                onClick={() => void handleInstallSkill()}
              >
                {skillBusy ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : (
                  <BookOpenIcon className="size-3.5" />
                )}
                {t("orches.installSkillBtn")}
              </Button>
            </Row>
          </Card>
        </Group>
      )}

      <DeviceSettingsSignpost
        targetTab="permissions"
        description={t("settings.signpost.mcpToDeviceDesc")}
        actionLabel={t("settings.signpost.openDevicePermissions")}
        onNavigate={onClose}
      />

      <ConfirmDialog
        open={confirmUninstallCli}
        onOpenChange={(next) => {
          if (!cliBusy) setConfirmUninstallCli(next)
        }}
        title={t("orches.uninstallConfirmTitle")}
        description={t("orches.uninstallConfirmDesc")}
        confirmLabel={t("orches.uninstallPathBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={cliBusy}
        onConfirm={() => void handleUninstallCli()}
      />
    </>
  )
}
