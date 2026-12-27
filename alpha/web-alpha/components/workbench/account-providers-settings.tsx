"use client"

// Settings › Account & Cloud › Model Gateway:
//   Unified Model Gateway view backed by AA's first-party native direct Agent Config engine
//   (zero local proxy daemon, zero port conflicts; automatic fallback to legacy `beta.7` bindings):
//   - 2-column Profile card grid (Tokens Anywhere with live USD balance & top-up + custom multi-protocol Profiles)
//   - Dead localhost proxy detection banner with 1-click restore cleanup
//   - In-panel subpage editor (no stacked modal)
//   - Cross-device × multi-agent Apply matrix with vendor/model filtering & official-auth protection

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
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

import { BrandWordmark } from "@/components/brand-wordmark"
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
import {
  ModelProfileEditor,
  type ModelProfileEditorActionHandle,
  type ModelProfileEditorBarState,
} from "@/components/workbench/model-profile-editor"
import {
  useDevicesProviderBindings,
  type DeviceBindingEntryView,
  type ProfileBindingOverview,
} from "@/components/workbench/use-device-bindings"
import { useDeviceAgentConfigs } from "@/components/workbench/use-device-configs"
import {
  formatTokensUsdBalance,
  launchTokensAuthorize,
  resolveAvailableTokensSites,
  startTokensConnect,
  tokensBillingUrl,
} from "@/lib/providers/tokens"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import { getDesktopBridge } from "@/lib/platform/desktop"
import {
  activeEndpoints,
  formatShortLabel,
  localAccountProviderToProfile,
  profileHostSummary,
  TOKENS_PROFILE_ID,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import { shallowEqual, useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import { useAccountProviders } from "@/lib/state/account-providers-context"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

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
  const hideModelCredentials = useModelCredentialsRestricted()
  const { hasAccount, devices, localDeviceId } = useHostMirror(
    (s) => ({
      hasAccount: s.accountId !== null,
      devices: s.devices,
      localDeviceId: s.localDeviceId,
    }),
    shallowEqual
  )
  const tunnelManager = useHostTunnelManager()
  const desktopState = useOptionalWorkbench()?.desktopState ?? null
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
  } = useAccountProviders()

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
  const [applyingProfileId, setApplyingProfileId] = useState<string | null>(null)
  const [tokensConnectOpen, setTokensConnectOpen] = useState(false)
  const [cleaningProxies, setCleaningProxies] = useState(false)
  const balanceFetchedKeyRef = useRef<string | null>(null)

  const localMachineId =
    localDeviceId ?? desktopState?.status?.device_id ?? desktopState?.localConnection?.deviceId ?? null

  const deviceConfigs = useDeviceAgentConfigs({
    devices,
    tunnelManager,
    enabled: !hideModelCredentials && providersHydrated,
    preferredDeviceId: localMachineId,
  })

  // Automatic `beta.7` fallback for older Connectors that predate `list_agent_configs`.
  const { overviewByProfileId: legacyOverviewByProfileId, refresh: refreshLegacyBindings } =
    useDevicesProviderBindings({
      devices,
      tunnelManager,
      profiles: modelProfiles,
      enabled: !hideModelCredentials && providersHydrated && deviceConfigs.allOnlineAreLegacy,
    })

  // Synthesize unified ProfileBindingOverview from native agent-config inspections (plus any legacy fallback).
  const overviewByProfileId = useMemo<Record<string, ProfileBindingOverview>>(() => {
    if (!deviceConfigs.hasAnyNativeConfigDevice) {
      return legacyOverviewByProfileId
    }
    const grouped = new Map<string, DeviceBindingEntryView[]>()
    for (const snap of deviceConfigs.snapshots) {
      if (!snap.supported) continue
      for (const cfg of snap.configs) {
        if (cfg.mode !== "aa_profile" || !cfg.active_profile_id) continue
        const list = grouped.get(cfg.active_profile_id) ?? []
        list.push({
          deviceId: snap.device.id,
          deviceName: snap.device.name,
          agentId: cfg.agent_id,
          binding: {
            agent_id: cfg.agent_id,
            local_provider_id: `aa:${cfg.active_profile_id}`,
            source_provider_id: cfg.active_profile_id,
            source_format: cfg.active_format ?? cfg.default_format ?? "openai-completions",
            applied_hash: "",
            applied_summary: {
              name: cfg.active_profile_name ?? cfg.active_profile_id,
              base_url: cfg.base_url ?? "",
              key_fingerprint: cfg.key_fingerprint ?? "",
              format: cfg.active_format ?? cfg.default_format ?? "openai-completions",
              models: cfg.models.map((m) => m.id),
            },
            applied_at: "",
            is_current: true,
          },
          agentState: null,
          drift: null,
        })
        grouped.set(cfg.active_profile_id, list)
      }
    }
    const out: Record<string, ProfileBindingOverview> = {}
    for (const profile of modelProfiles) {
      const entries = grouped.get(profile.id) ?? []
      const deviceSet = new Set(entries.map((e) => e.deviceId))
      out[profile.id] = {
        boundDevicesCount: deviceSet.size,
        boundAgentsCount: entries.length,
        outdatedCount: 0,
        activeOnlineCount: entries.length,
        entries,
      }
    }
    return out
  }, [
    deviceConfigs.hasAnyNativeConfigDevice,
    deviceConfigs.snapshots,
    legacyOverviewByProfileId,
    modelProfiles,
  ])

  // Lazily fetch Tokens Anywhere balance once when Model Gateway opens with an active connection.
  useEffect(() => {
    if (hideModelCredentials || !tokensProfile) {
      balanceFetchedKeyRef.current = null
      return
    }
    const key = `${tokensProfile.tokensMeta?.tokensUrl ?? ""}::${tokensProfile.defaultApiKey.slice(0, 8)}`
    if (balanceFetchedKeyRef.current === key) return
    balanceFetchedKeyRef.current = key
    void refreshTokensBalance()
  }, [hideModelCredentials, refreshTokensBalance, tokensProfile])

  const openExternalUrl = useCallback((url: string) => {
    const bridge = getDesktopBridge()
    if (bridge) {
      void bridge.openExternal(url).catch((err) => toast.error(inspectRpcError(err).message))
    } else if (isNativeMobileBridgeActive()) {
      getMobileBridge().navOpenLink(url)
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

  const applyingProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!applyingProfileId) return null
    return modelProfiles.find((p) => p.id === applyingProfileId) ?? null
  }, [applyingProfileId, modelProfiles])

  const accountProviderById = useMemo(
    () => new Map(accountProviders.map((p) => [p.id, p])),
    [accountProviders]
  )

  const handleRemoveProfile = useCallback(
    async (profile: ModelProviderProfile, revertOnlineAgents: boolean) => {
      let revertedCount = 0
      if (revertOnlineAgents && tunnelManager) {
        if (deviceConfigs.hasAnyNativeConfigDevice) {
          await Promise.allSettled(
            deviceConfigs.snapshots.flatMap((snap) => {
              if (!snap.supported) return []
              return snap.configs
                .filter((cfg) => cfg.mode === "aa_profile" && cfg.active_profile_id === profile.id)
                .map(async (cfg) => {
                  await tunnelManager.restoreAgentConfig(snap.device, cfg.agent_id, true)
                  revertedCount += 1
                })
            })
          )
        } else {
          const overview = legacyOverviewByProfileId[profile.id]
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
      deviceConfigs.refresh()
      refreshLegacyBindings()
      toast.success(
        revertedCount > 0
          ? t("providers.editorRemovedAndReverted", { count: revertedCount })
          : t("providers.editorRemovedToast", { name: profile.name })
      )
    },
    [
      deleteAccountProvider,
      deviceConfigs,
      devices,
      disconnectTokens,
      legacyOverviewByProfileId,
      refreshLegacyBindings,
      t,
      tunnelManager,
    ]
  )

  const handleRestoreAllProxies = useCallback(async () => {
    if (!tunnelManager || cleaningProxies) return
    const targets = deviceConfigs.snapshots.flatMap((snap) =>
      snap.supported
        ? snap.configs
            .filter((cfg) => cfg.mode === "external_proxy" && cfg.supports_model_config)
            .map((cfg) => ({ device: snap.device, agentId: cfg.agent_id }))
        : []
    )
    if (targets.length === 0) return
    setCleaningProxies(true)
    let ok = 0
    let fail = 0
    await Promise.allSettled(
      targets.map(async ({ device, agentId }) => {
        try {
          await tunnelManager.restoreAgentConfig(device, agentId, true)
          ok += 1
        } catch {
          fail += 1
        }
      })
    )
    setCleaningProxies(false)
    deviceConfigs.refresh()
    if (fail === 0 && ok > 0) {
      toast.success(t("gateway.proxyRestoreDone", { count: ok }))
    } else if (ok > 0 || fail > 0) {
      toast.error(t("providers.applyPartial", { ok, fail }))
    }
  }, [cleaningProxies, deviceConfigs, t, tunnelManager])

  const handleRefreshAll = useCallback(async () => {
    await Promise.allSettled([
      syncProvidersNow(),
      tokensProfile ? refreshTokens() : Promise.resolve(),
      tokensProfile ? refreshTokensBalance() : Promise.resolve(),
    ])
    deviceConfigs.refresh()
    refreshLegacyBindings()
  }, [deviceConfigs, refreshLegacyBindings, refreshTokens, refreshTokensBalance, syncProvidersNow, tokensProfile])

  if (hideModelCredentials) {
    return (
      <div
        data-slot="providers-restricted-notice"
        className="space-y-1.5 rounded-2xl bg-card px-5 py-6"
      >
        <h2 className="text-base font-semibold text-foreground">
          {t("providers.unavailableTitle")}
        </h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {t("providers.unavailableDesc")}
        </p>
      </div>
    )
  }

  // In-panel Subpage Editor (`← Model Gateway / {Profile Name}`)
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
            deviceConfigs.refresh()
            refreshLegacyBindings()
            return asProfile
          }}
          onSaveTokensOverrides={async (overrides) => {
            await saveTokensOverrides(overrides)
            deviceConfigs.refresh()
            refreshLegacyBindings()
          }}
          onOpenTokensConnect={() => void handleStartTokensConnect()}
          onRefreshTokens={async () => {
            await refreshTokens()
            deviceConfigs.refresh()
            refreshLegacyBindings()
          }}
          onApply={(p) => setApplyingProfileId(p.id)}
          onRemove={handleRemoveProfile}
        />

        <ModelGatewayApplyDialog
          key={applyingProfile ? applyingProfile.id : "apply-closed"}
          profile={applyingProfile}
          devices={devices}
          preferredDeviceId={localMachineId}
          tunnelManager={tunnelManager}
          onClose={() => setApplyingProfileId(null)}
          onApplied={() => {
            deviceConfigs.refresh()
            refreshLegacyBindings()
          }}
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
  const restorableProxyCount = deviceConfigs.snapshots.reduce(
    (sum, snap) =>
      sum +
      (snap.supported
        ? snap.configs.filter((cfg) => cfg.mode === "external_proxy" && cfg.supports_model_config).length
        : 0),
    0
  )

  return (
    <div className="flex flex-col gap-5">
      {/* Intro row + unified action bar (parent Settings pane / native nav bar already shows the title) */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
          {t("providers.poolDesc")}
          <HelpLearnMoreLink href="/help/credentials" onNavigate={onNavigateHelp} />
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasAccount && (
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
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="gap-1"
                >
                  <PlusIcon className="size-3" aria-hidden="true" />
                  {t("providers.addMenu")}
                  <ChevronDownIcon className="size-3 opacity-80" aria-hidden="true" />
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
                    {tokensProfile && (
                      <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                        {t("providers.cardConnected")}
                      </Badge>
                    )}
                  </span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => updateEditorMode({ kind: "new-custom" })}>
                {t("providers.addCustomTitle")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Urgent banners only (locked cloud PIN, sync error, leftover local proxy) */}
      {hasAccount && encryptionEnabled && !encryptionUnlocked && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-2xl bg-warning/10 px-4 py-3 text-xs text-warning sm:flex-row sm:items-center sm:justify-between sm:gap-2.5"
        >
          <span className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
            <LockIcon className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 leading-relaxed">
              {lockedCloudProvidersCount > 0
                ? t("providers.lockedNotice", { count: lockedCloudProvidersCount })
                : t("providers.lockedNoticeZero")}
            </span>
          </span>
          {onOpenSyncPin && (
            <Button
              type="button"
              variant="default"
              size="xs"
              className="w-fit shrink-0"
              onClick={onOpenSyncPin}
            >
              {t("providers.unlockAction")}
              <ArrowRightIcon data-icon="inline-end" className="size-3" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {providersSyncError && (
        <div
          role="alert"
          className="space-y-2 rounded-2xl bg-destructive/10 px-4 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 text-destructive">
              {t("providers.syncFailedSummary")}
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
          <details className="text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">
              {t("providers.syncFailedDetails")}
            </summary>
            <p className="mt-1.5 break-words font-mono text-xs text-muted-foreground">
              {providersSyncError}
            </p>
          </details>
        </div>
      )}

      {deviceConfigs.proxyWarningCount > 0 && (
        <div
          role="status"
          data-slot="providers-proxy-warning"
          className="flex flex-col gap-2 rounded-2xl bg-warning/10 px-4 py-3 text-xs text-warning sm:flex-row sm:items-center sm:justify-between sm:gap-3"
        >
          <span className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
            <span className="leading-relaxed">
              {t("gateway.proxyWarningBanner", { count: deviceConfigs.proxyWarningCount })}
            </span>
          </span>
          {restorableProxyCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="w-fit shrink-0"
              disabled={cleaningProxies}
              onClick={() => void handleRestoreAllProxies()}
            >
              {cleaningProxies && (
                <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
              )}
              {t("gateway.proxyRestoreAllAction")}
            </Button>
          )}
        </div>
      )}

      {/* Primary content: Model Gateway profiles */}
      {!providersHydrated ? (
        <div role="status" aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only">{t("common.loading")}</span>
          {[0, 1].map((idx) => (
            <div
              key={idx}
              aria-hidden="true"
              className="space-y-3 rounded-2xl bg-card p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-2">
                  <Skeleton className="h-4 w-32 rounded-full bg-foreground/10" />
                  <Skeleton className="h-3 w-44 rounded-full bg-foreground/10" />
                </div>
                <div className="flex gap-2">
                  <Skeleton className="h-8 w-14 rounded-full bg-foreground/10" />
                  <Skeleton className="h-8 w-16 rounded-full bg-foreground/10" />
                </div>
              </div>
              <div className="flex gap-1.5">
                <Skeleton className="h-5 w-16 rounded-md bg-foreground/10" />
                <Skeleton className="h-5 w-16 rounded-md bg-foreground/10" />
              </div>
            </div>
          ))}
        </div>
      ) : modelProfiles.length === 0 ? (
        /* Empty state: 2-option starter grid (Tokens Anywhere template + Custom Configuration) */
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {canConnectTokens && (
            <article className="flex flex-col justify-between gap-4 rounded-2xl bg-card p-4">
              <div className="space-y-2">
                <div className="flex min-h-6 items-center pb-0.5">
                  <BrandWordmark
                    name={t("providers.addTokensTemplateTitle")}
                    size="sm"
                    className="text-xl text-foreground"
                  />
                </div>
                <p className="whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
                  {t("providers.addTokensTemplateDesc")}
                </p>
              </div>
              <div className="border-t border-border/60 pt-3">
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

          <article className="flex flex-col justify-between gap-4 rounded-2xl bg-card p-4">
            <div className="space-y-2">
              <div className="flex min-h-6 items-center">
                <h4 className="truncate text-sm font-semibold text-foreground">
                  {t("providers.addCustomTitle")}
                </h4>
              </div>
              <p className="whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
                {t("providers.addCustomDesc")}
              </p>
            </div>
            <div className="border-t border-border/60 pt-3">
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
        /* Clean full-width stacked Profile cards: balanced proportions for 1 or many profiles */
        <div data-slot="providers-profile-grid" className="flex flex-col gap-3">
          {modelProfiles.map((profile) => {
            const eps = activeEndpoints(profile)
            const host = profileHostSummary(profile)
            const enabledModelsCount = profile.models.filter((m) => m.enabled !== false).length
            const nativeApplied = deviceConfigs.appliedDevicesCountByProfileId[profile.id]
            const legacyOverview = legacyOverviewByProfileId[profile.id]
            const outdatedCount = deviceConfigs.hasAnyNativeConfigDevice
              ? 0
              : (legacyOverview?.outdatedCount ?? 0)
            const boundDevicesCount = deviceConfigs.hasAnyNativeConfigDevice
              ? (nativeApplied?.devicesCount ?? 0)
              : (legacyOverview?.boundDevicesCount ?? 0)
            const boundAgentsCount = deviceConfigs.hasAnyNativeConfigDevice
              ? (nativeApplied?.agentsCount ?? 0)
              : (legacyOverview?.boundAgentsCount ?? 0)
            const rawLocal = accountProviderById.get(profile.id)
            const pendingSync = Boolean(
              hasAccount &&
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

            const appliedSummary =
              boundAgentsCount === 0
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
                  "rounded-2xl bg-card p-4 transition-colors",
                  outdatedCount > 0 && "ring-1 ring-warning/40"
                )}
              >
                {/* Row 1: Identity on left, Edit + primary Apply on right */}
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      {profile.kind === "tokens-anywhere" ? (
                        <h4 className="flex items-center pb-0.5">
                          <BrandWordmark
                            name={profile.name}
                            size="sm"
                            className="text-xl text-foreground"
                          />
                        </h4>
                      ) : (
                        <h4 className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground">
                          {profile.name}
                        </h4>
                      )}
                      {outdatedCount > 0 ? (
                        <Badge
                          variant="warning"
                          className="h-5 shrink-0 px-2 text-xs font-normal tabular-nums"
                        >
                          {t("providers.cardNeedsUpdate", { count: outdatedCount })}
                        </Badge>
                      ) : profile.kind === "tokens-anywhere" ? (
                        <span className="inline-flex shrink-0 translate-y-[1px] items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                          {t("providers.cardConnected")}
                        </span>
                      ) : pendingSync ? (
                        <Badge
                          variant="outline"
                          className="h-5 shrink-0 px-2 text-xs font-normal text-muted-foreground"
                        >
                          {t("providers.syncBadgePending")}
                        </Badge>
                      ) : null}
                    </div>
                    {host && (
                      <p className="truncate font-mono text-xs text-muted-foreground">{host}</p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        updateEditorMode({ kind: "edit", profileId: profile.id }, { title: profile.name })
                      }
                    >
                      {t("providers.cardEdit")}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      disabled={onlineDevicesCount === 0}
                      onClick={() => setApplyingProfileId(profile.id)}
                    >
                      {t("providers.cardApply")}
                    </Button>
                  </div>
                </div>

                {/* Row 2: Quiet protocol tags + model/applied metadata */}
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
                  {eps.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      {eps.map((ep) => (
                        <span
                          key={ep.format}
                          className="rounded-md bg-secondary px-2 py-0.5 text-xs font-medium text-muted-foreground"
                        >
                          {formatShortLabel(ep.format)}
                        </span>
                      ))}
                    </div>
                  )}
                  <span className="tabular-nums">{modelsSummary}</span>
                  <span className="tabular-nums text-foreground/80">{appliedSummary}</span>
                </div>

                {/* Row 3 (Tokens Anywhere): Clean balance metric + top-up link */}
                {profile.kind === "tokens-anywhere" && billingHref && (
                  <div
                    data-slot="tokens-balance-row"
                    className="mt-3.5 flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-xs"
                  >
                    <div className="flex min-w-0 items-baseline gap-2 tabular-nums">
                      <span className="text-muted-foreground">{t("gateway.tokensBalanceLabel")}</span>
                      {tokensBalanceLoading && formattedBalance === null ? (
                        <Skeleton className="inline-block h-4 w-20 rounded-full bg-foreground/10 align-middle" />
                      ) : formattedBalance !== null ? (
                        <span className="text-sm font-semibold text-foreground">{formattedBalance}</span>
                      ) : (
                        <span className="text-muted-foreground">
                          {t("gateway.tokensBalanceUnavailable")}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => openExternalUrl(billingHref)}
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
                    >
                      <span>{t("gateway.tokensTopUp")}</span>
                      <ExternalLinkIcon className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}

      {/* Unified quiet sync & native-config footer */}
      <div
        data-slot="providers-sync-strip"
        className="space-y-1.5 rounded-2xl bg-card px-4 py-3 text-xs text-muted-foreground"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <span className="flex min-w-0 items-center gap-2">
            {!hasAccount ? (
              <CloudOffIcon className="size-3.5 shrink-0" aria-hidden="true" />
            ) : encryptionEnabled && !encryptionUnlocked ? (
              <LockIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            ) : encryptionEnabled ? (
              <LockOpenIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <CloudIcon className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 leading-relaxed">
              {!hasAccount
                ? t("providers.syncStripLocal")
                : encryptionEnabled
                  ? t("providers.syncStripEncrypted")
                  : t("providers.syncStripStandard")}
            </span>
          </span>
          {hasAccount && onOpenSyncPin && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-mr-2 shrink-0 text-muted-foreground hover:text-foreground"
              onClick={onOpenSyncPin}
            >
              {encryptionEnabled ? t("providers.manageSyncPin") : t("providers.enableSyncPin")}
              <ArrowRightIcon data-icon="inline-end" className="size-3" aria-hidden="true" />
            </Button>
          )}
        </div>
        <p className="leading-relaxed text-muted-foreground/85">{t("gateway.nativeDirectFooter")}</p>
      </div>

      {/* Unified Apply to Devices & Agents Matrix Dialog (Native + beta.7 fallback) */}
      <ModelGatewayApplyDialog
        key={applyingProfile ? applyingProfile.id : "apply-closed"}
        profile={applyingProfile}
        devices={devices}
        preferredDeviceId={localMachineId}
        tunnelManager={tunnelManager}
        onClose={() => setApplyingProfileId(null)}
        onApplied={() => {
          deviceConfigs.refresh()
          refreshLegacyBindings()
        }}
      />

      <TokensConnectDialog
        open={tokensConnectOpen}
        onOpenChange={setTokensConnectOpen}
        returnTo="/?settings=providers"
      />
    </div>
  )
}
