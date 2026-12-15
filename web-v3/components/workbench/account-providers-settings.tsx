"use client"

// Settings › Account & Cloud › Model Gateway:
//   Unified Model Gateway view with a compact local Magpie engine status bar,
//   2-column Profile card grid (Tokens Anywhere with balance & top-up + custom multi-protocol Profiles),
//   in-panel subpage editor (no stacked modal), simplified Sync to Devices dialog
//   (with automatic fallback to legacy apply matrix on pre-Magpie Connectors),
//   and a read-only disclosure for any user-owned local Magpie providers.

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  CloudOffIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { TokensConnectDialog } from "@/components/orches/tokens-connect-controls"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { ModelGatewayApplyDialog } from "@/components/workbench/model-gateway-apply-dialog"
import { ModelGatewaySyncDialog } from "@/components/workbench/model-gateway-sync-dialog"
import {
  ModelProfileEditor,
  type ModelProfileEditorActionHandle,
  type ModelProfileEditorBarState,
} from "@/components/workbench/model-profile-editor"
import { Group } from "@/components/workbench/settings-parts"
import { useDevicesProviderBindings } from "@/components/workbench/use-device-bindings"
import { useDeviceMagpie } from "@/components/workbench/use-device-magpie"
import {
  formatTokensUsdBalance,
  launchTokensAuthorize,
  resolveAvailableTokensSites,
  startTokensConnect,
  tokensBillingUrl,
} from "@/lib/assistant/tokens"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { getDesktopBridge } from "@/lib/platform/desktop"
import {
  activeEndpoints,
  formatShortLabel,
  localAccountProviderToProfile,
  profileHostSummary,
  TOKENS_PROFILE_ID,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  buildAaMagpieProviderId,
  magpieProtocolToProviderFormat,
} from "@/lib/providers/magpie"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const MAGPIE_REPO_URL = "https://github.com/yetone/magpie"

export type ProviderEditorMode = null | { kind: "new-custom" } | { kind: "edit"; profileId: string }

