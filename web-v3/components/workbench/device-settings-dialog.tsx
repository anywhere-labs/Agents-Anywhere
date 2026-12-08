"use client"

// A device's settings (the gear on its page), in the split dialog settings use:
// - General: name, idle sleep, sidebar sort mode, default workspace folder, hardware info, delete/unbind
// - Permissions: MCP access (writable only on local Desktop via LocalAdmin; read-only status on remote devices)
// - Encryption: E2EE pairing status, local trust / pinned key fingerprint, paired clients management
import { useCallback, useEffect, useState } from "react"
import { FolderIcon, LockIcon, LockOpenIcon, ShieldIcon, SlidersHorizontalIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyableValue } from "@/components/console/copyable-value"
import { DetailList, type DetailItem } from "@/components/console/detail-list"
import { LocalMcpRows } from "@/components/desktop/local-mcp-panel"
import { isActionablePairingStatus, PendingPairingsList } from "@/components/desktop/pending-pairings-list"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { DEVICE_COLOR_PALETTE, resolveDeviceColor } from "@/components/workbench/device-status"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { SplitDialog, type SplitSection } from "@/components/workbench/split-dialog"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { isImeComposing } from "@/lib/ui/ime"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord, DeviceSettings, PairedClientEntry } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
export type DeviceSection = "general" | "permissions" | "encryption"

const IDLE_SLEEP_OPTIONS: (number | null)[] = [900, 1800, 3600, 7200, null]

