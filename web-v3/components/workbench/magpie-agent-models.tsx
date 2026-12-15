"use client"

// Magpie-powered Agent Settings › Model Gateway picker:
//   - Tier 1: Official Sign-In (`magpie_set_agent_model(agentId, null, true)`)
//   - Tier 2: Model Gateway (install/start if needed, 1-click sync of saved AA profiles,
//     native-matching models surfaced first, cross-protocol models tucked inside a semantic
//     `<details>` disclosure "Show all models (N)", and clean toggle for WorkBuddy).
//   - Calls `onUnsupported()` on pre-Magpie Connectors (`method_not_found`) so `AgentModels`
//     seamlessly falls back to the legacy CC Switch UI.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Card, Group } from "@/components/workbench/settings-parts"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type {
  MagpieAgentState,
  MagpieModelEntry,
  MagpieProviderSummary,
  MagpieStatus,
} from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  compareProfileWithMagpieProviders,
  isMagpieUnsupportedError,
  partitionMagpieModels,
  profileToMagpieSyncInput,
} from "@/lib/providers/magpie"
import { useOptionalAssistant } from "@/lib/state/assistant-context"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const MAGPIE_REPO_URL = "https://github.com/yetone/magpie"

function formatContextK(tokens: number | null): number | null {
  if (!tokens || tokens <= 0) return null
  return Math.round(tokens / 1000)
}

