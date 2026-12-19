"use client"

// Settings › Account & Cloud › Orches:
//   1. Orches sidebar entry toggle + Desktop one-click `orches` CLI & Skill install
//   2. MCP tool server mounting (Agents Anywhere `/mcp` + external Streamable HTTP MCPs)
//   3. When Experimental Orches Browser Assistant is enabled (in Developer Options):
//      1-line signpost to Model Credentials + /Orches Drive shortcut + Sync PIN shortcut
//   4. Bottom cross-layer signpost to Device Settings › External Tool Control
// Experimental feature flags live in Settings › This App › Developer Options;
// Tokens Anywhere and custom model credentials live exclusively in Settings › Account & Cloud › Model Credentials;
// Account Cloud Sync Passphrase (PIN) lives exclusively in Settings › Account & Cloud › Sync Encryption (PIN).

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ArrowRightIcon,
  BookOpenIcon,
  CloudIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LayersIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  PlugIcon,
  PlusIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { DeviceSettingsSignpost } from "@/components/workbench/device-settings-signpost"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { MCP_SCOPE_LABELS } from "@/lib/workbench/mcp-scopes"
import { provisionBuiltInAssistantMcpToken } from "@/lib/api/control-http"
import { isLocalMcpAvailable, isOrchesLocalMcpEnabled } from "@/lib/assistant/local-mcp"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import { getDesktopBridge, type DesktopCliStatus } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AssistantMcpServerConfig } from "@/lib/storage/idb"
import type { McpScope } from "@/lib/types/v3"

const ALL_MCP_SCOPES: { scope: McpScope; defaultChecked: boolean }[] = [
  { scope: "devices:read", defaultChecked: true },
  { scope: "sessions:read", defaultChecked: true },
  { scope: "sessions:write", defaultChecked: true },
  { scope: "approvals:answer", defaultChecked: false },
]

