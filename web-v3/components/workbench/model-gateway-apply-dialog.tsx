"use client"

// Unified "Apply to Devices" matrix dialog:
//   Merges first-time distribution and drift-tracked updates across all online devices,
//   shows non-secret change summary when outdated bindings exist, auto-preselects affected
//   agents, grays out offline devices, and respects CC Switch local proxy takeover locks.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  LaptopIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { DropdownSelect } from "@/components/dropdown-select"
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
import { Skeleton } from "@/components/ui/skeleton"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  applyProfileToDeviceAgent,
  compatibleFormatsForAgent,
  enabledModelsForFormat,
  evaluateBindingDrift,
  formatShortLabel,
  type BindingDriftResult,
  type DriftChangeKind,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  isSharedDevice,
  type DeviceProviderBindings,
  type DeviceRecord,
  type ProviderApiFormat,
  type ProviderBindingAgentState,
  type ProviderBindingInfo,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  pi: "Pi",
  opencode: "OpenCode",
  minimax: "MiniMax Code",
  kilo: "Kilo Code",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  copilot: "GitHub Copilot",
}

function agentDisplayName(agentId: string): string {
  return AGENT_DISPLAY_NAMES[agentId] ?? agentId
}

interface MatrixAgentRow {
  rowKey: string
  device: DeviceRecord
  agent: ProviderBindingAgentState
  compatibleFormats: ProviderApiFormat[]
  binding: ProviderBindingInfo | null
  drift: BindingDriftResult | null
}

type RowRunState = "idle" | "running" | "ok" | { error: string }

function driftKindLabelKey(kind: DriftChangeKind) {
  switch (kind) {
    case "name":
      return "providers.matrixDriftName" as const
    case "url":
      return "providers.matrixDriftUrl" as const
    case "key":
      return "providers.matrixDriftKey" as const
    case "models":
      return "providers.matrixDriftModels" as const
    case "model_names":
      return "providers.matrixDriftModelNames" as const
    case "reasoning":
      return "providers.matrixDriftReasoning" as const
  }
}