export function MagpieAgentModelGroup({
  tunnelManager,
  device,
  agentId,
  entry,
  online,
  onSwitched,
  onUnsupported,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  entry: AgentEntry
  online: boolean
  onSwitched: (providerId: string | null) => void
  onUnsupported: () => void
}) {
  const { t } = useI18n()
  const { openSettings } = useWorkbenchUi()
  const assistant = useOptionalAssistant()

  const [status, setStatus] = useState<MagpieStatus | null>(null)
  const [agentState, setAgentState] = useState<MagpieAgentState | null>(null)
  const [providers, setProviders] = useState<MagpieProviderSummary[]>([])
  const [models, setModels] = useState<MagpieModelEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!tunnelManager || !device || !online) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const st = await tunnelManager.magpieStatus(device)
      setStatus(st)
      setFailure(null)
      const [agentsRes, providersRes, modelsRes] = await Promise.all([
        tunnelManager.magpieListAgents(device).catch(() => null),
        tunnelManager.magpieListProviders(device).catch(() => null),
        st.installed ? tunnelManager.magpieListModels(device, agentId).catch(() => null) : Promise.resolve(null),
      ])
      setAgentState(agentsRes?.agents.find((a) => a.agent_id === agentId) ?? null)
      setProviders(providersRes?.providers ?? [])
      setModels(modelsRes?.models ?? [])
    } catch (err) {
      if (isMagpieUnsupportedError(err)) {
        onUnsupported()
        return
      }
      setFailure(inspectRpcError(err).message)
    } finally {
      setLoading(false)
    }
  }, [agentId, device, onUnsupported, online, tunnelManager])

  useEffect(() => {
    void load()
  }, [load])

  const providerNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of providers) map.set(p.id, p.name)
    return map
  }, [providers])

  const unsyncedProfiles = useMemo(() => {
    if (!assistant || !status) return []
    return assistant.modelProfiles.filter((profile) => {
      const cmp = compareProfileWithMagpieProviders(profile, providers)
      return !cmp.synced || cmp.needsUpdate
    })
  }, [assistant, providers, status])

  const { nativeModels, otherModels } = useMemo(() => partitionMagpieModels(models), [models])
  const primaryModels = nativeModels.length > 0 ? nativeModels : otherModels
  const foldableModels = nativeModels.length > 0 ? otherModels : []
  const activeInFoldable = Boolean(
    agentState?.active_model && foldableModels.some((m) => m.id === agentState.active_model)
  )

  const officialActive = !agentState?.wired
  const supportsModelSelection = agentState ? agentState.supports_model_selection : agentId !== "workbuddy"

  const handleInstall = async () => {
    if (!tunnelManager || !device || busyKey) return
    setBusyKey("__install__")
    try {
      await tunnelManager.magpieInstall(device)
      toast.success(t("gateway.engineInstalledToast"))
      await load()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const handleStart = async () => {
    if (!tunnelManager || !device || busyKey) return
    setBusyKey("__start__")
    try {
      await tunnelManager.magpieStart(device)
      toast.success(t("gateway.engineStartedToast"))
      await load()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const handleSyncAllSavedProfiles = async () => {
    if (!tunnelManager || !device || busyKey || unsyncedProfiles.length === 0) return
    setBusyKey("__sync__")
    try {
      if (status && !status.installed) {
        await tunnelManager.magpieInstall(device)
      }
      for (const profile of unsyncedProfiles) {
        await tunnelManager.magpieSyncProvider(device, profileToMagpieSyncInput(profile))
      }
      toast.success(t("gateway.syncDone", { count: 1 }))
      await load()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const handleSelectModel = async (modelRef: string | null, label?: string) => {
    if (!tunnelManager || !device || busyKey) return
    const key = modelRef ?? "__official__"
    setBusyKey(key)
    try {
      const res = await tunnelManager.magpieSetAgentModel(device, agentId, modelRef, true)
      await load()
      onSwitched(res.agent.active_provider_id)
      toast.success(
        modelRef === null
          ? t("gateway.agentRevertedOfficial")
          : t("gateway.agentModelSwitched", { model: label || modelRef })
      )
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setBusyKey(null)
    }
  }

  const renderModelRow = (model: MagpieModelEntry) => {
    const isActive = Boolean(agentState?.wired && agentState.active_model === model.id)
    const isBusy = busyKey === model.id
    const provName = providerNameById.get(model.provider_id) ?? model.provider_id
    const ctxK = formatContextK(model.context_length)
    const metaParts = [
      provName,
      ctxK ? t("gateway.agentContextK", { count: ctxK }) : null,
    ].filter(Boolean)

    return (
      <button
        key={model.id}
        type="button"
        role="radio"
        aria-checked={isActive}
        disabled={!online || busyKey !== null}
        onClick={() => !isActive && void handleSelectModel(model.id, model.display_name)}
        className="flex w-full items-center justify-between gap-3 py-3 text-left transition-colors disabled:opacity-60"
      >
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {model.display_name}
            </span>
            {model.reasoning && (
              <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                {t("gateway.agentReasoningTag")}
              </span>
            )}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {metaParts.join(" · ")}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {isBusy ? (
            <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />
          ) : isActive ? (
            <Badge variant="secondary" className="h-5 gap-1.5 px-2 text-[11px] font-normal">
              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
              {t("gateway.agentActiveModel")}
            </Badge>
          ) : (
            <span className="text-xs text-muted-foreground">{t("gateway.agentUseModel")}</span>
          )}
        </span>
      </button>
    )
  }

  const [poweredBefore, poweredAfter = ""] = t("gateway.poweredBy", { name: "__NAME__" }).split("__NAME__")

  return (
    <div className="space-y-4">
      {/* Tier 1: Official Sign-In */}
      <Group title={entry.usage ? t("models.providers") : undefined}>
        <Card>
          {!online && !status ? (
            <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
          ) : failure ? (
            <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <span className="min-w-0 flex-1 break-words text-destructive">{failure}</span>
              <Button variant="outline" size="xs" disabled={!online} onClick={() => void load()}>
                {t("wb.retry")}
              </Button>
            </div>
          ) : loading && !status ? (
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
              disabled={!online || busyKey !== null}
              onClick={() => !officialActive && void handleSelectModel(null)}
              className="flex w-full items-center justify-between gap-3 py-3 text-left disabled:opacity-60"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">
                  {t("providers.agentTierOfficial")}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t("providers.agentTierOfficialHint")}
                </span>
              </span>
              {busyKey === "__official__" ? (
                <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
              ) : officialActive ? (
                <Badge variant="secondary" className="h-5 gap-1.5 px-2 text-[11px] font-normal">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                  {t("gateway.agentActiveModel")}
                </Badge>
              ) : (
                <span className="text-xs text-muted-foreground">{t("providers.agentTierSwitch")}</span>
              )}
            </button>
          )}
        </Card>
      </Group>

      {/* Tier 2: Model Gateway */}
      {status && (
        <Group
          title={t("gateway.agentSectionTitle")}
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
          {status.installed && !status.running && agentState?.wired && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-warning/35 bg-warning/10 px-4 py-2.5 text-xs text-warning"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("gateway.agentStoppedNotice")}</span>
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyKey !== null}
                onClick={() => void handleStart()}
              >
                {busyKey === "__start__" && (
                  <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                )}
                {t("gateway.engineStartAction")}
              </Button>
            </div>
          )}

          {!status.installed ? (
            <Card>
              <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {t("gateway.agentNotInstalledTitle")}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("gateway.agentNotInstalledDesc")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="w-fit shrink-0"
                  disabled={!online || busyKey !== null}
                  onClick={() => void handleInstall()}
                >
                  {busyKey === "__install__" && (
                    <LoaderCircleIcon data-icon="inline-start" className="size-3.5 animate-spin" />
                  )}
                  {t("gateway.agentNotInstalledAction")}
                </Button>
              </div>
            </Card>
          ) : !supportsModelSelection ? (
            /* Catalog-injection agent (WorkBuddy): single toggle between Gateway and Official */
            <Card>
              <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {t("gateway.agentWorkbuddyTitle")}
                    </span>
                    {agentState?.wired && (
                      <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                        <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                        {t("gateway.agentWorkbuddyOn")}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("gateway.agentWorkbuddyHint")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={agentState?.wired ? "outline" : "default"}
                  disabled={!online || busyKey !== null}
                  onClick={() =>
                    void handleSelectModel(
                      agentState?.wired ? null : "magpie",
                      t("gateway.agentSectionTitle")
                    )
                  }
                >
                  {(busyKey === "magpie" || busyKey === "__official__") && (
                    <LoaderCircleIcon data-icon="inline-start" className="size-3.5 animate-spin" />
                  )}
                  {agentState?.wired
                    ? t("gateway.agentWorkbuddyDisable")
                    : t("gateway.agentWorkbuddyEnable")}
                </Button>
              </div>
            </Card>
          ) : models.length === 0 ? (
            <Card>
              <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {t("gateway.agentNoProvidersTitle")}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("gateway.agentNoProvidersDesc")}
                  </p>
                </div>
                {unsyncedProfiles.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    className="w-fit shrink-0"
                    disabled={!online || busyKey !== null}
                    onClick={() => void handleSyncAllSavedProfiles()}
                  >
                    {busyKey === "__sync__" && (
                      <LoaderCircleIcon data-icon="inline-start" className="size-3.5 animate-spin" />
                    )}
                    {unsyncedProfiles.length === 1
                      ? t("gateway.agentSyncNowAction", { name: unsyncedProfiles[0].name })
                      : t("gateway.agentSyncAllAction", { count: unsyncedProfiles.length })}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-fit shrink-0"
                    onClick={() => openSettings("providers")}
                  >
                    {t("providers.agentTierManage")}
                  </Button>
                )}
              </div>
            </Card>
          ) : (
            <div className="space-y-2.5">
              <Card>
                {primaryModels.map(renderModelRow)}
              </Card>

              {foldableModels.length > 0 && (
                <details
                  data-slot="gateway-all-models-disclosure"
                  open={activeInFoldable || undefined}
                  className="group rounded-2xl border border-border/70 bg-card/70"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <span className="flex items-center gap-1.5">
                      <ChevronRightIcon
                        className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90"
                        aria-hidden="true"
                      />
                      <span>
                        {t("gateway.agentShowAllModels", { count: foldableModels.length })}
                      </span>
                    </span>
                  </summary>
                  <div className="border-t border-border/60 px-4 pt-2 pb-1">
                    <p className="pb-1 text-[11px] leading-relaxed text-muted-foreground">
                      {t("gateway.agentAllModelsHint")}
                    </p>
                    <div className="divide-y divide-border/60">
                      {foldableModels.map(renderModelRow)}
                    </div>
                  </div>
                </details>
              )}

              {unsyncedProfiles.length > 0 && (
                <div className="flex items-center justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground hover:text-foreground"
                    disabled={!online || busyKey !== null}
                    onClick={() => void handleSyncAllSavedProfiles()}
                  >
                    {busyKey === "__sync__" && (
                      <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                    )}
                    {unsyncedProfiles.length === 1
                      ? t("gateway.agentSyncNowAction", { name: unsyncedProfiles[0].name })
                      : t("gateway.agentSyncAllAction", { count: unsyncedProfiles.length })}
                  </Button>
                </div>
              )}
            </div>
          )}

          <p className={cn("px-1 text-xs text-muted-foreground")}>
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
        </Group>
      )}
    </div>
  )
}
