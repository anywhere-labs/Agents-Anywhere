"use client"

// The 「模型与订阅 / 模型网关」 section of an agent's settings: subscription usage windows read from the device's
// own sign-in (when supported), and first-party native direct model configuration (atomic native file writes,
// immutable first-takeover backups, vendor/model filtering, dead-proxy cleanup; automatic `beta.7` fallback).

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import {
  summarizeVisibleVendors,
  VendorModelFilterPanel,
  type VendorFilterModelItem,
} from "@/components/workbench/vendor-model-filter"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { AgentConfigInspection } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  activeEndpoints,
  applyProfileToDeviceAgent,
  compatibleFormatsForAgent,
  enabledModelsForFormat,
  evaluateBindingDrift,
  formatShortLabel,
  profileHostSummary,
  type BindingDriftResult,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  cleanModelDisplayName,
  defaultVisibleBareModelIdsForAgent,
  isAgentConfigUnsupportedError,
  isNativeConfigurableAgent,
  profileToApplyConfigInput,
  recommendModelFromProfileForAgent,
} from "@/lib/providers/vendor-models"
import { useOptionalAccountProviders } from "@/lib/state/account-providers-context"
import type {
  AgentEntry,
  DeviceRecord,
  ModelProvider,
  ProviderApiFormat,
  ProviderBindingInfo,
  ProviderCapabilities,
  ProviderInput,
  ProviderList,
} from "@/lib/types/v3"
import { isGatewayUrl } from "@/lib/workbench/agents"
import {
  formatUsageAge,
  formatUsageReset,
  subscriptionUsageCache,
  usageWindowKey,
  useSubscriptionUsage,
  useUsageClock,
} from "@/lib/workbench/subscription-usage"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const CC_SWITCH_URL = "https://github.com/farion1231/cc-switch"

const ALL_FORMATS: ProviderApiFormat[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]

