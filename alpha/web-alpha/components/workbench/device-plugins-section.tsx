"use client"

// Owner-only Device Settings › Plugins tab (`aa.v3.Agents/list_plugins`, `install_plugin`,
// `uninstall_plugin`, `enable_plugin`, `disable_plugin`, `reload_plugin`, `exit_safe_mode`).
//
// Security & design invariants:
// - Never rendered for collaborators (caller gates with `!isSharedDevice(device)` + Connector enforces ACL).
// - Installing any third-party plugin (.tgz upload <= 4 MiB or local device path) ALWAYS goes through
//   a mandatory `ConfirmDialog` disclosing local code execution before invoking `install_plugin`.
// - Zero `useWorkbench()`, zero `#hex`, strictly semantic tokens & 6-step Anywhere UI type scale.

import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentPluginSummary, DeviceRecord, PluginHostStatus } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const MAX_PLUGIN_UPLOAD_BYTES = 4 * 1024 * 1024

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function pluginStatusDot(status: AgentPluginSummary["status"]): string {
  if (status === "loaded") return "bg-success"
  if (status === "error") return "bg-destructive"
  return "bg-muted-foreground/50"
}

export function DevicePluginsSection({
  tunnelManager,
  device,
  online,
  onPluginsChanged,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  onPluginsChanged?: () => void
}) {
  const { t } = useI18n()
  const pathInputId = useId()
  const fileInputId = useId()
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [plugins, setPlugins] = useState<AgentPluginSummary[] | null>(null)
  const [pluginHost, setPluginHost] = useState<PluginHostStatus | null>(null)
  const [loadNonce, setLoadNonce] = useState(0)
  const targetLoadKey = tunnelManager && device && online ? `${device.id}:${loadNonce}` : null
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const loading = targetLoadKey !== null && loadedKey !== targetLoadKey
  const [unsupported, setUnsupported] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [showSafeModeDetails, setShowSafeModeDetails] = useState(false)

  const [exitingSafeMode, setExitingSafeMode] = useState(false)
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<AgentPluginSummary | null>(null)
  const [uninstalling, setUninstalling] = useState(false)

  const [installMode, setInstallMode] = useState<"archive" | "path">("archive")
  const [sourcePath, setSourcePath] = useState("")
  const [selectedArchive, setSelectedArchive] = useState<{
    name: string
    size: number
    base64: string
  } | null>(null)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  const [confirmInstallOpen, setConfirmInstallOpen] = useState(false)
  const [installing, setInstalling] = useState(false)

  const reload = useCallback(() => {
    setLoadNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!targetLoadKey || !tunnelManager || !device) return
    let alive = true
    void tunnelManager
      .listPlugins(device)
      .then((res) => {
        if (!alive) return
        setUnsupported(false)
        setLoadError(null)
        setPlugins(res.plugins)
        setPluginHost(res.plugin_host)
      })
      .catch((err) => {
        if (!alive) return
        const info = inspectRpcError(err)
        if (info.code === "method_not_found") {
          setUnsupported(true)
          setLoadError(null)
        } else {
          setUnsupported(false)
          setLoadError(info.message)
        }
      })
      .finally(() => {
        if (alive) setLoadedKey(targetLoadKey)
      })
    return () => {
      alive = false
    }
  }, [device, targetLoadKey, tunnelManager])

  const handleExitSafeMode = async () => {
    if (!tunnelManager || !device) return
    setExitingSafeMode(true)
    try {
      const res = await tunnelManager.exitSafeMode(device)
      setPluginHost(res.plugin_host)
      toast.success(t("plugins.safeModeExited"))
      reload()
      onPluginsChanged?.()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setExitingSafeMode(false)
    }
  }

  const handleTogglePlugin = async (plugin: AgentPluginSummary, nextEnabled: boolean) => {
    if (!tunnelManager || !device) return
    setBusyPluginId(plugin.id)
    try {
      const res = nextEnabled
        ? await tunnelManager.enablePlugin(device, plugin.id)
        : await tunnelManager.disablePlugin(device, plugin.id)
      setPlugins((prev) =>
        prev ? prev.map((p) => (p.id === res.plugin.id ? res.plugin : p)) : prev
      )
      onPluginsChanged?.()
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyPluginId((cur) => (cur === plugin.id ? null : cur))
    }
  }

  const handleReloadPlugin = async (plugin: AgentPluginSummary) => {
    if (!tunnelManager || !device) return
    setBusyPluginId(plugin.id)
    try {
      const res = await tunnelManager.reloadPlugin(device, plugin.id)
      setPlugins((prev) =>
        prev ? prev.map((p) => (p.id === res.plugin.id ? res.plugin : p)) : prev
      )
      onPluginsChanged?.()
      toast.success(t("plugins.reloadedToast", { name: res.plugin.name }))
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyPluginId((cur) => (cur === plugin.id ? null : cur))
    }
  }

  const handleConfirmUninstall = async () => {
    if (!tunnelManager || !device || !uninstallTarget) return
    const target = uninstallTarget
    setUninstalling(true)
    try {
      await tunnelManager.uninstallPlugin(device, target.id)
      setUninstallTarget(null)
      toast.success(t("plugins.uninstalledToast", { name: target.name }))
      reload()
      onPluginsChanged?.()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setUninstalling(false)
    }
  }

  const handleArchiveSelected = async (file: File | null) => {
    setArchiveError(null)
    if (!file) {
      setSelectedArchive(null)
      return
    }
    if (file.size > MAX_PLUGIN_UPLOAD_BYTES) {
      setSelectedArchive(null)
      setArchiveError(t("plugins.archiveTooLarge"))
      return
    }
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      setSelectedArchive({
        name: file.name,
        size: file.size,
        base64: bytesToBase64(buf),
      })
    } catch {
      setSelectedArchive(null)
      setArchiveError(t("plugins.archiveReadError"))
    }
  }

  const canRequestInstall =
    online &&
    !installing &&
    (installMode === "archive" ? Boolean(selectedArchive) : sourcePath.trim().length > 0)

  const handleConfirmInstall = async () => {
    if (!tunnelManager || !device) return
    setInstalling(true)
    try {
      const res = await tunnelManager.installPlugin(
        device,
        installMode === "archive"
          ? {
              archive_base64: selectedArchive?.base64,
              filename: selectedArchive?.name,
              overwrite,
            }
          : {
              source_path: sourcePath.trim(),
              overwrite,
            }
      )
      setConfirmInstallOpen(false)
      setSelectedArchive(null)
      setSourcePath("")
      if (fileInputRef.current) fileInputRef.current.value = ""
      toast.success(t("plugins.installedToast", { name: res.plugin.name }))
      reload()
      onPluginsChanged?.()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setInstalling(false)
    }
  }

  const userPlugins = (plugins ?? []).filter((p) => p.source === "user")
  const builtinPlugins = (plugins ?? []).filter((p) => p.source === "builtin")

  const renderPluginRow = (plugin: AgentPluginSummary) => {
    const busy = busyPluginId === plugin.id
    const statusText =
      plugin.status === "loaded"
        ? t("plugins.statusLoaded")
        : plugin.status === "error"
          ? t("plugins.statusError")
          : t("plugins.statusDisabled")
    const blockedBySafeMode = Boolean(pluginHost?.safe_mode && plugin.source === "user")
    return (
      <div key={plugin.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
        <div className="min-w-[min(12rem,100%)] flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">{plugin.name}</span>
            <span className="font-mono text-xs text-muted-foreground">v{plugin.version}</span>
            <Badge variant="secondary" className="gap-1.5 font-normal text-muted-foreground">
              <span
                className={cn("size-1.5 rounded-full", pluginStatusDot(plugin.status))}
                aria-hidden="true"
              />
              {statusText}
            </Badge>
          </div>
          {plugin.error && (
            <p className="text-xs break-words text-destructive/90">{plugin.error}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!online || busy || !plugin.enabled || blockedBySafeMode}
            onClick={() => void handleReloadPlugin(plugin)}
            aria-label={t("plugins.reloadAction", { name: plugin.name })}
            title={t("plugins.reloadAction", { name: plugin.name })}
            className="text-muted-foreground hover:text-foreground"
          >
            <RotateCwIcon className={cn("size-3.5", busy && "animate-spin")} />
          </Button>
          {plugin.source === "user" && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!online || busy}
              onClick={() => setUninstallTarget(plugin)}
              aria-label={t("plugins.uninstallAction", { name: plugin.name })}
              title={t("plugins.uninstallAction", { name: plugin.name })}
              className="text-muted-foreground hover:text-destructive"
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          )}
          <Switch
            checked={plugin.enabled}
            disabled={!online || busy || (blockedBySafeMode && !plugin.enabled)}
            onCheckedChange={(v) => void handleTogglePlugin(plugin, Boolean(v))}
            aria-label={t("plugins.enableLabel", { name: plugin.name })}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6" data-slot="device-plugins-panel">
      <p className="text-xs leading-relaxed text-muted-foreground">{t("plugins.intro")}</p>

      {!online && (
        <Card>
          <Note>{t("plugins.offlineHint")}</Note>
        </Card>
      )}

      {online && unsupported && (
        <Card>
          <Note>{t("plugins.unsupportedHint")}</Note>
        </Card>
      )}

      {online && loadError && !unsupported && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm text-destructive">{t("plugins.loadFailed")}</p>
              <p className="mt-0.5 text-xs break-words text-muted-foreground">{loadError}</p>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => reload()}>
              {t("wb.retry")}
            </Button>
          </div>
        </Card>
      )}

      {online && pluginHost?.safe_mode && (
        <div
          role="alert"
          className="space-y-2.5 rounded-2xl bg-warning/10 px-4 py-3.5 text-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium text-foreground">{t("plugins.safeModeTitle")}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("plugins.safeModeDesc")}
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={exitingSafeMode}
              onClick={() => void handleExitSafeMode()}
            >
              {exitingSafeMode ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" />
              ) : (
                <RotateCwIcon className="size-3.5" />
              )}
              {exitingSafeMode ? t("plugins.exitingSafeMode") : t("plugins.exitSafeMode")}
            </Button>
          </div>
          {pluginHost.last_error && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowSafeModeDetails((v) => !v)}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                {showSafeModeDetails ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                {showSafeModeDetails ? t("plugins.hideErrorDetails") : t("plugins.showErrorDetails")}
              </button>
              {showSafeModeDetails && (
                <pre className="mt-2 max-h-32 overflow-auto rounded-xl bg-background/80 p-2.5 font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">
                  {pluginHost.last_error}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      {online && !unsupported && (
        <Group title={t("plugins.installTitle")} description={t("plugins.installDesc")}>
          <Card>
            <div className="space-y-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={installMode === "archive" ? "default" : "outline"}
                  onClick={() => setInstallMode("archive")}
                >
                  <UploadIcon className="size-3.5" />
                  {t("plugins.installModeArchive")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={installMode === "path" ? "default" : "outline"}
                  onClick={() => setInstallMode("path")}
                >
                  <FolderOpenIcon className="size-3.5" />
                  {t("plugins.installModePath")}
                </Button>
              </div>

              {installMode === "archive" ? (
                <div className="space-y-1.5">
                  <label htmlFor={fileInputId} className="block text-sm text-foreground">
                    {t("plugins.archiveLabel")}
                  </label>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <input
                      ref={fileInputRef}
                      id={fileInputId}
                      type="file"
                      accept=".tgz,.tar.gz,application/gzip"
                      disabled={installing}
                      className="sr-only"
                      onChange={(e) => void handleArchiveSelected(e.target.files?.[0] ?? null)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={installing}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <UploadIcon className="size-3.5" />
                      {t("plugins.archivePick")}
                    </Button>
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {selectedArchive
                        ? `${selectedArchive.name} (${formatFileSize(selectedArchive.size)})`
                        : t("plugins.archiveEmpty")}
                    </span>
                  </div>
                  {archiveError && (
                    <p role="alert" className="text-xs text-destructive">
                      {archiveError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor={pathInputId} className="block text-sm text-foreground">
                    {t("plugins.pathLabel")}
                  </label>
                  <Input
                    id={pathInputId}
                    value={sourcePath}
                    disabled={installing}
                    placeholder={t("plugins.pathPlaceholder")}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) => setSourcePath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e) && canRequestInstall) {
                        e.preventDefault()
                        setConfirmInstallOpen(true)
                      }
                    }}
                  />
                </div>
              )}
            </div>

            <Row label={t("plugins.overwriteLabel")} hint={t("plugins.overwriteHint")}>
              <Switch
                checked={overwrite}
                disabled={installing}
                onCheckedChange={(v) => setOverwrite(Boolean(v))}
                aria-label={t("plugins.overwriteLabel")}
              />
            </Row>

            <div className="flex justify-end py-3">
              <Button
                type="button"
                size="sm"
                disabled={!canRequestInstall}
                onClick={() => setConfirmInstallOpen(true)}
              >
                {installing && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {installing ? t("plugins.installing") : t("plugins.installAction")}
              </Button>
            </div>
          </Card>
        </Group>
      )}

      {online && !unsupported && loading && plugins === null && (
        <Group title={t("plugins.thirdPartyTitle")}>
          <Card>
            <div role="status" aria-busy="true" className="space-y-3 py-3">
              <span className="sr-only">{t("common.loading")}</span>
              <Skeleton className="h-4 w-40 rounded-full bg-foreground/10" />
              <Skeleton className="h-4 w-56 rounded-full bg-foreground/10" />
            </div>
          </Card>
        </Group>
      )}

      {online && !unsupported && plugins !== null && (
        <>
          <Group title={t("plugins.thirdPartyTitle")}>
            <Card>
              {userPlugins.length === 0 ? (
                <Note>{t("plugins.thirdPartyEmpty")}</Note>
              ) : (
                userPlugins.map(renderPluginRow)
              )}
            </Card>
          </Group>

          {builtinPlugins.length > 0 && (
            <Group title={t("plugins.builtinTitle")}>
              <Card>{builtinPlugins.map(renderPluginRow)}</Card>
            </Group>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmInstallOpen}
        onOpenChange={(next) => {
          if (!next && !installing) setConfirmInstallOpen(false)
        }}
        title={t("plugins.installConfirmTitle")}
        description={t("plugins.installConfirmDesc")}
        confirmLabel={t("plugins.installConfirmAction")}
        cancelLabel={t("common.cancel")}
        pending={installing}
        onConfirm={handleConfirmInstall}
      />

      <ConfirmDialog
        open={Boolean(uninstallTarget)}
        onOpenChange={(next) => {
          if (!next && !uninstalling) setUninstallTarget(null)
        }}
        title={t("plugins.uninstallConfirmTitle", { name: uninstallTarget?.name ?? "" })}
        description={t("plugins.uninstallConfirmDesc")}
        confirmLabel={t("plugins.uninstallConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={uninstalling}
        onConfirm={handleConfirmUninstall}
      />
    </div>
  )
}