export function ModelGatewayApplyDialog({
  profile,
  devices,
  preferredDeviceId,
  tunnelManager,
  onClose,
  onApplied,
}: {
  profile: ModelProviderProfile | null
  devices: readonly DeviceRecord[]
  preferredDeviceId: string | null
  tunnelManager: DeviceTunnelManager | null
  onClose: () => void
  onApplied?: () => void
}) {
  const { t } = useI18n()
  const [loading, setLoading] = useState(false)
  const [deviceSnapshots, setDeviceSnapshots] = useState<
    Record<string, { data?: DeviceProviderBindings; error?: string }>
  >({})
  const [driftByRowKey, setDriftByRowKey] = useState<Record<string, BindingDriftResult | null>>({})
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())
  const [formatByRowKey, setFormatByRowKey] = useState<Record<string, ProviderApiFormat>>({})
  const [modelByRowKey, setModelByRowKey] = useState<Record<string, string>>({})
  const [switchNow, setSwitchNow] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [rowStatus, setRowStatus] = useState<Record<string, RowRunState>>({})
  const [expandedIncompat, setExpandedIncompat] = useState<Record<string, boolean>>({})

  const sortedOnlineDevices = useMemo(() => {
    return devices
      .filter((d) => !isSharedDevice(d) && d.presence === "online")
      .sort((a, b) => {
        if (a.id === preferredDeviceId) return -1
        if (b.id === preferredDeviceId) return 1
        return a.name.localeCompare(b.name)
      })
  }, [devices, preferredDeviceId])

  const offlineDevices = useMemo(
    () =>
      devices
        .filter((d) => !isSharedDevice(d) && d.presence !== "online")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [devices]
  )

  const loadAllDevices = useCallback(async () => {
    if (!profile || !tunnelManager) return
    setLoading(true)
    setRowStatus({})
    try {
      const results = await Promise.all(
        sortedOnlineDevices.map(async (device) => {
          try {
            const data = await tunnelManager.listProviderBindings(device)
            return [device.id, { data }] as const
          } catch (err) {
            return [
              device.id,
              { error: err instanceof Error ? err.message : String(err) },
            ] as const
          }
        })
      )
      const nextSnaps = Object.fromEntries(results)
      setDeviceSnapshots(nextSnaps)

      // Compute drift and initial format/model selections across all online devices
      const nextDrift: Record<string, BindingDriftResult | null> = {}
      const nextFormat: Record<string, ProviderApiFormat> = {}
      const nextModel: Record<string, string> = {}
      const outdatedSelectable: string[] = []
      const freshSelectable: string[] = []

      for (const device of sortedOnlineDevices) {
        const snap = nextSnaps[device.id]
        if (!snap?.data) continue
        const bindingByAgent = new Map<string, ProviderBindingInfo>()
        for (const b of snap.data.bindings) {
          if (b.source_provider_id !== profile.id) continue
          const prev = bindingByAgent.get(b.agent_id)
          if (!prev || b.is_current) bindingByAgent.set(b.agent_id, b)
        }

        for (const agent of snap.data.agents) {
          const compat = compatibleFormatsForAgent(profile, agent.capabilities)
          if (!agent.installed || compat.length === 0) continue
          const rowKey = `${device.id}::${agent.agent_id}`
          const binding = bindingByAgent.get(agent.agent_id) ?? null
          const chosenFmt =
            binding && compat.includes(binding.source_format) ? binding.source_format : compat[0]!
          nextFormat[rowKey] = chosenFmt

          const formatModels = enabledModelsForFormat(profile, chosenFmt)
          if (!agent.capabilities.supports_multi_model) {
            const prevModel = binding?.applied_summary.models[0] ?? ""
            if (prevModel && formatModels.some((m) => m.id === prevModel)) {
              nextModel[rowKey] = prevModel
            } else {
              nextModel[rowKey] = agent.capabilities.requires_model ? (formatModels[0]?.id ?? "") : ""
            }
          }

          const drift = binding
            ? await evaluateBindingDrift(profile, binding, agent.capabilities)
            : null
          nextDrift[rowKey] = drift

          const blocked =
            agent.proxy_active || (agent.capabilities.requires_model && formatModels.length === 0)
          if (!blocked) {
            if (drift?.outdated) outdatedSelectable.push(rowKey)
            else if (!binding) freshSelectable.push(rowKey)
          }
        }
      }

      setDriftByRowKey(nextDrift)
      setFormatByRowKey(nextFormat)
      setModelByRowKey(nextModel)
      setSelectedKeys(
        new Set(outdatedSelectable.length > 0 ? outdatedSelectable : freshSelectable)
      )
    } finally {
      setLoading(false)
    }
  }, [profile, sortedOnlineDevices, tunnelManager])

  useEffect(() => {
    if (!profile) return
    queueMicrotask(() => {
      void loadAllDevices()
    })
  }, [loadAllDevices, profile])

  // Build structured rows per online device
  const deviceGroups = useMemo(() => {
    if (!profile) return []
    return sortedOnlineDevices.map((device) => {
      const snap = deviceSnapshots[device.id]
      if (!snap?.data) {
        return {
          device,
          error: snap?.error,
          compatibleRows: [] as MatrixAgentRow[],
          incompatibleAgents: [] as { agent: ProviderBindingAgentState; reason: "not_installed" | "incompatible" }[],
        }
      }
      const bindingByAgent = new Map<string, ProviderBindingInfo>()
      for (const b of snap.data.bindings) {
        if (b.source_provider_id !== profile.id) continue
        const prev = bindingByAgent.get(b.agent_id)
        if (!prev || b.is_current) bindingByAgent.set(b.agent_id, b)
      }

      const compatibleRows: MatrixAgentRow[] = []
      const incompatibleAgents: {
        agent: ProviderBindingAgentState
        reason: "not_installed" | "incompatible"
      }[] = []

      for (const agent of snap.data.agents) {
        const compat = compatibleFormatsForAgent(profile, agent.capabilities)
        if (!agent.installed) {
          incompatibleAgents.push({ agent, reason: "not_installed" })
          continue
        }
        if (compat.length === 0) {
          incompatibleAgents.push({ agent, reason: "incompatible" })
          continue
        }
        const rowKey = `${device.id}::${agent.agent_id}`
        compatibleRows.push({
          rowKey,
          device,
          agent,
          compatibleFormats: compat,
          binding: bindingByAgent.get(agent.agent_id) ?? null,
          drift: driftByRowKey[rowKey] ?? null,
        })
      }

      // Sort outdated first, then active, then unbound
      compatibleRows.sort((a, b) => {
        const score = (r: MatrixAgentRow) =>
          r.drift?.outdated ? 0 : r.binding?.is_current ? 1 : r.binding ? 2 : 3
        return score(a) - score(b) || agentDisplayName(a.agent.agent_id).localeCompare(agentDisplayName(b.agent.agent_id))
      })

      return { device, error: undefined, compatibleRows, incompatibleAgents }
    })
  }, [deviceSnapshots, driftByRowKey, profile, sortedOnlineDevices])

  const allCompatibleRows = useMemo(
    () => deviceGroups.flatMap((g) => g.compatibleRows),
    [deviceGroups]
  )

  const driftKindsSummary = useMemo(() => {
    const set = new Set<DriftChangeKind>()
    for (const row of allCompatibleRows) {
      if (row.drift?.outdated) {
        for (const k of row.drift.kinds) set.add(k)
      }
    }
    return Array.from(set)
  }, [allCompatibleRows])

  const hasOutdated = driftKindsSummary.length > 0

  const isRowDisabled = useCallback(
    (row: MatrixAgentRow): { disabled: boolean; reason?: "proxy" | "needs_model" } => {
      if (!profile) return { disabled: true }
      if (row.agent.proxy_active) return { disabled: true, reason: "proxy" }
      const fmt = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
      const models = enabledModelsForFormat(profile, fmt)
      if (row.agent.capabilities.requires_model && models.length === 0) {
        return { disabled: true, reason: "needs_model" }
      }
      return { disabled: false }
    },
    [formatByRowKey, profile]
  )

  const toggleRow = (rowKey: string, checked: boolean) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (checked) next.add(rowKey)
      else next.delete(rowKey)
      return next
    })
  }

  const handleFormatChange = (row: MatrixAgentRow, nextFormat: ProviderApiFormat) => {
    if (!profile) return
    setFormatByRowKey((prev) => ({ ...prev, [row.rowKey]: nextFormat }))
    if (!row.agent.capabilities.supports_multi_model) {
      const models = enabledModelsForFormat(profile, nextFormat)
      const curModel = modelByRowKey[row.rowKey] ?? ""
      if (curModel && !models.some((m) => m.id === curModel)) {
        setModelByRowKey((prev) => ({
          ...prev,
          [row.rowKey]: row.agent.capabilities.requires_model ? (models[0]?.id ?? "") : "",
        }))
      }
    }
  }

  const selectableCount = useMemo(
    () => allCompatibleRows.filter((r) => selectedKeys.has(r.rowKey) && !isRowDisabled(r).disabled).length,
    [allCompatibleRows, isRowDisabled, selectedKeys]
  )

  const handleApply = async () => {
    if (!profile || !tunnelManager || selectableCount === 0) return
    const targets = allCompatibleRows.filter(
      (r) => selectedKeys.has(r.rowKey) && !isRowDisabled(r).disabled
    )
    setSubmitting(true)
    setRowStatus(Object.fromEntries(targets.map((r) => [r.rowKey, "running" as const])))

    let okCount = 0
    let failCount = 0

    await Promise.allSettled(
      targets.map(async (row) => {
        const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
        const chosenModel = row.agent.capabilities.supports_multi_model
          ? undefined
          : (modelByRowKey[row.rowKey] ?? "")
        try {
          await applyProfileToDeviceAgent(tunnelManager, row.device, row.agent.agent_id, profile, {
            format: chosenFormat,
            selectedModelId: chosenModel,
            switchAfter: switchNow,
            existingLocalProviderId: row.binding?.local_provider_id,
            existingBinding: row.binding,
            fallbackCapabilities: row.agent.capabilities,
          })
          okCount += 1
          setRowStatus((prev) => ({ ...prev, [row.rowKey]: "ok" }))
        } catch (err) {
          failCount += 1
          const info = inspectRpcError(err)
          const msg =
            info.reason === "cc_switch_proxy_active"
              ? t("providers.matrixStatusProxyHint")
              : info.message
          setRowStatus((prev) => ({ ...prev, [row.rowKey]: { error: msg } }))
        }
      })
    )

    setSubmitting(false)
    onApplied?.()

    if (failCount === 0 && okCount > 0) {
      toast.success(t("providers.applyDone", { count: okCount }))
      onClose()
    } else if (okCount > 0 || failCount > 0) {
      toast.error(t("providers.applyPartial", { ok: okCount, fail: failCount }))
      void loadAllDevices()
    }
  }

  return (
    <Dialog open={profile !== null} onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {t("providers.matrixTitle", { name: profile?.name ?? "" })}
          </DialogTitle>
          <DialogDescription>{t("providers.matrixDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {hasOutdated && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-xs text-warning"
            >
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span className="leading-relaxed">
                {t("providers.matrixDriftBanner", {
                  changes: driftKindsSummary.map((k) => t(driftKindLabelKey(k))).join("、"),
                })}
              </span>
            </div>
          )}

          {loading ? (
            <div role="status" aria-busy="true" className="space-y-3">
              <p className="text-xs text-muted-foreground">{t("providers.matrixLoading")}</p>
              <div aria-hidden="true" className="space-y-2.5 rounded-2xl border border-border bg-card p-4">
                <Skeleton className="h-4 w-40 rounded-full bg-foreground/10" />
                <Skeleton className="h-9 w-full rounded-xl bg-foreground/10" />
                <Skeleton className="h-9 w-full rounded-xl bg-foreground/10" />
              </div>
            </div>
          ) : sortedOnlineDevices.length === 0 && offlineDevices.length === 0 ? (
            <div className="rounded-2xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
              {t("providers.matrixNoDevices")}
            </div>
          ) : (
            <div className="space-y-3">
              {deviceGroups.map(({ device, error, compatibleRows, incompatibleAgents }) => {
                const isLocal = device.id === preferredDeviceId
                const showIncompat = Boolean(expandedIncompat[device.id])
                return (
                  <section
                    key={device.id}
                    className="overflow-hidden rounded-2xl border border-border bg-card"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate text-sm font-medium text-foreground">{device.name}</span>
                        {isLocal && (
                          <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                            {t("providers.matrixThisComputer")}
                          </Badge>
                        )}
                      </div>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                        {t("devices.online")}
                      </span>
                    </div>

                    {error ? (
                      <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs text-destructive">
                        <span className="min-w-0 flex-1 break-words">{error}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => void loadAllDevices()}
                        >
                          <RefreshCwIcon className="size-3" />
                          {t("wb.retry")}
                        </Button>
                      </div>
                    ) : compatibleRows.length === 0 ? (
                      <p className="px-4 py-3 text-xs text-muted-foreground">
                        {t("providers.matrixOnlineNoAgents")}
                      </p>
                    ) : (
                      <div className="divide-y divide-border/70 px-4">
                        {compatibleRows.map((row) => {
                          const { disabled, reason } = isRowDisabled(row)
                          const checked = !disabled && selectedKeys.has(row.rowKey)
                          const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
                          const formatModels = profile ? enabledModelsForFormat(profile, chosenFormat) : []
                          const status = rowStatus[row.rowKey] ?? "idle"

                          return (
                            <div
                              key={row.rowKey}
                              className={cn(
                                "flex flex-wrap items-center justify-between gap-3 py-3",
                                disabled && "opacity-60"
                              )}
                            >
                              <div className="flex min-w-[12rem] flex-1 items-start gap-2.5">
                                <Checkbox
                                  checked={checked}
                                  disabled={disabled || submitting}
                                  aria-label={`${device.name} ${agentDisplayName(row.agent.agent_id)}`}
                                  className="mt-0.5"
                                  onCheckedChange={(v) => toggleRow(row.rowKey, Boolean(v))}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <AgentIcon agent={row.agent.agent_id} className="size-3.5 shrink-0" />
                                    <span className="text-sm font-medium text-foreground">
                                      {agentDisplayName(row.agent.agent_id)}
                                    </span>
                                    {reason === "proxy" ? (
                                      <Badge variant="warning" className="h-4.5 px-1.5 text-[10px] font-normal">
                                        {t("providers.matrixStatusProxyLocked")}
                                      </Badge>
                                    ) : row.drift?.outdated ? (
                                      <Badge variant="warning" className="h-4.5 px-1.5 text-[10px] font-normal">
                                        {t("providers.matrixStatusOutdated")}
                                      </Badge>
                                    ) : row.binding?.is_current ? (
                                      <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                                        <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                                        {t("providers.matrixStatusActive")}
                                      </Badge>
                                    ) : row.binding ? (
                                      <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                                        {t("providers.matrixStatusUpToDate")}
                                      </Badge>
                                    ) : (
                                      <span className="text-[11px] text-muted-foreground">
                                        {t("providers.matrixStatusNotApplied")}
                                      </span>
                                    )}
                                  </div>
                                  {reason === "proxy" && (
                                    <p className="mt-0.5 text-xs text-muted-foreground">
                                      {t("providers.matrixStatusProxyHint")}
                                    </p>
                                  )}
                                  {reason === "needs_model" && (
                                    <p className="mt-0.5 text-xs text-warning">
                                      {t("providers.matrixStatusNeedsModel")}
                                    </p>
                                  )}
                                  {typeof status === "object" && status.error && (
                                    <p className="mt-0.5 text-xs text-destructive">{status.error}</p>
                                  )}
                                </div>
                              </div>

                              {/* Adaptive inline format & model controls */}
                              <div className="flex shrink-0 flex-wrap items-center gap-2">
                                {status === "running" ? (
                                  <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />
                                ) : status === "ok" ? (
                                  <span className="inline-flex items-center gap-1 text-xs text-success">
                                    <CheckCircle2Icon className="size-3.5" />
                                    {t("providers.matrixAppliedSuccess")}
                                  </span>
                                ) : (
                                  <>
                                    {row.compatibleFormats.length === 1 ? (
                                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                                        {formatShortLabel(chosenFormat)}
                                      </span>
                                    ) : (
                                      <DropdownSelect
                                        value={chosenFormat}
                                        disabled={disabled || submitting}
                                        size="xs"
                                        variant="outline"
                                        label={`${agentDisplayName(row.agent.agent_id)} protocol`}
                                        options={row.compatibleFormats.map((fmt) => ({
                                          value: fmt,
                                          label: formatShortLabel(fmt),
                                        }))}
                                        onChange={(next) => handleFormatChange(row, next)}
                                      />
                                    )}

                                    {!row.agent.capabilities.supports_multi_model ? (
                                      <DropdownSelect
                                        value={modelByRowKey[row.rowKey] ?? ""}
                                        disabled={disabled || submitting}
                                        size="xs"
                                        variant="outline"
                                        className="max-w-[11rem]"
                                        label={`${agentDisplayName(row.agent.agent_id)} model`}
                                        options={[
                                          ...(!row.agent.capabilities.requires_model
                                            ? [{ value: "", label: t("providers.matrixFollowDefault") }]
                                            : []),
                                          ...formatModels.map((m) => ({
                                            value: m.id,
                                            label: m.name?.trim() || m.id,
                                          })),
                                        ]}
                                        onChange={(next) =>
                                          setModelByRowKey((prev) => ({ ...prev, [row.rowKey]: next }))
                                        }
                                      />
                                    ) : (
                                      <span className="text-xs text-muted-foreground tabular-nums">
                                        {t("providers.matrixMultiModelsSummary", {
                                          count: formatModels.length,
                                        })}
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {incompatibleAgents.length > 0 && (
                      <div className="border-t border-border/60 px-4 py-2">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedIncompat((prev) => ({
                              ...prev,
                              [device.id]: !prev[device.id],
                            }))
                          }
                          className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                        >
                          <ChevronDownIcon
                            className={cn(
                              "size-3.5 transition-transform duration-150",
                              showIncompat && "rotate-180"
                            )}
                          />
                          {showIncompat
                            ? t("providers.matrixIncompatibleHide")
                            : t("providers.matrixIncompatibleToggle", {
                                count: incompatibleAgents.length,
                              })}
                        </button>
                        {showIncompat && (
                          <div className="mt-2 flex flex-wrap gap-1.5 pb-1">
                            {incompatibleAgents.map(({ agent, reason }) => (
                              <span
                                key={agent.agent_id}
                                className="inline-flex items-center gap-1.5 rounded-full border border-border/70 px-2.5 py-0.5 text-[11px] text-muted-foreground"
                              >
                                <AgentIcon agent={agent.agent_id} className="size-3 shrink-0" />
                                <span>{agentDisplayName(agent.agent_id)}</span>
                                <span className="opacity-70">
                                  ·{" "}
                                  {reason === "not_installed"
                                    ? t("providers.notInstalledTag")
                                    : t("providers.matrixIncompatibleReason")}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                )
              })}

              {offlineDevices.length > 0 && (
                <div className="space-y-2">
                  {offlineDevices.map((device) => (
                    <div
                      key={device.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/60 bg-card/50 px-4 py-3 opacity-65"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate text-sm text-foreground">{device.name}</span>
                        <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {t("providers.matrixOfflineTag")}
                        </Badge>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {t("providers.matrixOfflineHint")}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={switchNow}
              disabled={submitting}
              onCheckedChange={(v) => setSwitchNow(Boolean(v))}
            />
            <span>{t("providers.matrixSwitchNow")}</span>
          </label>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" disabled={submitting} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              disabled={loading || submitting || selectableCount === 0}
              onClick={() => void handleApply()}
            >
              {submitting && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
              {hasOutdated
                ? t("providers.matrixSubmitUpdate", { count: selectableCount })
                : t("providers.matrixSubmit", { count: selectableCount })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