export function OrchesSettings({
  onClose,
  driveEnabled = false,
  onOpenSyncPin,
  onOpenProviders,
}: {
  onClose: () => void
  driveEnabled?: boolean
  onOpenSyncPin?: () => void
  onOpenProviders?: () => void
}) {
  const { t } = useI18n()
  const {
    activeAccount,
    desktopState,
    devices,
    deviceTrusts,
    preferences,
    getFreshAccessToken,
    refreshDesktopState,
    setOrchesEnabled,
    updatePreferences,
  } = useWorkbench()
  const desktopBridge = getDesktopBridge()
  const desktopStatus = desktopState?.status ?? null
  const isSignedIn = Boolean(activeAccount || desktopStatus?.logged_in)
  const showLocalMcpRow = Boolean(!isSignedIn && desktopBridge && desktopStatus)
  const localMcpDeviceEnabled = isLocalMcpAvailable(desktopStatus)
  const localMcpOrchesEnabled = isOrchesLocalMcpEnabled(preferences, desktopStatus, isSignedIn)
  const localMcpDeviceName = desktopStatus?.device_name || t("desktop.thisComputer")
  const [localMcpBusy, setLocalMcpBusy] = useState(false)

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

  const toggleLocalMcpInOrches = async (checked: boolean) => {
    if (!desktopBridge) return
    setLocalMcpBusy(true)
    try {
      if (checked && !localMcpDeviceEnabled) {
        if (desktopBridge.auth.setMcpPolicy) {
          await desktopBridge.auth.setMcpPolicy({ allowLocalMcp: true })
        } else {
          await desktopBridge.auth.setMcp(true)
        }
        await refreshDesktopState()
      }
      await updatePreferences({ assistantLocalMcpEnabled: checked })
      resetMcpSessions()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLocalMcpBusy(false)
    }
  }
  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const { encryptionEnabled, encryptionUnlocked } = useAssistant()

  // MCP Mount Dialog & External MCP (exclude any E2EE or locally pinned encrypted devices)
  const normalDevices = useMemo(
    () => devices.filter((d) => !isDeviceEncrypted(d, deviceTrusts[d.id])),
    [deviceTrusts, devices]
  )
  const [mountOpen, setMountOpen] = useState(false)
  const [mountDeviceIds, setMountDeviceIds] = useState<string[]>([])
  const [mountScopes, setMountScopes] = useState<McpScope[]>(["devices:read", "sessions:read", "sessions:write"])
  const [mountingAa, setMountingAa] = useState(false)

  const [extMcpName, setExtMcpName] = useState("")
  const [extMcpUrl, setExtMcpUrl] = useState("")
  const [extMcpToken, setExtMcpToken] = useState("")

  const handleMountAaMcp = async () => {
    if (!activeAccount || mountDeviceIds.length === 0 || mountScopes.length === 0) {
      toast.error(t("assistant.mountSelectRequired"))
      return
    }
    setMountingAa(true)
    try {
      const token = await getFreshAccessToken()
      const provisioned = await provisionBuiltInAssistantMcpToken(activeAccount.serverUrl, token, {
        scopes: mountScopes,
        deviceIds: mountDeviceIds,
      })
      const entry: AssistantMcpServerConfig = {
        id: `aa-mcp-${Date.now()}`,
        name: "Agents Anywhere /mcp",
        url: provisioned.mcpUrl,
        token: provisioned.accessToken,
        tokenExpiresAt: Date.now() + provisioned.expiresIn * 1000,
        enabled: true,
        isBuiltInAA: true,
      }
      const rest = preferences.assistantMcpServers.filter((s) => !s.isBuiltInAA)
      await updatePreferences({ assistantMcpServers: [entry, ...rest] })
      setMountOpen(false)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setMountingAa(false)
    }
  }

  const handleAddExternalMcp = async () => {
    if (!extMcpName.trim() || !extMcpUrl.trim()) return
    const entry: AssistantMcpServerConfig = {
      id: `mcp-${Date.now()}`,
      name: extMcpName.trim(),
      url: extMcpUrl.trim(),
      token: extMcpToken.trim() || undefined,
      enabled: true,
    }
    await updatePreferences({
      assistantMcpServers: [...preferences.assistantMcpServers, entry],
    })
    setExtMcpName("")
    setExtMcpUrl("")
    setExtMcpToken("")
    toast.success(t("common.saved"))
  }

  const toggleMcpServer = async (id: string, enabled: boolean) => {
    await updatePreferences({
      assistantMcpServers: preferences.assistantMcpServers.map((s) => (s.id === id ? { ...s, enabled } : s)),
    })
  }

  const removeMcpServer = async (id: string) => {
    await updatePreferences({
      assistantMcpServers: preferences.assistantMcpServers.filter((s) => s.id !== id),
    })
  }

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
              <Button size="sm" variant={cliStatus?.installed && cliStatus.upToDate ? "outline" : "default"} disabled={cliBusy} onClick={() => void handleInstallCli()}>
                {cliBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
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
                  <code className="min-w-0 flex-1 truncate font-mono text-foreground" title={cliStatus.pathExportLine}>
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
                      count: (Array.isArray(cliStatus.skillTargets) ? cliStatus.skillTargets : []).filter((s) => s.installed).length,
                    })
                  : t("orches.skillCardDesc")
              }
            >
              <Button size="sm" variant="outline" disabled={skillBusy} onClick={() => void handleInstallSkill()}>
                {skillBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <BookOpenIcon className="size-3.5" />}
                {t("orches.installSkillBtn")}
              </Button>
            </Row>
          </Card>
        </Group>
      )}

      {orchesEnabled && (
        <>
          {/* MCP Tool Servers */}
          <Group
            title={t("assistant.mcpTitle")}
            description={t("assistant.mcpDesc")}
            action={
              activeAccount ? (
                <Button
                  size="sm"
                  onClick={() => {
                    setMountDeviceIds(normalDevices.map((d) => d.id))
                    setMountScopes(["devices:read", "sessions:read", "sessions:write"])
                    setMountOpen(true)
                  }}
                >
                  <PlugIcon className="size-3.5" />
                  {t("assistant.mountAaMcp")}
                </Button>
              ) : undefined
            }
          >
            <Card>
              {showLocalMcpRow && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground">{localMcpDeviceName}</p>
                      <Badge variant="secondary">{t("assistant.localMcpBadge")}</Badge>
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {localMcpDeviceEnabled && desktopStatus?.mcp_url
                        ? desktopStatus.mcp_url
                        : t("assistant.localMcpDeviceDisabled")}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch
                      checked={localMcpOrchesEnabled}
                      disabled={localMcpBusy}
                      aria-label={localMcpDeviceName}
                      onCheckedChange={(checked) => void toggleLocalMcpInOrches(Boolean(checked))}
                    />
                  </div>
                </div>
              )}
              {preferences.assistantMcpServers.map((srv) => (
                <div key={srv.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground">{srv.name}</p>
                      {srv.isBuiltInAA && <Badge variant="secondary">AA /mcp</Badge>}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{srv.url}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch
                      checked={srv.enabled}
                      onCheckedChange={(checked) => void toggleMcpServer(srv.id, Boolean(checked))}
                    />
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("common.delete")}
                      onClick={() => void removeMcpServer(srv.id)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
              <div className="space-y-3 py-3.5">
                <p className="text-xs font-medium text-muted-foreground">{t("assistant.addExternalMcp")}</p>
                <div className="grid gap-2.5 sm:grid-cols-[1fr_2fr]">
                  <Input
                    value={extMcpName}
                    onChange={(e) => setExtMcpName(e.target.value)}
                    placeholder={t("assistant.mcpServerNamePlaceholder")}
                  />
                  <Input
                    value={extMcpUrl}
                    onChange={(e) => setExtMcpUrl(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                  />
                </div>
                <PasswordInput
                  value={extMcpToken}
                  onChange={(e) => setExtMcpToken(e.target.value)}
                  placeholder={t("assistant.mcpBearerPlaceholder")}
                  showLabel={t("common.showPassword")}
                  hideLabel={t("common.hidePassword")}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!extMcpName.trim() || !extMcpUrl.trim()}
                  onClick={() => void handleAddExternalMcp()}
                >
                  <PlusIcon className="size-3.5" />
                  {t("assistant.addExternalMcp")}
                </Button>
              </div>
            </Card>
          </Group>

          {orchesAssistantEnabled && (
            <>
              {(onOpenProviders || (activeAccount && (driveEnabled || onOpenSyncPin))) && (
                <Group>
                  <Card>
                    {onOpenProviders && (
                      <Row
                        label={t("providers.orchesSignpostLabel")}
                        hint={t("providers.orchesSignpostHint")}
                      >
                        <Button variant="outline" size="sm" onClick={onOpenProviders}>
                          <LayersIcon className="size-3.5" aria-hidden="true" />
                          {t("providers.orchesSignpostAction")}
                          <ArrowRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
                        </Button>
                      </Row>
                    )}
                    {activeAccount && driveEnabled && (
                      <Row label="/Orches" hint={t("assistant.openOrchesFiles")}>
                        <Button
                          variant="outline"
                          size="sm"
                          render={<Link href="/drive?path=%2FOrches" onClick={onClose} />}
                          nativeButton={false}
                        >
                          <CloudIcon className="size-3.5" />
                          {t("settings.openDrive")}
                          <ExternalLinkIcon className="size-3.5" />
                        </Button>
                      </Row>
                    )}
                    {activeAccount && onOpenSyncPin && (
                      <Row
                        label={t("settings.nav.syncPin")}
                        hint={
                          encryptionEnabled
                            ? encryptionUnlocked
                              ? t("providers.syncStripEncrypted")
                              : t("syncPin.lockedDesc")
                            : t("orches.syncPinShortcutHint")
                        }
                      >
                        <Button variant="outline" size="sm" onClick={onOpenSyncPin}>
                          {encryptionEnabled ? (
                            encryptionUnlocked ? (
                              <LockOpenIcon className="size-3.5 text-success" aria-hidden="true" />
                            ) : (
                              <LockIcon className="size-3.5 text-warning" aria-hidden="true" />
                            )
                          ) : (
                            <LockIcon className="size-3.5" aria-hidden="true" />
                          )}
                          {encryptionEnabled && !encryptionUnlocked
                            ? t("providers.unlockAction")
                            : t("providers.manageSyncPin")}
                          <ArrowRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
                        </Button>
                      </Row>
                    )}
                  </Card>
                </Group>
              )}
            </>
          )}
        </>
      )}

      <DeviceSettingsSignpost
        targetTab="permissions"
        description={t("settings.signpost.mcpToDeviceDesc")}
        actionLabel={t("settings.signpost.openDevicePermissions")}
        onNavigate={onClose}
      />

      {/* One-click mount AA /mcp Dialog */}
      <Dialog open={mountOpen} onOpenChange={setMountOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("assistant.mountAaMcp")}</DialogTitle>
            <DialogDescription>{t("assistant.mountAaMcpDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("devices.title")}</p>
              {normalDevices.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("devices.empty")}</p>
              ) : (
                normalDevices.map((dev) => (
                  <label key={dev.id} className="flex cursor-pointer items-center gap-2.5 text-sm">
                    <Checkbox
                      checked={mountDeviceIds.includes(dev.id)}
                      onCheckedChange={(v) =>
                        setMountDeviceIds((prev) =>
                          v ? [...new Set([...prev, dev.id])] : prev.filter((id) => id !== dev.id)
                        )
                      }
                    />
                    <span>{dev.name}</span>
                  </label>
                ))
              )}
            </div>
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("assistant.scopes")}</p>
              {ALL_MCP_SCOPES.map(({ scope }) => {
                const labelKey = MCP_SCOPE_LABELS[scope]
                return (
                  <label key={scope} className="flex cursor-pointer items-center gap-2.5 text-sm">
                    <Checkbox
                      checked={mountScopes.includes(scope)}
                      onCheckedChange={(v) =>
                        setMountScopes((prev) =>
                          v ? [...new Set([...prev, scope])] : prev.filter((s) => s !== scope)
                        )
                      }
                    />
                    <span className="text-foreground">{labelKey ? t(labelKey) : scope}</span>
                    <span className="font-mono text-xs text-muted-foreground">{scope}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMountOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={mountingAa} onClick={() => void handleMountAaMcp()}>
              {mountingAa ? t("common.loading") : t("assistant.mountAaMcpConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