export function AccountProvidersSettings({
  onOpenSyncPin,
  onNavigateHelp,
  editorMode: controlledEditorMode,
  onEditorModeChange,
  hideEditorHeader = false,
  onEditorBarStateChange,
  editorActionRef,
}: {
  onOpenSyncPin?: () => void
  onNavigateHelp?: () => void
  /** When defined (including `null` when paired with `onEditorModeChange`), delegates editor navigation to the host (e.g. native iOS NavigationStack). */
  editorMode?: ProviderEditorMode
  onEditorModeChange?: (next: ProviderEditorMode, meta?: { title?: string; replace?: boolean }) => void
  hideEditorHeader?: boolean
  onEditorBarStateChange?: (state: ModelProfileEditorBarState) => void
  editorActionRef?: MutableRefObject<ModelProfileEditorActionHandle | null>
} = {}) {
  const { t } = useI18n()
  const { activeAccount, devices, desktopState, tunnelManager } = useWorkbench()
  const {
    accountProviders,
    modelProfiles,
    tokensStatus,
    tokensProfile,
    tokensBalance,
    tokensBalanceLoading,
    refreshTokensBalance,
    tokensLoading,
    canUseDeviceFlow,
    refreshTokens,
    disconnectTokens,
    saveTokensOverrides,
    providersHydrated,
    lockedCloudProvidersCount,
    providersSyncing,
    providersSyncError,
    saveAccountProvider,
    deleteAccountProvider,
    syncProvidersNow,
    encryptionEnabled,
    encryptionUnlocked,
  } = useAssistant()

  const [internalEditorMode, setInternalEditorMode] = useState<ProviderEditorMode>(null)
  const isControlledEditor = controlledEditorMode !== undefined || onEditorModeChange !== undefined
  const editorMode: ProviderEditorMode = isControlledEditor
    ? (controlledEditorMode ?? null)
    : internalEditorMode
  const updateEditorMode = useCallback(
    (next: ProviderEditorMode, meta?: { title?: string; replace?: boolean }) => {
      if (onEditorModeChange) {
        onEditorModeChange(next, meta)
      } else {
        setInternalEditorMode(next)
      }
    },
    [onEditorModeChange]
  )
  const [syncingProfileId, setSyncingProfileId] = useState<string | null>(null)
  const [legacyApplyingProfileId, setLegacyApplyingProfileId] = useState<string | null>(null)
  const [tokensConnectOpen, setTokensConnectOpen] = useState(false)
  const [engineActionBusy, setEngineActionBusy] = useState<"install" | "start" | "stop" | null>(null)
  const balanceFetchedKeyRef = useRef<string | null>(null)

  const localMachineId =
    desktopState?.status?.device_id ?? desktopState?.localConnection?.deviceId ?? null

  const magpie = useDeviceMagpie({
    devices,
    tunnelManager,
    profiles: modelProfiles,
    enabled: providersHydrated,
    preferredDeviceId: localMachineId,
  })

  const { overviewByProfileId, refresh: refreshBindings } = useDevicesProviderBindings({
    devices,
    tunnelManager,
    profiles: modelProfiles,
    enabled: providersHydrated && !magpie.hasAnyMagpieDevice,
  })

  // Lazily fetch Tokens Anywhere balance once when Model Gateway opens with an active connection.
  useEffect(() => {
    if (!tokensProfile) {
      balanceFetchedKeyRef.current = null
      return
    }
    const key = `${tokensProfile.tokensMeta?.tokensUrl ?? ""}::${tokensProfile.defaultApiKey.slice(0, 8)}`
    if (balanceFetchedKeyRef.current === key) return
    balanceFetchedKeyRef.current = key
    void refreshTokensBalance()
  }, [refreshTokensBalance, tokensProfile])

  const openExternalUrl = useCallback((url: string) => {
    const bridge = getDesktopBridge()
    if (bridge) {
      void bridge.openExternal(url).catch((err) => toast.error(inspectRpcError(err).message))
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }, [])

  const serverTokensSites = useMemo(
    () => resolveAvailableTokensSites(tokensStatus),
    [tokensStatus]
  )
  const canConnectTokens = Boolean(
    canUseDeviceFlow || (serverTokensSites.length > 0 && tokensStatus?.client_id)
  )

  const handleStartTokensConnect = useCallback(async () => {
    if (canUseDeviceFlow) {
      setTokensConnectOpen(true)
      return
    }
    if (serverTokensSites.length === 0 || !tokensStatus?.client_id) {
      toast.error(t("assistant.tokensNotConfigured"))
      return
    }
    if (serverTokensSites.length > 1) {
      setTokensConnectOpen(true)
      return
    }
    try {
      const url = await startTokensConnect({
        tokensUrl: serverTokensSites[0],
        clientId: tokensStatus.client_id,
        returnTo: "/?settings=providers",
      })
      await launchTokensAuthorize(url)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [canUseDeviceFlow, serverTokensSites, t, tokensStatus])

  const editingProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!editorMode || editorMode.kind === "new-custom") return null
    return modelProfiles.find((p) => p.id === editorMode.profileId) ?? null
  }, [editorMode, modelProfiles])

  const syncingProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!syncingProfileId) return null
    return modelProfiles.find((p) => p.id === syncingProfileId) ?? null
  }, [modelProfiles, syncingProfileId])

  const legacyApplyingProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!legacyApplyingProfileId) return null
    return modelProfiles.find((p) => p.id === legacyApplyingProfileId) ?? null
  }, [legacyApplyingProfileId, modelProfiles])

  const openSyncForProfile = useCallback(
    (profileId: string) => {
      if (magpie.allOnlineAreLegacy) {
        setLegacyApplyingProfileId(profileId)
      } else {
        setSyncingProfileId(profileId)
      }
    },
    [magpie.allOnlineAreLegacy]
  )

  const accountProviderById = useMemo(
    () => new Map(accountProviders.map((p) => [p.id, p])),
    [accountProviders]
  )

  const handleRemoveProfile = useCallback(
    async (profile: ModelProviderProfile, revertOnlineAgents: boolean) => {
      let revertedCount = 0
      if (revertOnlineAgents && tunnelManager) {
        if (magpie.hasAnyMagpieDevice) {
          const targetProviderId = buildAaMagpieProviderId(profile.id)
          await Promise.allSettled(
            magpie.snapshots.map(async (snap) => {
              if (!snap.supported) return
              const agentsRes = await tunnelManager.magpieListAgents(snap.device).catch(() => null)
              if (agentsRes) {
                for (const agent of agentsRes.agents) {
                  if (agent.wired && agent.active_provider_id === targetProviderId) {
                    await tunnelManager
                      .magpieSetAgentModel(snap.device, agent.agent_id, null, true)
                      .then(() => {
                        revertedCount += 1
                      })
                      .catch(() => undefined)
                  }
                }
              }
              await tunnelManager
                .magpieRemoveProvider(snap.device, targetProviderId)
                .catch(() => undefined)
            })
          )
        } else {
          const overview = overviewByProfileId[profile.id]
          const activeEntries = (overview?.entries ?? []).filter((e) => e.binding.is_current)
          const deviceById = new Map(devices.map((d) => [d.id, d]))
          await Promise.allSettled(
            activeEntries.map(async (entry) => {
              const dev = deviceById.get(entry.deviceId)
              if (!dev || dev.presence !== "online") return
              await tunnelManager.switchProvider(dev, entry.agentId, null, true)
              revertedCount += 1
            })
          )
        }
      }

      if (profile.kind === "tokens-anywhere") {
        await disconnectTokens()
      } else {
        await deleteAccountProvider(profile.id)
      }
      magpie.refresh()
      refreshBindings()
      toast.success(
        revertedCount > 0
          ? t("providers.editorRemovedAndReverted", { count: revertedCount })
          : t("providers.editorRemovedToast", { name: profile.name })
      )
    },
    [
      deleteAccountProvider,
      devices,
      disconnectTokens,
      magpie,
      overviewByProfileId,
      refreshBindings,
      t,
      tunnelManager,
    ]
  )

  const handleRefreshAll = useCallback(async () => {
    await Promise.allSettled([
      syncProvidersNow(),
      tokensProfile ? refreshTokens() : Promise.resolve(),
      tokensProfile ? refreshTokensBalance() : Promise.resolve(),
    ])
    magpie.refresh()
    refreshBindings()
  }, [magpie, refreshBindings, refreshTokens, refreshTokensBalance, syncProvidersNow, tokensProfile])

  const handleEngineAction = useCallback(
    async (action: "install" | "start" | "stop") => {
      const target = magpie.primarySnapshot?.device
      if (!target || !tunnelManager || engineActionBusy) return
      setEngineActionBusy(action)
      try {
        if (action === "install") {
          await tunnelManager.magpieInstall(target)
          toast.success(t("gateway.engineInstalledToast"))
        } else if (action === "start") {
          await tunnelManager.magpieStart(target)
          toast.success(t("gateway.engineStartedToast"))
        } else {
          await tunnelManager.magpieStop(target)
          toast.success(t("gateway.engineStoppedToast"))
        }
        magpie.refresh()
      } catch (err) {
        toast.error(inspectRpcError(err).message)
      } finally {
        setEngineActionBusy(null)
      }
    },
    [engineActionBusy, magpie, t, tunnelManager]
  )

  const syncStatusBadge = !activeAccount ? (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <CloudOffIcon className="size-3" />
      {t("providers.syncBadgeLocal")}
    </Badge>
  ) : encryptionEnabled && !encryptionUnlocked ? (
    <Badge variant="warning" className="gap-1 font-normal">
      <LockIcon className="size-3" />
      {t("providers.syncBadgeLocked")}
    </Badge>
  ) : encryptionEnabled ? (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <LockOpenIcon className="size-3" />
      {t("providers.syncBadgeEncrypted")}
    </Badge>
  ) : (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <CloudIcon className="size-3" />
      {t("providers.syncBadgeSynced")}
    </Badge>
  )

  // In-panel Subpage Editor (`← Model Credentials / {Profile Name}`)
  if (editorMode !== null && (editorMode.kind === "new-custom" || editingProfile !== null)) {
    return (
      <>
        <ModelProfileEditor
          key={editorMode.kind === "new-custom" ? "new-custom" : editingProfile!.id}
          profile={editorMode.kind === "new-custom" ? null : editingProfile}
          bindingOverview={
            editingProfile ? overviewByProfileId[editingProfile.id] : undefined
          }
          tokensLoading={tokensLoading}
          hideHeader={hideEditorHeader}
          onNativeBarStateChange={onEditorBarStateChange}
          nativeActionRef={editorActionRef}
          onBack={() => updateEditorMode(null)}
          onSaveCustom={async (input) => {
            const saved = await saveAccountProvider(input)
            if (!saved) return null
            const asProfile = localAccountProviderToProfile(saved)
            updateEditorMode({ kind: "edit", profileId: saved.id }, { title: saved.name, replace: true })
            magpie.refresh()
            refreshBindings()
            return asProfile
          }}
          onSaveTokensOverrides={async (overrides) => {
            await saveTokensOverrides(overrides)
            magpie.refresh()
            refreshBindings()
          }}
          onOpenTokensConnect={() => void handleStartTokensConnect()}
          onRefreshTokens={async () => {
            await refreshTokens()
            magpie.refresh()
            refreshBindings()
          }}
          onApply={(p) => openSyncForProfile(p.id)}
          onRemove={handleRemoveProfile}
        />

        <ModelGatewaySyncDialog
          key={syncingProfile ? syncingProfile.id : "sync-closed"}
          profile={syncingProfile}
          devices={devices}
          preferredDeviceId={localMachineId}
          snapshotsByDeviceId={magpie.snapshotsByDeviceId}
          loadingSnapshots={magpie.loading}
          tunnelManager={tunnelManager}
          onClose={() => setSyncingProfileId(null)}
          onSynced={() => {
            magpie.refresh()
            refreshBindings()
          }}
          onOpenLegacyApply={() => {
            if (syncingProfile) setLegacyApplyingProfileId(syncingProfile.id)
          }}
        />

        <ModelGatewayApplyDialog
          key={legacyApplyingProfile ? legacyApplyingProfile.id : "legacy-closed"}
          profile={legacyApplyingProfile}
          devices={devices}
          preferredDeviceId={localMachineId}
          tunnelManager={tunnelManager}
          onClose={() => setLegacyApplyingProfileId(null)}
          onApplied={refreshBindings}
        />

        <TokensConnectDialog
          open={tokensConnectOpen}
          onOpenChange={setTokensConnectOpen}
          returnTo="/?settings=providers"
        />
      </>
    )
  }

  const onlineDevicesCount = devices.filter((d) => !isSharedDevice(d) && d.presence === "online").length
  const primaryStatus = magpie.primarySnapshot?.supported ? magpie.primarySnapshot.status : null
  const primaryDevice = magpie.primarySnapshot?.device ?? null
  const [poweredBefore, poweredAfter = ""] = t("gateway.poweredBy", { name: "__NAME__" }).split("__NAME__")

  return (
    <div className="flex flex-col gap-5">
      {/* Compact 1-line cloud sync / PIN status bar linking to Settings › Sync Encryption (PIN) */}
      {activeAccount && (
        <div
          data-slot="providers-sync-strip"
          className={cn(
            "flex flex-col gap-2 rounded-2xl border px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-2.5",
            encryptionEnabled && !encryptionUnlocked
              ? "border-warning/35 bg-warning/10 text-warning"
              : "border-border/70 bg-card text-muted-foreground"
          )}
        >
          <span className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
            {encryptionEnabled && !encryptionUnlocked ? (
              <LockIcon className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
            ) : encryptionEnabled ? (
              <LockOpenIcon className="mt-0.5 size-3.5 shrink-0 text-success sm:mt-0" aria-hidden="true" />
            ) : (
              <CloudIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground sm:mt-0" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 leading-relaxed sm:truncate">
              {encryptionEnabled && !encryptionUnlocked
                ? lockedCloudProvidersCount > 0
                  ? t("providers.lockedNotice", { count: lockedCloudProvidersCount })
                  : t("providers.lockedNoticeZero")
                : encryptionEnabled
                  ? t("providers.syncStripEncrypted")
                  : t("providers.syncStripStandard")}
            </span>
          </span>
          {onOpenSyncPin && (
            <Button
              type="button"
              variant={encryptionEnabled && !encryptionUnlocked ? "default" : "ghost"}
              size="xs"
              className={cn("w-fit shrink-0", !(encryptionEnabled && !encryptionUnlocked) && "-ml-2 sm:ml-0")}
              onClick={onOpenSyncPin}
            >
              {encryptionEnabled && !encryptionUnlocked
                ? t("providers.unlockAction")
                : encryptionEnabled
                  ? t("providers.manageSyncPin")
                  : t("providers.enableSyncPin")}
              <ArrowRightIcon data-icon="inline-end" className="size-3" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {/* Unified Model Credentials Profile Grid */}
      <Group
        title={t("providers.poolTitle")}
        description={
          <>
            {t("providers.poolDesc")}
            <HelpLearnMoreLink href="/help/credentials" onNavigate={onNavigateHelp} />
          </>
        }
        action={
          <div className="flex shrink-0 items-center gap-1.5">
            {syncStatusBadge}
            {activeAccount && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.refresh")}
                disabled={providersSyncing || tokensLoading}
                onClick={() => void handleRefreshAll()}
              >
                <RefreshCwIcon
                  className={cn("size-3.5", (providersSyncing || tokensLoading) && "animate-spin")}
                />
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button type="button" variant="outline" size="xs" className="gap-1">
                    <PlusIcon className="size-3" aria-hidden="true" />
                    {t("providers.addMenu")}
                    <ChevronDownIcon className="size-3 opacity-70" aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-52">
                {canConnectTokens && (
                  <DropdownMenuItem
                    onClick={() => {
                      if (tokensProfile) {
                        updateEditorMode(
                          { kind: "edit", profileId: TOKENS_PROFILE_ID },
                          { title: tokensProfile.name }
                        )
                      } else {
                        void handleStartTokensConnect()
                      }
                    }}
                  >
                    <span className="flex flex-1 items-center justify-between gap-2">
                      <span>{t("providers.addTokensTemplateTitle")}</span>
                      <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                        {tokensProfile
                          ? t("providers.cardConnected")
                          : t("providers.addTokensTemplateBadge")}
                      </Badge>
                    </span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => updateEditorMode({ kind: "new-custom" })}>
                  {t("providers.addCustomTitle")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      >
        {providersSyncError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm"
          >
            <span className="min-w-0 flex-1 break-words text-destructive">
              {t("providers.syncFailed", { error: providersSyncError })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={providersSyncing}
              onClick={() => void syncProvidersNow()}
            >
              {t("wb.retry")}
            </Button>
          </div>
        )}

        {/* Quiet 1-line Local Model Gateway Engine Status Strip */}
        {primaryDevice && primaryStatus && (
          <div
            data-slot="gateway-engine-strip"
            className="flex flex-col gap-2 rounded-2xl border border-border/70 bg-card px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  primaryStatus.running
                    ? "bg-success"
                    : primaryStatus.installing
                      ? "animate-pulse bg-warning"
                      : "bg-muted-foreground/45"
                )}
                aria-hidden="true"
              />
              <span className="min-w-0 truncate text-foreground">
                <span className="font-medium">{t("gateway.engineLabel")}</span>
                <span className="mx-1.5 text-muted-foreground">·</span>
                <span className="text-muted-foreground">
                  {primaryStatus.installing
                    ? primaryStatus.install_progress?.percent != null
                      ? t("gateway.engineInstallingProgress", {
                          percent: primaryStatus.install_progress.percent,
                        })
                      : t("gateway.engineInstalling")
                    : primaryStatus.running
                      ? primaryStatus.ownership === "attached"
                        ? t("gateway.engineRunningAttached")
                        : t("gateway.engineRunningManaged")
                      : primaryStatus.installed
                        ? t("gateway.engineStopped")
                        : t("gateway.engineNotInstalled")}
                </span>
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!primaryStatus.installed ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={engineActionBusy !== null || primaryStatus.installing}
                  onClick={() => void handleEngineAction("install")}
                >
                  {(engineActionBusy === "install" || primaryStatus.installing) && (
                    <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                  )}
                  {t("gateway.engineInstallAction")}
                </Button>
              ) : (
                <>
                  {primaryStatus.update_available && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={engineActionBusy !== null || primaryStatus.installing}
                      onClick={() => void handleEngineAction("install")}
                    >
                      {engineActionBusy === "install" && (
                        <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                      )}
                      {t("gateway.engineUpdateAction")}
                    </Button>
                  )}
                  {primaryStatus.running ? (
                    primaryStatus.ownership === "managed" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="-ml-2 text-muted-foreground hover:text-foreground sm:ml-0"
                        disabled={engineActionBusy !== null}
                        onClick={() => void handleEngineAction("stop")}
                      >
                        {engineActionBusy === "stop" && (
                          <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                        )}
                        {t("gateway.engineStopAction")}
                      </Button>
                    )
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={engineActionBusy !== null}
                      onClick={() => void handleEngineAction("start")}
                    >
                      {engineActionBusy === "start" && (
                        <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                      )}
                      {t("gateway.engineStartAction")}
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {!providersHydrated ? (
          <div
            role="status"
            aria-busy="true"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            <span className="sr-only">{t("common.loading")}</span>
            {[0, 1].map((idx) => (
              <div
                key={idx}
                aria-hidden="true"
                className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-card p-4 sm:min-h-[13.5rem]"
              >
                <div className="space-y-2.5">
                  <Skeleton className="h-4 w-32 rounded-full bg-foreground/10" />
                  <Skeleton className="h-3 w-44 rounded-full bg-foreground/10" />
                  <div className="flex gap-1.5 pt-2">
                    <Skeleton className="h-5 w-16 rounded-full bg-foreground/10" />
                    <Skeleton className="h-5 w-16 rounded-full bg-foreground/10" />
                  </div>
                </div>
                <div className="flex gap-2 border-t border-border/70 pt-3">
                  <Skeleton className="h-8 flex-1 rounded-lg bg-foreground/10" />
                  <Skeleton className="h-8 flex-1 rounded-lg bg-foreground/10" />
                </div>
              </div>
            ))}
          </div>
        ) : modelProfiles.length === 0 ? (
          /* Empty state: 2-option starter grid (Tokens Anywhere template + Custom Configuration) */
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {canConnectTokens && (
              <article className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-card p-4 sm:min-h-[13.5rem]">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="truncate text-sm font-semibold text-foreground">
                      {t("providers.addTokensTemplateTitle")}
                    </h4>
                    <Badge variant="secondary" className="h-5 shrink-0 px-2 text-[11px] font-normal">
                      {t("providers.addTokensTemplateBadge")}
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("providers.addTokensTemplateDesc")}
                  </p>
                </div>
                <div className="border-t border-border/70 pt-3">
                  <Button
                    type="button"
                    size="sm"
                    className="w-full"
                    onClick={() => void handleStartTokensConnect()}
                  >
                    {t("providers.addTokensTemplateAction")}
                  </Button>
                </div>
              </article>
            )}

            <article className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-card p-4 sm:min-h-[13.5rem]">
              <div className="space-y-2">
                <h4 className="truncate text-sm font-semibold text-foreground">
                  {t("providers.addCustomTitle")}
                </h4>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("providers.addCustomDesc")}
                </p>
              </div>
              <div className="border-t border-border/70 pt-3">
                <Button
                  type="button"
                  variant={canConnectTokens ? "outline" : "default"}
                  size="sm"
                  className="w-full"
                  onClick={() => updateEditorMode({ kind: "new-custom" })}
                >
                  {t("providers.addCustomAction")}
                </Button>
              </div>
            </article>
          </div>
        ) : (
          /* 2-column square-ish Profile card grid (no decorative icons; strictly 2 outer buttons: Edit & Apply) */
          <div
            data-slot="providers-profile-grid"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            {modelProfiles.map((profile) => {
              const eps = activeEndpoints(profile)
              const host = profileHostSummary(profile)
              const enabledModelsCount = profile.models.filter((m) => m.enabled !== false).length
              const magpieOverview = magpie.syncOverviewByProfileId[profile.id]
              const legacyOverview = overviewByProfileId[profile.id]
              const outdatedCount = magpie.hasAnyMagpieDevice
                ? (magpieOverview?.outdatedDevicesCount ?? 0)
                : (legacyOverview?.outdatedCount ?? 0)
              const boundDevicesCount = legacyOverview?.boundDevicesCount ?? 0
              const boundAgentsCount = legacyOverview?.boundAgentsCount ?? 0
              const rawLocal = accountProviderById.get(profile.id)
              const pendingSync = Boolean(
                activeAccount &&
                  profile.kind === "custom" &&
                  rawLocal &&
                  rawLocal.syncedHash !== rawLocal.hash
              )

              const modelsSummary =
                enabledModelsCount > 0
                  ? `${t("providers.cardModelsCount", { count: enabledModelsCount })} · ${
                      profile.modelMode === "auto"
                        ? t("providers.cardModelsAuto")
                        : t("providers.cardModelsManual")
                    }`
                  : t("providers.cardModelsUnset")

              const appliedSummary = magpie.hasAnyMagpieDevice
                ? (magpieOverview?.syncedDevicesCount ?? 0) === 0
                  ? t("gateway.cardNotSynced")
                  : (magpieOverview?.outdatedDevicesCount ?? 0) > 0
                    ? t("gateway.cardSyncedNeedsUpdate", {
                        synced: magpieOverview!.syncedDevicesCount,
                        outdated: magpieOverview!.outdatedDevicesCount,
                      })
                    : magpieOverview!.syncedDevicesCount === 1
                      ? t("gateway.cardSyncedSingle")
                      : t("gateway.cardSyncedDevices", {
                          count: magpieOverview!.syncedDevicesCount,
                        })
                : boundAgentsCount === 0
                  ? t("providers.cardNotApplied")
                  : boundDevicesCount === 1
                    ? t("providers.cardAppliedSingleDevice", { agents: boundAgentsCount })
                    : t("providers.cardAppliedSummary", {
                        devices: boundDevicesCount,
                        agents: boundAgentsCount,
                      })

              const formattedBalance =
                profile.kind === "tokens-anywhere"
                  ? formatTokensUsdBalance(tokensBalance?.available)
                  : null
              const billingHref =
                profile.kind === "tokens-anywhere"
                  ? tokensBalance?.billing_url || tokensBillingUrl(profile.tokensMeta?.tokensUrl)
                  : null

              return (
                <article
                  key={profile.id}
                  data-slot="profile-card"
                  className={cn(
                    "flex flex-col justify-between gap-4 rounded-2xl border bg-card p-4 transition-colors hover:border-foreground/20 sm:min-h-[13.5rem]",
                    outdatedCount > 0 ? "border-warning/45" : "border-border"
                  )}
                >
                  <div className="space-y-3">
                    {/* Header: Name + Status Pill */}
                    <div className="space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <h4 className="min-w-0 truncate text-sm font-semibold text-foreground">
                          {profile.name}
                        </h4>
                        {outdatedCount > 0 ? (
                          <Badge
                            variant="warning"
                            className="h-5 shrink-0 px-2 text-[11px] font-normal tabular-nums"
                          >
                            {magpie.hasAnyMagpieDevice
                              ? t("gateway.cardNeedsUpdateDevices", { count: outdatedCount })
                              : t("providers.cardNeedsUpdate", { count: outdatedCount })}
                          </Badge>
                        ) : profile.kind === "tokens-anywhere" ? (
                          <Badge
                            variant="secondary"
                            className="h-5 shrink-0 gap-1.5 px-2 text-[11px] font-normal"
                          >
                            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                            {t("providers.cardConnected")}
                          </Badge>
                        ) : pendingSync ? (
                          <Badge
                            variant="outline"
                            className="h-5 shrink-0 px-2 text-[11px] font-normal text-muted-foreground"
                          >
                            {t("providers.syncBadgePending")}
                          </Badge>
                        ) : null}
                      </div>
                      {host && (
                        <p className="truncate font-mono text-xs text-muted-foreground">{host}</p>
                      )}
                    </div>

                    {/* Protocol Pills */}
                    {eps.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {eps.map((ep) => (
                          <span
                            key={ep.format}
                            className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground"
                          >
                            {formatShortLabel(ep.format)}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Quiet Metadata Summary */}
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p className="truncate tabular-nums">{modelsSummary}</p>
                      <p className="truncate tabular-nums">{appliedSummary}</p>
                      {profile.kind === "tokens-anywhere" && billingHref && (
                        <div
                          data-slot="tokens-balance-row"
                          className="flex items-center justify-between gap-2 pt-1"
                        >
                          <span className="truncate tabular-nums">
                            {tokensBalanceLoading && formattedBalance === null ? (
                              <Skeleton className="inline-block h-3.5 w-20 rounded-full bg-foreground/10 align-middle" />
                            ) : formattedBalance !== null ? (
                              <>
                                <span>{t("gateway.tokensBalanceLabel")} </span>
                                <span className="font-medium text-foreground">{formattedBalance}</span>
                              </>
                            ) : null}
                          </span>
                          <button
                            type="button"
                            onClick={() => openExternalUrl(billingHref)}
                            className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-foreground/80 underline-offset-2 transition-colors hover:text-foreground hover:underline"
                          >
                            <span>{t("gateway.tokensTopUp")}</span>
                            <ExternalLinkIcon className="size-3" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Card Footer: Strictly 2 actions (Edit & Sync to Devices) */}
                  <div className="mt-4 flex items-center gap-2 border-t border-border/70 pt-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="flex-1"
                      onClick={() => updateEditorMode({ kind: "edit", profileId: profile.id }, { title: profile.name })}
                    >
                      {t("providers.cardEdit")}
                    </Button>
                    <Button
                      type="button"
                      variant={outdatedCount > 0 ? "default" : "secondary"}
                      size="sm"
                      className="flex-1"
                      disabled={onlineDevicesCount === 0}
                      onClick={() => openSyncForProfile(profile.id)}
                    >
                      {t("providers.cardApply")}
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
        )}

        {/* Read-only disclosure for existing user-owned local Magpie providers */}
        {magpie.localUserMagpieProviders.length > 0 && (
          <details
            data-slot="local-magpie-providers"
            className="group rounded-2xl border border-border/70 bg-card/60 px-4 py-3 text-xs"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-foreground [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1.5">
                <ChevronRightIcon
                  className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90"
                  aria-hidden="true"
                />
                <span>
                  {t("gateway.localMagpieProvidersTitle", {
                    count: magpie.localUserMagpieProviders.length,
                  })}
                </span>
              </span>
              <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                {t("gateway.localMagpieBadge")}
              </Badge>
            </summary>
            <p className="mt-2 leading-relaxed text-muted-foreground">
              {t("gateway.localMagpieProvidersDesc")}
            </p>
            <ul className="mt-2.5 divide-y divide-border/60 rounded-xl border border-border/60 bg-background/50">
              {magpie.localUserMagpieProviders.map((prov) => (
                <li
                  key={prov.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <span className="truncate font-medium text-foreground">{prov.name}</span>
                    {prov.models.length > 0 && (
                      <span className="ml-1.5 text-muted-foreground tabular-nums">
                        · {t("providers.cardModelsCount", { count: prov.models.length })}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {prov.protocols.map((proto) => (
                      <span
                        key={proto}
                        className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground"
                      >
                        {formatShortLabel(magpieProtocolToProviderFormat(proto))}
                      </span>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </details>
        )}

        {magpie.hasAnyMagpieDevice && (
          <p className="px-1 text-xs text-muted-foreground">
            {poweredBefore}
            <a
              href={MAGPIE_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              Magpie
            </a>
            {poweredAfter}
          </p>
        )}
      </Group>

      {/* Simplified Sync to Devices Dialog (Magpie) */}
      <ModelGatewaySyncDialog
        key={syncingProfile ? syncingProfile.id : "sync-closed"}
        profile={syncingProfile}
        devices={devices}
        preferredDeviceId={localMachineId}
        snapshotsByDeviceId={magpie.snapshotsByDeviceId}
        loadingSnapshots={magpie.loading}
        tunnelManager={tunnelManager}
        onClose={() => setSyncingProfileId(null)}
        onSynced={() => {
          magpie.refresh()
          refreshBindings()
        }}
        onOpenLegacyApply={() => {
          if (syncingProfile) setLegacyApplyingProfileId(syncingProfile.id)
        }}
      />

      {/* Legacy Apply to Devices Matrix Dialog (fallback for pre-Magpie Connectors) */}
      <ModelGatewayApplyDialog
        key={legacyApplyingProfile ? legacyApplyingProfile.id : "legacy-closed"}
        profile={legacyApplyingProfile}
        devices={devices}
        preferredDeviceId={localMachineId}
        tunnelManager={tunnelManager}
        onClose={() => setLegacyApplyingProfileId(null)}
        onApplied={refreshBindings}
      />

      <TokensConnectDialog
        open={tokensConnectOpen}
        onOpenChange={setTokensConnectOpen}
        returnTo="/?settings=providers"
      />
    </div>
  )
}