export function DeviceSettingsDialog({
  open,
  onOpenChange,
  section,
  onSection,
  name,
  tunnelManager,
  device,
  encrypted,
  isLocal = false,
  trust,
  fingerprint,
  settings,
  details,
  onRename,
  onSettings,
  onPair,
  onUnpin,
  onDelete,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  section: DeviceSection | null
  onSection: (section: DeviceSection | null) => void
  name: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  encrypted: boolean
  isLocal?: boolean
  /** This client's pinned key of the device (paired). */
  trust: { device_pub: string } | null
  fingerprint: string | null
  settings: DeviceSettings | null
  details: DetailItem[]
  onRename: (name: string) => Promise<void>
  onSettings: (settings: DeviceSettings) => void
  onPair: () => void
  onUnpin: () => Promise<void>
  onDelete?: () => void
}) {
  const { t } = useI18n()
  const {
    preferences,
    desktopState,
    updatePreferences,
    refreshDeviceProjects,
    refreshDesktopState,
    refreshDevices,
  } = useWorkbench()
  const online = device?.presence === "online"
  const deviceColorId = device ? preferences.deviceColors?.[device.id] : undefined
  const activeColor = device ? resolveDeviceColor(device.id, deviceColorId) : DEVICE_COLOR_PALETTE[0]!
  const [draftName, setDraftName] = useState(name)
  const [folderOpen, setFolderOpen] = useState(false)
  const [unpinOpen, setUnpinOpen] = useState(false)
  const [confirmMode, setConfirmMode] = useState<"encrypted" | "normal" | null>(null)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<PairedClientEntry | null>(null)
  const [pairedClients, setPairedClients] = useState<PairedClientEntry[]>([])
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setDraftName(name)
    }
  }

  const sections: SplitSection<DeviceSection>[] = [
    { id: "general", label: t("settings.nav.general"), Icon: SlidersHorizontalIcon },
    ...(!encrypted && settings ? [{ id: "permissions" as const, label: t("device.permissions"), Icon: ShieldIcon }] : []),
    { id: "encryption", label: t("settings.nav.encryption"), Icon: encrypted ? LockIcon : LockOpenIcon },
  ]
  const shown = (sections.find((s) => s.id === section) ?? sections[0]).id

  const call = async (task: () => Promise<unknown>, ok?: string) => {
    try {
      await task()
      if (ok) toast.success(ok)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const localBridge = isLocal ? getDesktopBridge() : null
  const localStatus = desktopState?.status ?? null
  const canSwitchLocalMode = Boolean(localBridge && localStatus?.logged_in && localStatus?.mode)
  const hasPendingPairings = Boolean(
    localBridge && desktopState?.pendingPairings.some((p) => isActionablePairingStatus(p.status))
  )

  const canReadPaired = Boolean(trust || isLocal)
  const [pairedLoading, setPairedLoading] = useState(false)
  const [pairedError, setPairedError] = useState<string | null>(null)
  const loadPaired = useCallback(async () => {
    if (!encrypted || !canReadPaired) return
    setPairedLoading(true)
    setPairedError(null)
    try {
      if (localBridge) {
        try {
          const res = await localBridge.pairings.listClients()
          setPairedClients(
            res.clients.map((c) => {
              const p = c.platform
              const platform: PairedClientEntry["platform"] =
                p === "ios" || p === "android" || p === "desktop" || p === "web" || p === "cli" ? p : "web"
              return {
                client_pub: c.client_pub_key,
                label: c.client_label,
                platform,
                paired_at: c.paired_at,
              }
            })
          )
          return
        } catch (err) {
          if (!tunnelManager || !device || !online) {
            setPairedError(err instanceof Error ? err.message : String(err))
            return
          }
          // fall through to tunnelManager if available
        }
      }
      if (!tunnelManager || !device || !online) return
      const paired = await tunnelManager.listPairedClients(device)
      setPairedClients(paired.clients)
    } catch (err) {
      setPairedError(err instanceof Error ? err.message : String(err))
    } finally {
      setPairedLoading(false)
    }
  }, [canReadPaired, device, encrypted, localBridge, online, tunnelManager])

  const switchLocalMode = async (nextMode: "encrypted" | "normal") => {
    if (!localBridge) return
    setSwitchingMode(true)
    try {
      await localBridge.auth.switchMode(nextMode)
      await refreshDesktopState()
      await refreshDevices()
      setConfirmMode(null)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitchingMode(false)
    }
  }

  useEffect(() => {
    if (!open || shown !== "encryption") return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPaired()
    })
    return () => {
      alive = false
    }
  }, [loadPaired, open, shown])

  const saveName = () => {
    const next = draftName.trim()
    if (!next || next === name) {
      setDraftName(name)
      return
    }
    void call(() => onRename(next), t("common.saved"))
  }

  const idleSleepLabel = (seconds: number | null) => {
    if (seconds == null || seconds === 0) return t("device.idleSleepNever")
    if (seconds % 3600 === 0) return t("device.idleSleepHours", { count: seconds / 3600 })
    return t("device.idleSleepMinutes", { count: Math.max(1, Math.round(seconds / 60)) })
  }

  const idleSleepChoices = (() => {
    const cur = settings?.idle_sleep_seconds ?? null
    const base = cur != null && cur > 0 && !IDLE_SLEEP_OPTIONS.includes(cur) ? [...IDLE_SLEEP_OPTIONS, cur] : IDLE_SLEEP_OPTIONS
    return base
      .toSorted((a, b) => {
        if (a == null && b == null) return 0
        if (a == null) return 1
        if (b == null) return -1
        return a - b
      })
      .map((s) => ({ value: s == null ? "never" : String(s), label: idleSleepLabel(s) }))
  })()

  const desktop = isDesktopApp()
  const bridge = desktop ? getDesktopBridge() : null

  return (
    <>
      <SplitDialog
        open={open}
        onOpenChange={onOpenChange}
        title={name}
        description={t("device.settingsDesc", { name })}
        sections={sections}
        section={section}
        onSection={onSection}
      >
        <div className="space-y-6">
          {shown === "general" && (
            <>
              <Group>
                <Card>
                  <div className="space-y-1.5 py-3">
                    <label className="text-sm text-foreground" htmlFor="device-name">
                      {t("devices.deviceName")}
                    </label>
                    <Input
                      id="device-name"
                      value={draftName}
                      maxLength={128}
                      onChange={(e) => setDraftName(e.target.value)}
                      onBlur={saveName}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === "Enter") {
                          e.currentTarget.blur()
                        }
                      }}
                      autoComplete="off"
                    />
                  </div>
                  {device && (
                    <Row label={t("device.color")} hint={t("device.colorHint")}>
                      <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label={t("device.color")}>
                        {DEVICE_COLOR_PALETTE.map((swatch) => {
                          const selected = activeColor.id === swatch.id
                          return (
                            <button
                              key={swatch.id}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              aria-label={swatch.id}
                              onClick={() =>
                                void updatePreferences({
                                  deviceColors: { ...(preferences.deviceColors ?? {}), [device.id]: swatch.id },
                                })
                              }
                              className={cn(
                                "flex size-6 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                                selected && "ring-2 ring-foreground/60 ring-offset-2 ring-offset-card"
                              )}
                            >
                              <span className={cn("size-3.5 rounded-full", swatch.dotClass)} />
                            </button>
                          )
                        })}
                      </div>
                    </Row>
                  )}
                  {settings && (
                    <>
                      <Row label={t("device.idleSleep")} hint={t("device.idleSleepHint")}>
                        <DropdownSelect
                          value={settings.idle_sleep_seconds == null || settings.idle_sleep_seconds === 0 ? "never" : String(settings.idle_sleep_seconds)}
                          options={idleSleepChoices}
                          disabled={!online || !tunnelManager || !device}
                          onChange={(val) =>
                            void call(async () => {
                              if (!tunnelManager || !device) return
                              const nextVal = val === "never" ? null : Number(val)
                              onSettings(await tunnelManager.updateDeviceSettings(device, { idle_sleep_seconds: nextVal }))
                            }, t("common.saved"))
                          }
                          label={t("device.idleSleep")}
                          align="end"
                        />
                      </Row>
                      <Row label={t("device.sortMode")} hint={t("device.sortModeHint")}>
                        <DropdownSelect
                          value={settings.sort_mode ?? "recent"}
                          options={[
                            { value: "recent", label: t("device.sortRecent") },
                            { value: "manual", label: t("device.sortManual") },
                          ]}
                          disabled={!online || !tunnelManager || !device}
                          onChange={(val) =>
                            void call(async () => {
                              if (!tunnelManager || !device) return
                              onSettings(
                                await tunnelManager.updateDeviceSettings(device, {
                                  sort_mode: val === "manual" ? "manual" : "recent",
                                })
                              )
                              void refreshDeviceProjects(device.id)
                            }, t("common.saved"))
                          }
                          label={t("device.sortMode")}
                          align="end"
                        />
                      </Row>
                      <Row
                        label={t("device.defaultCwd")}
                        hint={
                          settings.default_cwd ? tildePath(settings.default_cwd) : t("device.defaultCwdUnset")
                        }
                      >
                        <div className="flex items-center gap-1.5">
                          {settings.default_cwd && (
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={!online || !tunnelManager || !device}
                              onClick={() =>
                                void call(async () => {
                                  if (!tunnelManager || !device) return
                                  onSettings(await tunnelManager.updateDeviceSettings(device, { default_cwd: null }))
                                }, t("common.saved"))
                              }
                            >
                              {t("device.clear")}
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!online || !tunnelManager || !device}
                            onClick={() => setFolderOpen(true)}
                          >
                            <FolderIcon className="size-3.5" />
                            {t("device.chooseFolder")}
                          </Button>
                        </div>
                      </Row>
                    </>
                  )}
                </Card>
              </Group>
              <Group title={t("device.info")}>
                <div className="rounded-2xl bg-card px-4 py-3">
                  <DetailList items={details} />
                </div>
              </Group>
              {onDelete && (
                <Group>
                  <Card>
                    <Row
                      label={isLocal ? t("desktop.unbindDevice") : t("device.delete")}
                      hint={isLocal ? t("desktop.unbindConfirmDesc") : t("devices.deleteConfirmDesc")}
                    >
                      <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={onDelete}>
                        <Trash2Icon className="size-3.5" />
                        {isLocal ? t("desktop.unbindDevice") : t("common.delete")}
                      </Button>
                    </Row>
                  </Card>
                </Group>
              )}
            </>
          )}

          {shown === "permissions" && settings && (
            <Group>
              <Card>
                {isLocal && bridge ? (
                  <LocalMcpRows
                    bridge={bridge}
                    allowMcp={settings.allow_mcp}
                    disabled={!online}
                    defaultDetailsOpen
                    onToggle={async (checked) => {
                      await bridge.auth.setMcp(checked)
                      await refreshDesktopState()
                      if (tunnelManager && device) {
                        onSettings(await tunnelManager.getDeviceSettings(device))
                      }
                      toast.success(t("common.saved"))
                    }}
                  />
                ) : (
                  <Row label={t("devices.allowMcp")} hint={t("device.allowMcpRemoteHint")}>
                    <span className="text-sm text-muted-foreground">
                      {settings.allow_mcp ? t("device.allowMcpEnabled") : t("device.allowMcpDisabled")}
                    </span>
                  </Row>
                )}
              </Card>
            </Group>
          )}

          {shown === "encryption" && !encrypted && (
            <Group description={t("e2ee.offDesc")}>
              <Card>
                {canSwitchLocalMode ? (
                  <Row label={t("desktop.e2eeToggle")} hint={t("e2ee.offDesktopHint")}>
                    <Switch
                      checked={false}
                      disabled={switchingMode}
                      aria-label={t("desktop.e2eeToggle")}
                      onCheckedChange={(checked) => {
                        if (checked) setConfirmMode("encrypted")
                      }}
                    />
                  </Row>
                ) : (
                  <Row
                    label={t("e2ee.offTitle")}
                    hint={localBridge ? t("e2ee.offDesktopNotEnrolled") : t("e2ee.offHow")}
                  />
                )}
              </Card>
            </Group>
          )}

          {shown === "encryption" && encrypted && (
            <>
              <Group description={t(desktop ? "devices.greenLockDesc" : "devices.greyLockDesc")}>
                <Card>
                  {isLocal ? (
                    <Row
                      label={canSwitchLocalMode ? t("desktop.e2eeToggle") : t("desktop.localTrusted")}
                      hint={t("desktop.localTrustedHint")}
                    >
                      {canSwitchLocalMode && (
                        <Switch
                          checked
                          disabled={switchingMode}
                          aria-label={t("desktop.e2eeToggle")}
                          onCheckedChange={(checked) => {
                            if (!checked) setConfirmMode("normal")
                          }}
                        />
                      )}
                    </Row>
                  ) : (
                    <Row
                      label={trust ? t(desktop ? "e2ee.pairedDesktop" : "e2ee.paired") : t("devices.unpaired")}
                      hint={trust ? t(desktop ? "e2ee.pairedHintDesktop" : "e2ee.pairedHint") : t("devices.unpairedHint")}
                    >
                      <Button variant={trust ? "outline" : "default"} size="sm" onClick={onPair}>
                        {trust ? t("e2ee.pairAgain") : t("e2ee.pair")}
                      </Button>
                    </Row>
                  )}
                  {(trust || fingerprint) && (
                    <div className="py-3">
                      <CopyableValue
                        label={t("devices.pairFingerprint")}
                        value={fingerprint ?? trust?.device_pub ?? ""}
                        copyLabel={t("common.copy")}
                        copyFailedLabel={t("common.copyFailed")}
                      />
                    </div>
                  )}
                  {trust && !isLocal && (
                    <Row
                      label={t("device.removePin")}
                      hint={t(desktop ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
                    >
                      <Button variant="outline" size="sm" onClick={() => setUnpinOpen(true)}>
                        {t("common.delete")}
                      </Button>
                    </Row>
                  )}
                </Card>
              </Group>

              {hasPendingPairings && (
                <Group title={t("desktop.sasPendingTitle")}>
                  <Card>
                    <PendingPairingsList onResolved={() => void loadPaired()} />
                  </Card>
                </Group>
              )}

              {canReadPaired && (
                <Group title={t("devices.pairedClients")}>
                  <Card>
                    {pairedLoading && pairedClients.length === 0 ? (
                      <Note>{t("common.loading")}</Note>
                    ) : pairedError && pairedClients.length === 0 ? (
                      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                        <span className="min-w-0 flex-1 text-destructive">
                          {t("devices.pairedClientsLoadFailed")} ({pairedError})
                        </span>
                        <Button type="button" variant="outline" size="xs" onClick={() => void loadPaired()}>
                          {t("wb.retry")}
                        </Button>
                      </div>
                    ) : pairedClients.length === 0 ? (
                      <Note>{t("devices.noPairedClients")}</Note>
                    ) : (
                      pairedClients.map((client) => (
                        <Row key={client.client_pub} label={client.label || client.platform} hint={client.client_pub}>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!localBridge && !online}
                            onClick={() => setRevokeTarget(client)}
                          >
                            {t("e2ee.revoke")}
                          </Button>
                        </Row>
                      ))
                    )}
                  </Card>
                </Group>
              )}
            </>
          )}
        </div>
      </SplitDialog>

      <FolderPickerDialog
        open={folderOpen}
        onOpenChange={setFolderOpen}
        tunnelManager={tunnelManager}
        device={device}
        start={settings?.default_cwd ?? undefined}
        onPick={(path) => {
          setFolderOpen(false)
          void call(async () => {
            if (!tunnelManager || !device) return
            onSettings(await tunnelManager.updateDeviceSettings(device, { default_cwd: path }))
          }, t("common.saved"))
        }}
      />

      <ConfirmDialog
        open={unpinOpen}
        onOpenChange={setUnpinOpen}
        title={t("device.removePin")}
        description={t(desktop ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          await onUnpin()
          setUnpinOpen(false)
          toast.success(t("common.saved"))
        }}
      />
      <ConfirmDialog
        open={confirmMode === "encrypted"}
        onOpenChange={(next) => {
          if (!next && !switchingMode) setConfirmMode(null)
        }}
        title={t("desktop.switchEncryptedConfirmTitle")}
        description={t("desktop.switchEncryptedConfirmDesc")}
        confirmLabel={t("desktop.switchToEncrypted")}
        cancelLabel={t("common.cancel")}
        pending={switchingMode}
        onConfirm={() => switchLocalMode("encrypted")}
      />
      <ConfirmDialog
        open={confirmMode === "normal"}
        onOpenChange={(next) => {
          if (!next && !switchingMode) setConfirmMode(null)
        }}
        title={t("desktop.switchNormalConfirmTitle")}
        description={t("desktop.switchNormalConfirmDesc")}
        confirmLabel={t("desktop.switchToNormal")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={switchingMode}
        onConfirm={() => switchLocalMode("normal")}
      />
      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null)
        }}
        title={t("desktop.revokeClientConfirmTitle", {
          name: revokeTarget?.label || revokeTarget?.platform || "",
        })}
        description={t("desktop.revokeClientConfirmDesc")}
        confirmLabel={t("e2ee.revoke")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!revokeTarget) return
          const target = revokeTarget
          await call(async () => {
            if (localBridge) {
              await localBridge.pairings.revokeClient(target.client_pub)
              await refreshDesktopState()
            } else if (tunnelManager && device) {
              await tunnelManager.revokePairedClient(device, target.client_pub)
            }
            setPairedClients((prev) => prev.filter((c) => c.client_pub !== target.client_pub))
          }, t("common.saved"))
          setRevokeTarget(null)
        }}
      />
    </>
  )
}