/** Fallback provider capabilities when connected to an older connector that predates `list_providers.capabilities`. */
export function fallbackProviderCapabilities(agentId: string): ProviderCapabilities {
  switch (agentId) {
    case "claude":
      return {
        supported_formats: ["anthropic-messages"],
        default_format: "anthropic-messages",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "codex":
      return {
        supported_formats: ["openai-responses", "openai-completions"],
        default_format: "openai-responses",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "antigravity":
      return {
        supported_formats: ["google-generative-ai", "openai-completions"],
        default_format: "google-generative-ai",
        supports_multi_model: true,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "pi":
    case "opencode":
      return {
        supported_formats: [...ALL_FORMATS],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: true,
      }
    case "minimax":
      return {
        supported_formats: ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"],
        default_format: "anthropic-messages",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "kilo":
    case "kimi":
    case "omp":
      return {
        supported_formats: [...ALL_FORMATS],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "qwen":
      return {
        supported_formats: ["openai-completions", "anthropic-messages", "google-generative-ai"],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "goose":
      return {
        supported_formats: ["openai-completions", "anthropic-messages"],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "copilot":
      return {
        supported_formats: ["openai-completions", "anthropic-messages"],
        default_format: "openai-completions",
        supports_multi_model: false,
        requires_model: true,
        cc_switch_compatible: false,
      }
    default:
      return {
        supported_formats: ["openai-completions"],
        default_format: "openai-completions",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: false,
      }
  }
}

export function formatLabelKey(format: ProviderApiFormat) {
  switch (format) {
    case "openai-completions":
      return "models.format.openaiCompletions" as const
    case "openai-responses":
      return "models.format.openaiResponses" as const
    case "anthropic-messages":
      return "models.format.anthropicMessages" as const
    case "google-generative-ai":
      return "models.format.googleGenai" as const
  }
}

export function shortFormatLabel(format: ProviderApiFormat): string {
  switch (format) {
    case "openai-completions":
      return "OpenAI"
    case "openai-responses":
      return "Responses"
    case "anthropic-messages":
      return "Anthropic"
    case "google-generative-ai":
      return "Gemini"
  }
}

/** Combine primary model + comma/newline-separated extra models into a deduplicated ordered array (primary first). */
export function parseProviderModels(primaryModel: string, extraModelsRaw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(primaryModel)
  for (const token of extraModelsRaw.split(/[\r\n,，]+/)) {
    push(token)
  }
  return out
}

/** Format additional models (excluding primary `model`) for the multiline edit textarea. */
export function formatExtraModels(provider: Pick<ModelProvider, "model" | "models"> | null): string {
  if (!provider?.models || provider.models.length === 0) return ""
  const primary = provider.model?.trim()
  return provider.models.filter((m) => m.trim() && m.trim() !== primary).join("\n")
}

/** Build the secondary metadata line for a provider row (base URL + primary model + extra model count). */
export function formatProviderSummary(provider: Pick<ModelProvider, "base_url" | "model" | "models">): string | undefined {
  const primary = provider.model?.trim() || provider.models?.[0]?.trim()
  const uniqueCount = new Set(
    [primary, ...(provider.models ?? [])].map((m) => m?.trim()).filter((m): m is string => Boolean(m))
  ).size
  const modelText = primary ? (uniqueCount > 1 ? `${primary} +${uniqueCount - 1}` : primary) : undefined
  const parts = [provider.base_url, modelText].filter(Boolean)
  return parts.length > 0 ? parts.join(" · ") : undefined
}

export function AgentModels({
  tunnelManager,
  device,
  agentId,
  name,
  entry,
  online,
  onProviderSwitched,
  onSignIn,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  name: string
  entry: AgentEntry
  online: boolean
  /** Called after CC Switch active provider changes so parent state refreshes. */
  onProviderSwitched?: (providerId: string | null) => void
  /** Sign in to the agent again (its subscription's sign-in has run out); absent when it cannot be done here. */
  onSignIn?: () => void
}) {
  const [usageNonce, setUsageNonce] = useState(0)
  const [nativeUnsupported, setNativeUnsupported] = useState(false)

  useEffect(() => {
    setNativeUnsupported(false)
  }, [agentId, device?.id])

  const useNativeConfig = (isNativeConfigurableAgent(agentId) || Boolean(entry.cc_switch)) && !nativeUnsupported

  const handleSwitched = (providerId: string | null) => {
    if (device) subscriptionUsageCache.invalidate(tunnelManager, device.id, agentId)
    setUsageNonce((n) => n + 1)
    onProviderSwitched?.(providerId)
  }

  return (
    <>
      {entry.usage && (
        <UsageGroup
          tunnelManager={tunnelManager}
          device={device}
          agentId={agentId}
          name={name}
          online={online}
          refreshNonce={usageNonce}
          onSignIn={onSignIn}
        />
      )}
      {useNativeConfig ? (
        <NativeAgentConfigGroup
          tunnelManager={tunnelManager}
          device={device}
          agentId={agentId}
          agentName={name}
          entry={entry}
          online={online}
          onSwitched={handleSwitched}
          onUnsupported={() => setNativeUnsupported(true)}
        />
      ) : (
        entry.cc_switch && (
          <ProvidersGroup
            tunnelManager={tunnelManager}
            device={device}
            agentId={agentId}
            entry={entry}
            online={online}
            onSwitched={handleSwitched}
          />
        )
      )}
    </>
  )
}

// ── First-party Native Direct Model Config (zero proxy daemon, immutable backups, vendor/model filter) ──

function NativeAgentConfigGroup({
  tunnelManager,
  device,
  agentId,
  agentName,
  entry,
  online,
  onSwitched,
  onUnsupported,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  agentName: string
  entry: AgentEntry
  online: boolean
  onSwitched: (providerId: string | null) => void
  onUnsupported: () => void
}) {
  const { t, locale } = useI18n()
  const isZh = locale.toLowerCase().startsWith("zh")
  const { openSettings } = useWorkbenchUi()
  const assistant = useOptionalAccountProviders()

  const [inspection, setInspection] = useState<AgentConfigInspection | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [expandedProfileId, setExpandedProfileId] = useState<string | null>(null)
  const [modelByProfileId, setModelByProfileId] = useState<Record<string, string>>({})
  const [visibleModelsByProfileId, setVisibleModelsByProfileId] = useState<Record<string, Set<string>>>({})
  const [unlockPassword, setUnlockPassword] = useState("")
  const [unlocking, setUnlocking] = useState(false)

  const deviceRef = useRef(device)
  deviceRef.current = device
  const onUnsupportedRef = useRef(onUnsupported)
  onUnsupportedRef.current = onUnsupported
  const hasLoadedOnceRef = useRef(false)
  const deviceId = device?.id ?? null
  const deviceModeHint = device?.mode_hint ?? null

  const load = useCallback(
    async (opts?: { silent?: boolean }) => {
      const targetDevice = deviceRef.current
      if (!tunnelManager || !targetDevice || !online) return
      if (!opts?.silent && !hasLoadedOnceRef.current) {
        setLoading(true)
      }
      try {
        const res = await tunnelManager.inspectAgentConfig(targetDevice, agentId)
        hasLoadedOnceRef.current = true
        setInspection(res)
        setFailure(null)
      } catch (err) {
        if (isAgentConfigUnsupportedError(err)) {
          onUnsupportedRef.current()
          return
        }
        setFailure(inspectRpcError(err).message)
      } finally {
        setLoading(false)
      }
    },
    [agentId, online, tunnelManager]
  )

  useEffect(() => {
    hasLoadedOnceRef.current = false
    if (!deviceId || !online || !tunnelManager) return
    queueMicrotask(() => void load())
  }, [agentId, deviceId, deviceModeHint, load, online, tunnelManager])

  const supportedFormatSet = useMemo(
    () => new Set<ProviderApiFormat>(inspection?.supported_formats ?? []),
    [inspection?.supported_formats]
  )

  const compatibleProfiles = useMemo<ModelProviderProfile[]>(() => {
    if (!assistant || !inspection?.supports_model_config) return []
    return assistant.modelProfiles.filter((profile) =>
      activeEndpoints(profile).some((ep) => supportedFormatSet.has(ep.format))
    )
  }, [assistant, inspection?.supports_model_config, supportedFormatSet])

  const getCompatibleModels = useCallback(
    (profile: ModelProviderProfile): VendorFilterModelItem[] => {
      const compatFmts = new Set(
        activeEndpoints(profile)
          .map((ep) => ep.format)
          .filter((fmt) => supportedFormatSet.has(fmt))
      )
      const seen = new Set<string>()
      const out: VendorFilterModelItem[] = []
      for (const m of profile.models) {
        if (m.enabled === false) continue
        const id = m.id.trim()
        if (!id || seen.has(id)) continue
        if (m.formats && m.formats.length > 0 && !m.formats.some((f) => compatFmts.has(f))) continue
        seen.add(id)
        out.push({ id, displayName: cleanModelDisplayName(m.name?.trim() || id) })
      }
      return out
    },
    [supportedFormatSet]
  )

  const handleRestore = async () => {
    if (!tunnelManager || !device || busyKey !== null) return
    setBusyKey("__restore__")
    try {
      await tunnelManager.restoreAgentConfig(device, agentId, true)
      await load()
      onSwitched(null)
      toast.success(t("gateway.agentRevertedOfficial"))
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const handleApplyProfile = async (profile: ModelProviderProfile) => {
    if (!tunnelManager || !device || !inspection || busyKey !== null) return
    setBusyKey(`profile::${profile.id}`)
    try {
      const compatModels = getCompatibleModels(profile)
      const scopedProfile: ModelProviderProfile = {
        ...profile,
        models: profile.models.filter((m) => compatModels.some((cm) => cm.id === m.id.trim())),
      }
      const rec = recommendModelFromProfileForAgent(scopedProfile, agentId)
      const chosenDefault = modelByProfileId[profile.id] || rec.modelId || null
      let selectedModelIds: Set<string> | undefined
      if (inspection.supports_multi_model && compatModels.length > 0) {
        const base =
          visibleModelsByProfileId[profile.id] ??
          new Set(defaultVisibleBareModelIdsForAgent(agentId, compatModels, true))
        selectedModelIds = new Set(base)
        if (chosenDefault && compatModels.some((m) => m.id === chosenDefault)) {
          selectedModelIds.add(chosenDefault)
        }
      }
      const payload = profileToApplyConfigInput(profile, {
        selectedModelIds,
        defaultModel: chosenDefault,
      })
      await tunnelManager.applyAgentConfig(device, agentId, payload, true)
      await load()
      onSwitched(profile.id)
      toast.success(
        chosenDefault
          ? t("gateway.agentModelSwitched", { model: cleanModelDisplayName(chosenDefault) })
          : t("models.switched")
      )
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const encryptionLocked = Boolean(
    assistant && assistant.encryptionEnabled && !assistant.encryptionUnlocked
  )

  const canRestore = Boolean(
    inspection?.supports_model_config &&
      (inspection.mode === "aa_profile" ||
        inspection.mode === "external_proxy" ||
        inspection.has_backup)
  )

  return (
    <div className="space-y-4">
      {/* Dead localhost proxy recovery banner */}
      {inspection?.mode === "external_proxy" && (
        <div
          role="status"
          className="flex flex-col gap-2.5 rounded-2xl border border-warning/35 bg-warning/10 px-4 py-3 text-xs text-warning sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-medium">{t("gateway.agentProxyDetectedTitle")}</p>
              <p className="break-all text-warning/90">
                {t("gateway.agentProxyDetectedDesc", {
                  url: inspection.proxy_url ?? inspection.base_url ?? "127.0.0.1",
                })}
              </p>
            </div>
          </div>
          {inspection.supports_model_config && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!online || busyKey !== null}
              onClick={() => void handleRestore()}
              className="w-fit shrink-0"
            >
              {busyKey === "__restore__" ? (
                <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
              ) : (
                <RotateCcwIcon data-icon="inline-start" className="size-3" />
              )}
              {t("gateway.agentProxyClearRestore")}
            </Button>
          )}
        </div>
      )}

      {/* Current Live Config Status */}
      <Group
        title={entry.usage ? t("models.providers") : undefined}
        action={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("common.refresh")}
            disabled={!online || loading}
            onClick={() => void load()}
          >
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        }
      >
        <Card>
          {!online && !inspection ? (
            <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
          ) : failure && !inspection ? (
            <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <span className="min-w-0 flex-1 break-words text-destructive">{failure}</span>
              <Button variant="outline" size="xs" disabled={!online} onClick={() => void load()}>
                {t("wb.retry")}
              </Button>
            </div>
          ) : !inspection ? (
            <div role="status" aria-busy="true" className="flex items-center justify-between gap-4 py-3">
              <span className="sr-only">{t("common.loading")}</span>
              <div aria-hidden="true" className="space-y-1.5">
                <Skeleton className="h-4 w-28 rounded-full bg-foreground/10" />
                <Skeleton className="h-3 w-44 rounded-full bg-foreground/10" />
              </div>
              <Skeleton className="h-5 w-16 rounded-full bg-foreground/10" />
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium text-foreground">
                    {inspection.mode === "official_auth"
                      ? t("providers.agentTierOfficial")
                      : inspection.mode === "aa_profile"
                        ? inspection.active_profile_name || t("gateway.agentSectionTitle")
                        : inspection.mode === "external_proxy"
                          ? t("gateway.modeExternalProxy")
                          : inspection.mode === "custom_external"
                            ? t("gateway.modeCustomExternal")
                            : t("gateway.modeUnconfigured")}
                  </span>
                  {(inspection.mode === "official_auth" || inspection.mode === "aa_profile") && (
                    <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                      <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                      {t("providers.agentTierInUse")}
                    </Badge>
                  )}
                </div>
                <p className="truncate text-xs text-muted-foreground">
                  {inspection.mode === "official_auth"
                    ? t("providers.agentTierOfficialHint")
                    : [
                        inspection.default_model ? cleanModelDisplayName(inspection.default_model) : null,
                        inspection.base_url ? inspection.base_url : null,
                        inspection.models.length > 1
                          ? t("providers.cardModelsCount", { count: inspection.models.length })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || t("gateway.nativeNotConfiguredHint")}
                </p>
              </div>
              {canRestore && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={!online || busyKey !== null}
                  onClick={() => void handleRestore()}
                >
                  {busyKey === "__restore__" ? (
                    <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                  ) : (
                    <RotateCcwIcon data-icon="inline-start" className="size-3" />
                  )}
                  {t("gateway.restoreOriginalAction")}
                </Button>
              )}
            </div>
          )}
        </Card>
      </Group>

      {/* Read-only notice for accounts-only agents */}
      {inspection && !inspection.supports_model_config && (
        <p className="px-1 text-xs text-muted-foreground">
          {t("gateway.nativeReadOnlyHint", { agent: agentName })}
        </p>
      )}

      {/* Account Model Gateway Profiles */}
      {assistant && inspection?.supports_model_config && (
        <Group
          title={t("providers.agentTierCredentials")}
          action={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1 text-muted-foreground hover:text-foreground"
              onClick={() => openSettings("providers")}
            >
              {t("providers.agentTierManage")}
              <ArrowRightIcon className="size-3" aria-hidden="true" />
            </Button>
          }
        >
          <Card>
            {encryptionLocked && (
              <div className="space-y-2.5 py-3">
                <div className="flex items-start gap-2 text-xs text-warning">
                  <LockIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("providers.agentTierCredentialsLocked")}</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <PasswordInput
                      value={unlockPassword}
                      onChange={(e) => setUnlockPassword(e.target.value)}
                      placeholder={t("signIn.passwordPlaceholder")}
                      showLabel={t("common.showPassword")}
                      hideLabel={t("common.hidePassword")}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!unlockPassword || unlocking}
                    onClick={async () => {
                      setUnlocking(true)
                      try {
                        await assistant.unlockEncryption(unlockPassword)
                        setUnlockPassword("")
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      } finally {
                        setUnlocking(false)
                      }
                    }}
                  >
                    {unlocking && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                    {t("providers.unlockAction")}
                  </Button>
                </div>
              </div>
            )}

            {compatibleProfiles.length === 0 ? (
              <p className="py-3 text-xs text-muted-foreground">
                {t("providers.agentTierCredentialsEmpty")}
              </p>
            ) : (
              compatibleProfiles.map((profile) => {
                const compatModels = getCompatibleModels(profile)
                const scopedProfile: ModelProviderProfile = {
                  ...profile,
                  models: profile.models.filter((m) => compatModels.some((cm) => cm.id === m.id.trim())),
                }
                const rec = recommendModelFromProfileForAgent(scopedProfile, agentId)
                const orderedModels: VendorFilterModelItem[] =
                  rec.sortedModels.length > 0
                    ? rec.sortedModels.map((m) => ({ id: m.id, displayName: m.displayName }))
                    : compatModels
                const chosenDefault =
                  modelByProfileId[profile.id] ??
                  (inspection.mode === "aa_profile" &&
                  inspection.active_profile_id === profile.id &&
                  inspection.default_model &&
                  orderedModels.some((m) => m.id === inspection.default_model)
                    ? inspection.default_model
                    : (rec.modelId ?? ""))
                const visibleSet =
                  visibleModelsByProfileId[profile.id] ??
                  new Set(
                    inspection.mode === "aa_profile" &&
                      inspection.active_profile_id === profile.id &&
                      inspection.models.length > 0
                      ? inspection.models
                          .map((m) => m.id)
                          .filter((id) => orderedModels.some((cm) => cm.id === id))
                      : defaultVisibleBareModelIdsForAgent(agentId, orderedModels, true)
                  )
                const isActive =
                  inspection.mode === "aa_profile" && inspection.active_profile_id === profile.id
                const isExpanded = expandedProfileId === profile.id
                const isBusy = busyKey === `profile::${profile.id}`
                const host = profileHostSummary(profile)
                const missingRequiredModel = inspection.requires_model && orderedModels.length === 0
                const vendorSummary =
                  inspection.supports_multi_model && orderedModels.length > 1
                    ? summarizeVisibleVendors(orderedModels, visibleSet, isZh, t)
                    : null

                return (
                  <div key={profile.id} className="py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {profile.name}
                          </span>
                          {isActive && (
                            <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                              {t("providers.agentTierInUse")}
                            </Badge>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {missingRequiredModel ? (
                            <span className="text-warning">{t("providers.matrixStatusNeedsModel")}</span>
                          ) : (
                            [
                              host,
                              chosenDefault ? cleanModelDisplayName(chosenDefault) : null,
                              vendorSummary,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          )}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {orderedModels.length > 0 && (
                          <Button
                            type="button"
                            variant={isExpanded ? "secondary" : "ghost"}
                            size="xs"
                            disabled={!online || busyKey !== null}
                            onClick={() =>
                              setExpandedProfileId((cur) => (cur === profile.id ? null : profile.id))
                            }
                            className="gap-1 text-muted-foreground hover:text-foreground"
                          >
                            <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
                            {t("gateway.customizeModelsAction")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant={isActive ? "outline" : "default"}
                          disabled={!online || missingRequiredModel || busyKey !== null}
                          onClick={() => void handleApplyProfile(profile)}
                        >
                          {isBusy && (
                            <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                          )}
                          {isActive
                            ? t("providers.agentTierUpdateConfig")
                            : t("providers.agentTierApplyAndUse")}
                        </Button>
                      </div>
                    </div>

                    {isExpanded && orderedModels.length > 0 && (
                      <div className="mt-3 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/20 px-3 py-2">
                          <span className="text-xs text-muted-foreground">
                            {t("gateway.defaultModelLabel")}
                          </span>
                          <DropdownSelect
                            value={chosenDefault}
                            disabled={!online || busyKey !== null}
                            size="xs"
                            variant="outline"
                            className="max-w-[15rem]"
                            label={`${profile.name} default model`}
                            options={[
                              ...(!inspection.requires_model
                                ? [{ value: "", label: t("providers.matrixFollowDefault") }]
                                : []),
                              ...orderedModels.map((m) => ({
                                value: m.id,
                                label:
                                  m.id === rec.modelId
                                    ? `${m.displayName} · ${t("gateway.recommendedBadge")}`
                                    : m.displayName,
                              })),
                            ]}
                            onChange={(next) => {
                              setModelByProfileId((prev) => ({ ...prev, [profile.id]: next }))
                              if (next && inspection.supports_multi_model) {
                                setVisibleModelsByProfileId((prev) => {
                                  const nextSet = new Set(prev[profile.id] ?? visibleSet)
                                  nextSet.add(next)
                                  return { ...prev, [profile.id]: nextSet }
                                })
                              }
                            }}
                          />
                        </div>

                        {inspection.supports_multi_model && orderedModels.length > 1 && (
                          <VendorModelFilterPanel
                            agentId={agentId}
                            models={orderedModels}
                            selectedIds={visibleSet}
                            requiredModelId={chosenDefault || rec.modelId}
                            disabled={!online || busyKey !== null}
                            onChange={(nextSet) =>
                              setVisibleModelsByProfileId((prev) => ({
                                ...prev,
                                [profile.id]: nextSet,
                              }))
                            }
                          />
                        )}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </Card>
        </Group>
      )}

      {inspection?.supports_model_config && (
        <p className="px-1 text-xs text-muted-foreground">{t("gateway.nativeDirectFooter")}</p>
      )}
    </div>
  )
}

// ── Subscription usage ───────────────────────────────────────────────────────────────────────────────────────────

function UsageGroup({
  tunnelManager,
  device,
  agentId,
  name,
  online,
  refreshNonce,
  onSignIn,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  name: string
  online: boolean
  refreshNonce: number
  onSignIn?: () => void
}) {
  const { t, locale } = useI18n()
  const { usage, loading, error: failure, fetchedAt, liveAt, refresh } = useSubscriptionUsage({
    tunnelManager,
    device,
    agentId,
    enabled: online,
    refreshNonce,
  })

  const hasValidUsage = Boolean(usage && usage.status === "ok")
  const clockNow = useUsageClock(hasValidUsage)
  const referenceNow = usage ? Math.max(clockNow, usage.queried_at, fetchedAt, liveAt) : Math.max(clockNow, fetchedAt)
  const ageLabel =
    hasValidUsage && usage ? formatUsageAge(usage.queried_at, referenceNow, locale, t("models.usageAgeJustNow")) : null

  let body: React.ReactNode
  if (!online && !usage) body = <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
  else if (failure && !hasValidUsage) body = <p className="py-3 text-sm text-muted-foreground">{t("models.usageError", { error: failure })}</p>
  else if (!usage) {
    body = (
      <>
        <div role="status" aria-busy="true" className="flex items-center justify-between gap-4 py-3">
          <span className="sr-only">{t("common.loading")}</span>
          <Skeleton className="h-4 w-12 rounded-full bg-foreground/10" />
          <Skeleton className="h-4 w-10 rounded-full bg-foreground/10" />
        </div>
        <div aria-hidden="true" className="space-y-2 py-3">
          <div className="flex items-baseline justify-between gap-4">
            <Skeleton className="h-4 w-14 rounded-full bg-foreground/10" />
            <Skeleton className="h-3.5 w-28 rounded-full bg-foreground/10" />
          </div>
          <Skeleton className="h-1.5 w-full rounded-full bg-foreground/10" />
        </div>
      </>
    )
  } else if (usage.status === "signed_out") body = <p className="py-3 text-sm text-muted-foreground">{t("models.signedOut", { agent: name })}</p>
  else if (usage.status === "expired") {
    body = (
      <Row label={t("models.expired")}>
        {onSignIn && (
          <Button variant="outline" size="sm" disabled={!online} onClick={onSignIn}>
            {t("agentSignIn.action")}
          </Button>
        )}
      </Row>
    )
  } else if (usage.status === "refresh_pending") body = <p className="py-3 text-sm text-muted-foreground">{t("models.refreshPending", { agent: name })}</p>
  else if (usage.status === "error") body = <p className="py-3 text-sm text-muted-foreground">{t("models.usageError", { error: usage.error ?? "" })}</p>
  else {
    body = (
      <>
        {usage.plan && (
          <Row label={t("models.plan")}>
            <span className="text-sm text-muted-foreground">{usage.plan}</span>
          </Row>
        )}
        {usage.windows.map((window) => {
          const percent = Math.min(100, Math.max(0, window.used_percent))
          const resets = window.resets_at
            ? formatUsageReset(window.resets_at, referenceNow, locale, (when) => t("models.resetsIn", { when }))
            : null
          const key = usageWindowKey(window.name)
          return (
            <div key={window.name} className="space-y-2 py-3">
              <div className="flex items-baseline justify-between gap-4 text-sm">
                <span className="text-foreground">{key ? t(key) : window.name}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t("models.used", { percent: Math.round(percent) })}
                  {resets ? ` · ${resets}` : ""}
                </span>
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label={key ? t(key) : window.name}
                aria-valuenow={Math.round(percent)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={cn(
                    "h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
                    percent >= 90 ? "bg-destructive" : "bg-foreground/80"
                  )}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          )
        })}
        {usage.windows.length === 0 && <p className="py-3 text-sm text-muted-foreground">{t("models.noWindows")}</p>}
        {usage.credits !== undefined && (
          <Row label={t("models.credits")}>
            <span className="text-sm tabular-nums text-muted-foreground">{usage.credits.toLocaleString(locale)}</span>
          </Row>
        )}
        {usage.extra?.enabled && (
          <Row label={t("models.extra")}>
            <span className="text-sm tabular-nums text-muted-foreground">
              {usage.extra.used ?? 0}
              {usage.extra.monthly_limit !== undefined ? ` / ${usage.extra.monthly_limit}` : ""}
              {usage.extra.currency ? ` ${usage.extra.currency}` : ""}
            </span>
          </Row>
        )}
        {failure && (
          <p className="py-2 text-xs text-muted-foreground">{t("models.usageError", { error: failure })}</p>
        )}
      </>
    )
  }

  return (
    <Group
      title={t("models.usage")}
      action={
        <>
          {ageLabel && (
            <span className="text-xs tabular-nums text-muted-foreground" data-slot="usage-updated-age">
              {ageLabel}
            </span>
          )}
          <Button variant="ghost" size="icon-xs" aria-label={t("common.refresh")} disabled={!online || loading} onClick={() => void refresh()}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </>
      }
    >
      <Card>{body}</Card>
    </Group>
  )
}

// ── Three-Tier Direct Provider Picker (Official → My Model Credentials → This Device Only) ───────────────────────

type Editing = { provider: ModelProvider | null } | null

function providerToBindingInfo(agentId: string, p: ModelProvider): ProviderBindingInfo | null {
  if (!p.source_provider_id || !p.source_format || !p.applied_hash || !p.applied_summary) {
    return null
  }
  return {
    agent_id: agentId,
    local_provider_id: p.id,
    source_provider_id: p.source_provider_id,
    source_format: p.source_format,
    applied_hash: p.applied_hash,
    applied_summary: p.applied_summary,
    applied_at: p.applied_at ?? "",
    is_current: p.current,
  }
}

function ProvidersGroup({
  tunnelManager,
  device,
  agentId,
  entry,
  online,
  onSwitched,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  entry: AgentEntry
  online: boolean
  onSwitched: (providerId: string | null) => void
}) {
  const { t } = useI18n()
  const { openSettings } = useWorkbenchUi()
  const assistant = useOptionalAccountProviders()
  const [list, setList] = useState<ProviderList | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [switchingKey, setSwitchingKey] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [removing, setRemoving] = useState<ModelProvider | null>(null)
  const [busy, setBusy] = useState(false)
  const [localExpanded, setLocalExpanded] = useState(false)
  const [unlockPassword, setUnlockPassword] = useState("")
  const [unlocking, setUnlocking] = useState(false)
  const [driftByProfileId, setDriftByProfileId] = useState<Record<string, BindingDriftResult | null>>({})

  const deviceRef = useRef(device)
  deviceRef.current = device
  const deviceId = device?.id ?? null
  const deviceModeHint = device?.mode_hint ?? null

  const load = useCallback(async () => {
    const targetDevice = deviceRef.current
    if (!tunnelManager || !targetDevice || !online) return
    try {
      setList(await tunnelManager.listProviders(targetDevice, agentId))
      setFailure(null)
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
    }
  }, [agentId, online, tunnelManager])

  useEffect(() => {
    if (!deviceId || !online || !tunnelManager) return
    queueMicrotask(() => void load())
  }, [agentId, deviceId, deviceModeHint, load, online, tunnelManager])

  const capabilities = useMemo(
    () => list?.capabilities ?? fallbackProviderCapabilities(agentId),
    [agentId, list]
  )
  const selected = list ? (list.selected ?? null) : (entry.cc_switch?.provider?.id ?? null)
  const proxyActive = Boolean(list?.proxy_active)

  const officialRow = useMemo(
    () => list?.providers.find((p) => p.official) ?? null,
    [list]
  )
  const officialActive = officialRow ? selected === officialRow.id : selected === null

  // Compatible account Model Gateway Profiles (Tokens Anywhere + custom Profiles)
  const compatibleProfiles = useMemo<ModelProviderProfile[]>(() => {
    if (!assistant) return []
    return assistant.modelProfiles.filter(
      (profile) => compatibleFormatsForAgent(profile, capabilities).length > 0
    )
  }, [assistant, capabilities])

  // Match each compatible Profile to its bound local entry (if any) on this agent
  const boundLocalByProfileId = useMemo(() => {
    const map = new Map<string, ModelProvider>()
    if (!list) return map
    for (const profile of compatibleProfiles) {
      const bound = list.providers.find(
        (p) => !p.official && p.source_provider_id === profile.id
      )
      if (bound) map.set(profile.id, bound)
    }
    return map
  }, [compatibleProfiles, list])

  // Evaluate drift for bound profiles on this agent (skip until device list has loaded)
  useEffect(() => {
    if (!list) return
    let cancelled = false
    void (async () => {
      const entries = await Promise.all(
        compatibleProfiles.map(async (profile) => {
          const bound = boundLocalByProfileId.get(profile.id)
          if (!bound) return [profile.id, null] as const
          const bindingInfo = providerToBindingInfo(agentId, bound)
          if (!bindingInfo) return [profile.id, null] as const
          const drift = await evaluateBindingDrift(profile, bindingInfo, capabilities)
          return [profile.id, drift] as const
        })
      )
      if (!cancelled) {
        setDriftByProfileId(Object.fromEntries(entries))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [agentId, boundLocalByProfileId, capabilities, compatibleProfiles, list])

  // Device-only entries: non-official providers not bound to any currently visible Profile
  const matchedBoundLocalIds = useMemo(
    () => new Set(Array.from(boundLocalByProfileId.values()).map((p) => p.id)),
    [boundLocalByProfileId]
  )
  const deviceOnlyProviders = useMemo(
    () =>
      (list?.providers ?? []).filter(
        (p) => !p.official && !matchedBoundLocalIds.has(p.id)
      ),
    [list?.providers, matchedBoundLocalIds]
  )
  const hasActiveDeviceOnly = deviceOnlyProviders.some((p) => p.id === selected)
  const showDeviceOnly = localExpanded || hasActiveDeviceOnly

  const chooseDirect = async (providerId: string | null) => {
    if (!tunnelManager || !device || proxyActive) return
    const key = providerId ?? "__official__"
    if (providerId === selected) return
    setSwitchingKey(key)
    try {
      const res = await tunnelManager.switchProvider(device, agentId, providerId, true)
      await load()
      onSwitched(res.provider_id)
      toast.success(t("models.switched"))
    } catch (err) {
      toast.error(providerError(err, t))
    } finally {
      setSwitchingKey(null)
    }
  }

  const handleApplyOrSwitchProfile = async (profile: ModelProviderProfile) => {
    if (!tunnelManager || !device || proxyActive) return
    const bound = boundLocalByProfileId.get(profile.id)
    const drift = driftByProfileId[profile.id]
    const needsApply = !bound || Boolean(drift?.outdated)
    setSwitchingKey(`profile::${profile.id}`)
    try {
      if (!needsApply && bound) {
        if (bound.id === selected) return
        const res = await tunnelManager.switchProvider(device, agentId, bound.id, true)
        await load()
        onSwitched(res.provider_id)
        toast.success(t("models.switched"))
      } else {
        const compat = compatibleFormatsForAgent(profile, capabilities)
        const bindingInfo = bound ? providerToBindingInfo(agentId, bound) : null
        const targetFormat =
          bindingInfo && compat.includes(bindingInfo.source_format)
            ? bindingInfo.source_format
            : compat[0]!
        const res = await applyProfileToDeviceAgent(tunnelManager, device, agentId, profile, {
          format: targetFormat,
          switchAfter: true,
          existingLocalProviderId: bound?.id,
          existingBinding: bindingInfo,
          fallbackCapabilities: capabilities,
          existingProviders: list?.providers,
        })
        await load()
        onSwitched(res.providerId)
        toast.success(t("models.switched"))
      }
    } catch (err) {
      toast.error(providerError(err, t))
    } finally {
      setSwitchingKey(null)
    }
  }

  const remove = async () => {
    if (!tunnelManager || !device || !removing) return
    setBusy(true)
    try {
      await tunnelManager.removeProvider(device, agentId, removing.id)
      setRemoving(null)
      await load()
    } catch (err) {
      toast.error(providerError(err, t))
    } finally {
      setBusy(false)
    }
  }

  const [poweredBefore, poweredAfter = ""] = t("models.poweredBy", { name: "__NAME__" }).split("__NAME__")
  const footerNote = capabilities.cc_switch_compatible ? (
    <p className="px-1 text-xs text-muted-foreground">
      {poweredBefore}
      <a href={CC_SWITCH_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
        CC Switch
      </a>
      {poweredAfter}
    </p>
  ) : (
    <p className="px-1 text-xs text-muted-foreground">{t("models.nativeSyncHint")}</p>
  )

  const encryptionLocked = Boolean(
    assistant && assistant.encryptionEnabled && !assistant.encryptionUnlocked
  )

  return (
    <div className="space-y-4">
      {proxyActive && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-2xl border border-warning/35 bg-warning/10 px-4 py-3 text-xs text-warning"
        >
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-medium">{t("providers.matrixStatusProxyLocked")}</p>
            <p className="text-warning/90">{t("providers.matrixStatusProxyHint")}</p>
          </div>
        </div>
      )}

      {/* Tier 1: Official Sign-In */}
      <Group title={entry.usage ? t("models.providers") : undefined}>
        <Card>
          {!online && !list ? (
            <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
          ) : failure ? (
            <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <span className="min-w-0 flex-1 break-words text-destructive">{failure}</span>
              <Button variant="outline" size="xs" disabled={!online} onClick={() => void load()}>
                {t("wb.retry")}
              </Button>
            </div>
          ) : !list ? (
            <div role="status" aria-busy="true" className="flex items-center justify-between gap-4 py-3">
              <span className="sr-only">{t("common.loading")}</span>
              <div aria-hidden="true" className="space-y-1.5">
                <Skeleton className="h-4 w-28 rounded-full bg-foreground/10" />
                <Skeleton className="h-3 w-44 rounded-full bg-foreground/10" />
              </div>
              <Skeleton className="size-4 rounded-full bg-foreground/10" />
            </div>
          ) : (
            <button
              type="button"
              role="radio"
              aria-checked={officialActive}
              disabled={!online || proxyActive || switchingKey !== null}
              onClick={() => void chooseDirect(officialRow ? officialRow.id : null)}
              className="flex w-full items-center justify-between gap-3 py-3 text-left disabled:opacity-60"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">
                  {officialRow?.name || t("providers.agentTierOfficial")}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t("providers.agentTierOfficialHint")}
                </span>
              </span>
              {switchingKey === (officialRow?.id ?? "__official__") ? (
                <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
              ) : officialActive ? (
                <Badge variant="secondary" className="h-5 gap-1.5 px-2 text-[11px] font-normal">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                  {t("providers.agentTierInUse")}
                </Badge>
              ) : (
                <span className="text-xs text-muted-foreground">{t("providers.agentTierSwitch")}</span>
              )}
            </button>
          )}
        </Card>
      </Group>

      {/* Tier 2: My Model Credentials (Tokens Anywhere + compatible custom Profiles) */}
      {assistant && (
        <Group
          title={t("providers.agentTierCredentials")}
          action={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1 text-muted-foreground hover:text-foreground"
              onClick={() => openSettings("providers")}
            >
              {t("providers.agentTierManage")}
              <ArrowRightIcon className="size-3" aria-hidden="true" />
            </Button>
          }
        >
          <Card>
            {encryptionLocked && (
              <div className="space-y-2.5 py-3">
                <div className="flex items-start gap-2 text-xs text-warning">
                  <LockIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("providers.agentTierCredentialsLocked")}</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <PasswordInput
                      value={unlockPassword}
                      onChange={(e) => setUnlockPassword(e.target.value)}
                      placeholder={t("signIn.passwordPlaceholder")}
                      showLabel={t("common.showPassword")}
                      hideLabel={t("common.hidePassword")}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!unlockPassword || unlocking}
                    onClick={async () => {
                      setUnlocking(true)
                      try {
                        await assistant.unlockEncryption(unlockPassword)
                        setUnlockPassword("")
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      } finally {
                        setUnlocking(false)
                      }
                    }}
                  >
                    {unlocking && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                    {t("providers.unlockAction")}
                  </Button>
                </div>
              </div>
            )}

            {compatibleProfiles.length === 0 ? (
              <p className="py-3 text-xs text-muted-foreground">
                {t("providers.agentTierCredentialsEmpty")}
              </p>
            ) : (
              compatibleProfiles.map((profile) => {
                const bound = boundLocalByProfileId.get(profile.id) ?? null
                const drift = driftByProfileId[profile.id] ?? null
                const compat = compatibleFormatsForAgent(profile, capabilities)
                const activeFormat =
                  bound?.source_format && compat.includes(bound.source_format)
                    ? bound.source_format
                    : compat[0]!
                const formatModels = enabledModelsForFormat(profile, activeFormat)
                const missingRequiredModel =
                  capabilities.requires_model && formatModels.length === 0
                const isActive = Boolean(bound && bound.id === selected)
                const isOutdated = Boolean(drift?.outdated)
                const isBusy = switchingKey === `profile::${profile.id}`
                const host = profileHostSummary(profile)

                return (
                  <div
                    key={profile.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {profile.name}
                        </span>
                        <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground">
                          {formatShortLabel(activeFormat)}
                        </span>
                        {isOutdated && (
                          <Badge variant="warning" className="h-4.5 px-1.5 text-[10px] font-normal">
                            {t("providers.agentTierOutdated")}
                          </Badge>
                        )}
                        {isActive && !isOutdated && (
                          <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                            {t("providers.agentTierInUse")}
                          </Badge>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {missingRequiredModel ? (
                          <span className="text-warning">{t("providers.matrixStatusNeedsModel")}</span>
                        ) : (
                          [
                            host,
                            formatModels.length > 0
                              ? t("providers.cardModelsCount", { count: formatModels.length })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        )}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isActive && !isOutdated ? (
                        <CheckIcon className="size-4 text-success" aria-hidden="true" />
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant={isOutdated ? "default" : "outline"}
                          disabled={
                            !online ||
                            proxyActive ||
                            missingRequiredModel ||
                            switchingKey !== null
                          }
                          onClick={() => void handleApplyOrSwitchProfile(profile)}
                        >
                          {isBusy && (
                            <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                          )}
                          {isOutdated
                            ? t("providers.agentTierUpdateConfig")
                            : bound
                              ? t("providers.agentTierSwitch")
                              : t("providers.agentTierApplyAndUse")}
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </Card>
        </Group>
      )}

      {/* Tier 3: This Device Only (collapsed by default unless one is currently active) */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={showDeviceOnly}
            onClick={() => setLocalExpanded((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronDownIcon
              className={cn(
                "size-3.5 transition-transform duration-150",
                showDeviceOnly && "rotate-180"
              )}
            />
            <span>
              {t("providers.agentTierLocalOnly", { count: deviceOnlyProviders.length })}
            </span>
          </button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!online || proxyActive}
            onClick={() => setEditing({ provider: null })}
          >
            <PlusIcon data-icon="inline-start" className="size-3" />
            {t("providers.agentTierLocalAdd")}
          </Button>
        </div>

        {showDeviceOnly && (
          <Card>
            {deviceOnlyProviders.length === 0 ? (
              <p className="py-3 text-xs text-muted-foreground">
                {t("providers.agentTierLocalOnlyHint")}
              </p>
            ) : (
              deviceOnlyProviders.map((provider) => {
                const active = provider.id === selected
                const summary = formatProviderSummary(provider)
                return (
                  <div key={provider.id} className="flex items-center gap-2 py-2">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!online || proxyActive || switchingKey !== null}
                      onClick={() => void chooseDirect(provider.id)}
                      className="flex min-w-0 flex-1 items-center gap-3 py-1 text-left disabled:opacity-60"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm text-foreground">{provider.name}</span>
                          {capabilities.supported_formats.length > 1 && provider.api_format && (
                            <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                              {shortFormatLabel(provider.api_format)}
                            </Badge>
                          )}
                        </span>
                        {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
                      </span>
                      {switchingKey === provider.id ? (
                        <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
                      ) : (
                        active && <CheckIcon className="size-4 shrink-0 text-success" />
                      )}
                    </button>
                    <span className="flex shrink-0 items-center">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("models.edit", { name: provider.name })}
                        disabled={!online || proxyActive}
                        onClick={() => setEditing({ provider })}
                      >
                        <PencilIcon className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("models.remove", { name: provider.name })}
                        disabled={!online || proxyActive || provider.current || provider.id === selected}
                        onClick={() => setRemoving(provider)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </span>
                  </div>
                )
              })
            )}
          </Card>
        )}
      </section>

      {footerNote}

      <ProviderDialog
        key={editing ? (editing.provider?.id ?? "new") : "closed"}
        editing={editing}
        capabilities={capabilities}
        onClose={() => setEditing(null)}
        save={async (input) => {
          if (!tunnelManager || !device) return false
          try {
            const saved = await tunnelManager.saveProvider(device, { id: agentId, ...input })
            setEditing(null)
            await load()
            if (saved.current) onSwitched(saved.id)
            toast.success(t("common.saved"))
            return saved
          } catch (err) {
            toast.error(providerError(err, t))
            return false
          }
        }}
      />

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null)
        }}
        title={t("models.removeTitle", { name: removing?.name ?? "" })}
        description={t("models.removeDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy}
        onConfirm={() => void remove()}
      />
    </div>
  )
}

function providerError(err: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  const { reason, message } = inspectRpcError(err)
  if (reason === "provider_in_use") return t("models.inUse")
  if (reason === "provider_current") return t("models.isCurrent")
  if (reason === "provider_official") return t("models.providerOfficial")
  if (reason === "cc_switch_proxy_active") return t("models.proxyActive")
  if (reason === "cc_switch_missing") return t("models.ccSwitchMissing")
  if (reason === "cc_switch_unreadable") return t("models.ccSwitchUnreadable")
  if (reason === "provider_invalid") return t("models.providerInvalid")
  return message
}

export function ProviderForm({
  provider,
  capabilities,
  onClose,
  save,
}: {
  provider: ModelProvider | null
  capabilities: ProviderCapabilities
  onClose: () => void
  save: (input: Omit<ProviderInput, "id">) => Promise<unknown>
}) {
  const { t } = useI18n()
  const initialFormat: ProviderApiFormat =
    provider?.api_format && capabilities.supported_formats.includes(provider.api_format)
      ? provider.api_format
      : capabilities.default_format

  const [form, setForm] = useState({
    name: provider?.name ?? "",
    apiFormat: initialFormat,
    url: provider?.base_url ?? "",
    key: "",
    model: provider?.model ?? "",
    extraModels: formatExtraModels(provider),
  })
  const [touched, setTouched] = useState<{ name?: boolean; url?: boolean; key?: boolean; model?: boolean }>({})
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)

  const url = form.url.trim()
  const nameError = !form.name.trim() ? t("models.nameRequired") : undefined
  const urlError = !isGatewayUrl(url) ? t("gateway.urlInvalid") : undefined
  const keyError = !provider && !form.key.trim() ? t("gateway.keyRequired") : undefined
  const modelError = capabilities.requires_model && !form.model.trim() ? t("gateway.modelRequired") : undefined

  const shownNameError = submitted || touched.name ? nameError : undefined
  const shownUrlError = submitted || touched.url ? urlError : undefined
  const shownKeyError = submitted || touched.key ? keyError : undefined
  const shownModelError = submitted || touched.model ? modelError : undefined

  const submit = async () => {
    setSubmitted(true)
    const firstInvalidId = nameError
      ? "provider-name"
      : urlError
        ? "provider-url"
        : keyError
          ? "provider-key"
          : modelError
            ? "provider-model"
            : null
    if (firstInvalidId) {
      document.getElementById(firstInvalidId)?.focus()
      return
    }
    setSaving(true)
    const primaryModel = form.model.trim()
    const payload: Omit<ProviderInput, "id"> = {
      ...(provider ? { provider_id: provider.id } : {}),
      name: form.name.trim(),
      base_url: url,
      api_format: form.apiFormat,
      ...(form.key.trim() ? { api_key: form.key.trim() } : {}),
      model: primaryModel,
      ...(capabilities.supports_multi_model
        ? { models: parseProviderModels(primaryModel, form.extraModels) }
        : {}),
    }
    await save(payload)
    setSaving(false)
  }

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <Field htmlFor="provider-name" label={t("models.name")} error={shownNameError}>
        <Input
          id="provider-name"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, name: true }))}
          aria-invalid={Boolean(shownNameError)}
          maxLength={120}
          required
          autoComplete="off"
          autoFocus
        />
      </Field>

      {capabilities.supported_formats.length > 1 && (
        <Field htmlFor="provider-api-format" label={t("models.apiFormat")}>
          <DropdownSelect
            id="provider-api-format"
            value={form.apiFormat}
            label={t("models.apiFormat")}
            size="default"
            className="w-full justify-between border-input bg-input/30 font-normal"
            contentClassName="min-w-52"
            options={capabilities.supported_formats.map((fmt) => ({
              value: fmt,
              label: t(formatLabelKey(fmt)),
            }))}
            onChange={(next) => setForm((f) => ({ ...f, apiFormat: next }))}
          />
        </Field>
      )}

      <Field htmlFor="provider-url" label={t("gateway.url")} error={shownUrlError}>
        <Input
          id="provider-url"
          type="url"
          value={form.url}
          onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, url: true }))}
          aria-invalid={Boolean(shownUrlError)}
          placeholder="https://api.example.com"
          className="font-mono text-sm"
          required
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      <Field htmlFor="provider-key" label={t("models.apiKey")} error={shownKeyError}>
        <Input
          id="provider-key"
          type="password"
          value={form.key}
          onChange={(e) => setForm((f) => ({ ...f, key: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, key: true }))}
          aria-invalid={Boolean(shownKeyError)}
          placeholder={provider?.has_key ? t("gateway.keySaved") : undefined}
          className="font-mono text-sm"
          required={!provider}
          autoComplete="new-password"
        />
      </Field>

      <Field
        htmlFor="provider-model"
        label={capabilities.requires_model ? t("gateway.model") : t("gateway.modelOptional")}
        error={shownModelError}
      >
        <Input
          id="provider-model"
          value={form.model}
          onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, model: true }))}
          aria-invalid={Boolean(shownModelError)}
          className="font-mono text-sm"
          required={capabilities.requires_model}
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      {capabilities.supports_multi_model && (
        <Field
          htmlFor="provider-extra-models"
          label={t("models.extraModels")}
          hint={t("models.extraModelsHint")}
        >
          <Textarea
            id="provider-extra-models"
            value={form.extraModels}
            onChange={(e) => setForm((f) => ({ ...f, extraModels: e.target.value }))}
            placeholder={t("models.extraModelsPlaceholder")}
            className="min-h-16 max-h-32 font-mono text-sm"
            spellCheck={false}
          />
        </Field>
      )}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={saving}>
          {saving && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
          {t("common.save")}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function ProviderDialog({
  editing,
  capabilities,
  onClose,
  save,
}: {
  editing: Editing
  capabilities: ProviderCapabilities
  onClose: () => void
  save: (input: Omit<ProviderInput, "id">) => Promise<unknown>
}) {
  const { t } = useI18n()
  const provider = editing?.provider ?? null

  return (
    <Dialog open={editing !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{provider ? t("models.editTitle") : t("models.addTitle")}</DialogTitle>
          <DialogDescription className="sr-only">{provider ? t("models.editTitle") : t("models.addTitle")}</DialogDescription>
        </DialogHeader>
        <ProviderForm provider={provider} capabilities={capabilities} onClose={onClose} save={save} />
      </DialogContent>
    </Dialog>
  )
}
