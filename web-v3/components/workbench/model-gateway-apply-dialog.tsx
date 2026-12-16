"use client"

// Unified "Apply to Devices & Agents" matrix dialog:
//   - Primary path: first-party native `list_agent_configs` + `apply_agent_config`
//     (direct native file writes, zero local proxy daemon, official-auth unchecked by default,
//     dead localhost proxy warning badges, numeric flagship recommendations, and per-agent
//     Vendor & Model filtering via `VendorModelFilterPanel`).
//   - Automatic `beta.7` fallback: for older Connectors that predate `list_agent_configs`,
//     seamlessly falls back to `list_provider_bindings` + `applyProfileToDeviceAgent`.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  LaptopIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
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
import {
  summarizeVisibleVendors,
  VendorModelFilterPanel,
  type VendorFilterModelItem,
} from "@/components/workbench/vendor-model-filter"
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
  type BindingDriftResult,
  type DriftChangeKind,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  cleanModelDisplayName,
  defaultVisibleBareModelIdsForAgent,
  isAgentConfigUnsupportedError,
  profileToApplyConfigInput,
  recommendModelFromProfileForAgent,
} from "@/lib/providers/vendor-models"
import {
  isSharedDevice,
  type AgentEntry,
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
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
  pi: "Pi",
  omp: "Oh My Pi",
  opencode: "OpenCode",
  minimax: "MiniMax Code",
  kilo: "Kilo Code",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  copilot: "GitHub Copilot",
  dsh: "DeepSeek Harness",
  cursor: "Cursor",
  workbuddy: "WorkBuddy",
  codebuddy: "CodeBuddy",
  qoder: "Qoder",
  amp: "Amp",
  auggie: "Auggie",
}

function agentDisplayName(agentId: string): string {
  return AGENT_DISPLAY_NAMES[agentId] ?? agentId
}

interface NativeMatrixRow {
  kind: "native"
  rowKey: string
  device: DeviceRecord
  config: AgentConfigInspection
  compatibleFormats: ProviderApiFormat[]
  compatibleModels: VendorFilterModelItem[]
  recommendedModelId: string | null
}

interface LegacyMatrixRow {
  kind: "legacy"
  rowKey: string
  device: DeviceRecord
  agent: ProviderBindingAgentState
  compatibleFormats: ProviderApiFormat[]
  binding: ProviderBindingInfo | null
  drift: BindingDriftResult | null
}

type MatrixRow = NativeMatrixRow | LegacyMatrixRow

type DeviceLoadSnapshot =
  | { kind: "native"; configs: AgentConfigInspection[]; disabledAgentIds: Set<string> }
  | { kind: "legacy"; data: DeviceProviderBindings; disabledAgentIds: Set<string> }
  | { kind: "error"; error: string }

export type SecondaryAgentReason = "not_installed" | "disabled" | "read_only" | "incompatible"

interface SecondaryAgentItem {
  agentId: string
  reason: SecondaryAgentReason
  mode?: AgentConfigInspection["mode"]
}

export function buildDisabledAgentIdSet(
  agents: readonly Pick<AgentEntry, "id" | "enabled">[] | null | undefined
): Set<string> {
  const out = new Set<string>()
  if (!agents) return out
  for (const agent of agents) {
    if (agent.enabled === false) {
      out.add(agent.id)
    }
  }
  return out
}

export function classifyNativeAgentForMatrix(
  cfg: Pick<AgentConfigInspection, "agent_id" | "installed" | "supports_model_config" | "supported_formats">,
  activeFormats: ReadonlySet<ProviderApiFormat>,
  disabledAgentIds: ReadonlySet<string>
): { kind: "compatible"; compatFormats: ProviderApiFormat[] } | { kind: "secondary"; reason: SecondaryAgentReason } {
  if (cfg.installed === false) {
    return { kind: "secondary", reason: "not_installed" }
  }
  if (disabledAgentIds.has(cfg.agent_id)) {
    return { kind: "secondary", reason: "disabled" }
  }
  if (!cfg.supports_model_config) {
    return { kind: "secondary", reason: "read_only" }
  }
  const compatFormats = cfg.supported_formats.filter((f) => activeFormats.has(f))
  if (compatFormats.length === 0) {
    return { kind: "secondary", reason: "incompatible" }
  }
  return { kind: "compatible", compatFormats }
}

export function classifyLegacyAgentForMatrix(
  agent: Pick<ProviderBindingAgentState, "agent_id" | "installed" | "capabilities">,
  profile: ModelProviderProfile,
  disabledAgentIds: ReadonlySet<string>
): { kind: "compatible"; compatFormats: ProviderApiFormat[] } | { kind: "secondary"; reason: SecondaryAgentReason } {
  if (!agent.installed) {
    return { kind: "secondary", reason: "not_installed" }
  }
  if (disabledAgentIds.has(agent.agent_id)) {
    return { kind: "secondary", reason: "disabled" }
  }
  const compatFormats = compatibleFormatsForAgent(profile, agent.capabilities)
  if (compatFormats.length === 0) {
    return { kind: "secondary", reason: "incompatible" }
  }
  return { kind: "compatible", compatFormats }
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

function compatibleModelsForFormats(
  profile: ModelProviderProfile,
  formats: readonly ProviderApiFormat[]
): VendorFilterModelItem[] {
  const fmtSet = new Set<ProviderApiFormat>(formats)
  const seen = new Set<string>()
  const out: VendorFilterModelItem[] = []
  for (const m of profile.models) {
    if (m.enabled === false) continue
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    if (m.formats && m.formats.length > 0 && !m.formats.some((f) => fmtSet.has(f))) {
      continue
    }
    seen.add(id)
    out.push({
      id,
      displayName: cleanModelDisplayName(m.name?.trim() || id),
    })
  }
  return out
}

function isRecommendedAutoCheck(cfg: AgentConfigInspection): boolean {
  // Never overwrite official sign-in or custom user configs unless explicitly checked.
  return cfg.mode === "unconfigured" || cfg.mode === "aa_profile" || cfg.mode === "external_proxy"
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
  const { t, locale } = useI18n()
  const isZh = locale.toLowerCase().startsWith("zh")

  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [snapshotDevices, setSnapshotDevices] = useState<readonly DeviceRecord[]>(() =>
    profile ? devices : []
  )
  const [deviceSnapshots, setDeviceSnapshots] = useState<Record<string, DeviceLoadSnapshot>>({})
  const [driftByRowKey, setDriftByRowKey] = useState<Record<string, BindingDriftResult | null>>({})
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())
  const [formatByRowKey, setFormatByRowKey] = useState<Record<string, ProviderApiFormat>>({})
  const [modelByRowKey, setModelByRowKey] = useState<Record<string, string>>({})
  const [visibleModelsByRowKey, setVisibleModelsByRowKey] = useState<Record<string, Set<string>>>({})
  const [expandedFilterRows, setExpandedFilterRows] = useState<Record<string, boolean>>({})
  const [switchNow, setSwitchNow] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [rowStatus, setRowStatus] = useState<Record<string, RowRunState>>({})
  const [expandedIncompat, setExpandedIncompat] = useState<Record<string, boolean>>({})

  // Keep latest props in refs so presence heartbeats (`last_seen_at` ticks) never trigger re-fetches or page jumps.
  const devicesRef = useRef(devices)
  devicesRef.current = devices
  const profileRef = useRef(profile)
  profileRef.current = profile
  const preferredDeviceIdRef = useRef(preferredDeviceId)
  preferredDeviceIdRef.current = preferredDeviceId
  const tunnelManagerRef = useRef(tunnelManager)
  tunnelManagerRef.current = tunnelManager
  const hasLoadedOnceRef = useRef(false)
  const loadSeqRef = useRef(0)

  const sortedOnlineDevices = useMemo(() => {
    return snapshotDevices
      .filter((d) => !isSharedDevice(d) && d.presence === "online")
      .sort((a, b) => {
        if (a.id === preferredDeviceId) return -1
        if (b.id === preferredDeviceId) return 1
        return a.name.localeCompare(b.name)
      })
  }, [snapshotDevices, preferredDeviceId])

  const offlineDevices = useMemo(
    () =>
      snapshotDevices
        .filter((d) => !isSharedDevice(d) && d.presence !== "online")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [snapshotDevices]
  )

  const profileActiveEndpoints = useMemo(
    () => (profile ? activeEndpoints(profile) : []),
    [profile]
  )
  const profileActiveFormatSet = useMemo(
    () => new Set<ProviderApiFormat>(profileActiveEndpoints.map((ep) => ep.format)),
    [profileActiveEndpoints]
  )
  const enabledModelsTotal = useMemo(
    () => (profile ? profile.models.filter((m) => m.enabled !== false && m.id.trim()).length : 0),
    [profile]
  )

  // Snapshot current `devices` and inspect each online device once.
  // Never invoked automatically on background `devices` heartbeat updates.
  const loadAllDevices = useCallback(async (opts?: { manual?: boolean }) => {
    const activeProfile = profileRef.current
    const activeTunnel = tunnelManagerRef.current
    if (!activeProfile || !activeTunnel) return

    const seq = ++loadSeqRef.current
    const freshDevices = [...devicesRef.current]
    const prefId = preferredDeviceIdRef.current
    const onlineSnapshot = freshDevices
      .filter((d) => !isSharedDevice(d) && d.presence === "online")
      .sort((a, b) => {
        if (a.id === prefId) return -1
        if (b.id === prefId) return 1
        return a.name.localeCompare(b.name)
      })
    const activeFmtSet = new Set<ProviderApiFormat>(
      activeEndpoints(activeProfile).map((ep) => ep.format)
    )

    setSnapshotDevices(freshDevices)
    const showSkeleton = !opts?.manual || !hasLoadedOnceRef.current
    if (showSkeleton) {
      setLoading(true)
    } else {
      setRefreshing(true)
    }
    setRowStatus({})
    try {
      const results = await Promise.all(
        onlineSnapshot.map(async (device): Promise<[string, DeviceLoadSnapshot]> => {
          const agentsPromise =
            typeof activeTunnel.listAgents === "function"
              ? activeTunnel.listAgents(device).catch(() => null)
              : Promise.resolve(null)
          try {
            const [res, agentsRes] = await Promise.all([
              activeTunnel.listAgentConfigs(device),
              agentsPromise,
            ])
            const disabledAgentIds = buildDisabledAgentIdSet(agentsRes?.agents)
            return [device.id, { kind: "native", configs: res.configs, disabledAgentIds }]
          } catch (err) {
            if (isAgentConfigUnsupportedError(err)) {
              try {
                const [legacy, agentsRes] = await Promise.all([
                  activeTunnel.listProviderBindings(device),
                  agentsPromise,
                ])
                const disabledAgentIds = buildDisabledAgentIdSet(agentsRes?.agents)
                return [device.id, { kind: "legacy", data: legacy, disabledAgentIds }]
              } catch (legacyErr) {
                return [
                  device.id,
                  {
                    kind: "error",
                    error: legacyErr instanceof Error ? legacyErr.message : String(legacyErr),
                  },
                ]
              }
            }
            return [
              device.id,
              { kind: "error", error: err instanceof Error ? err.message : String(err) },
            ]
          }
        })
      )
      if (seq !== loadSeqRef.current) return
      const nextSnaps = Object.fromEntries(results)
      setDeviceSnapshots(nextSnaps)

      const nextDrift: Record<string, BindingDriftResult | null> = {}
      const nextFormat: Record<string, ProviderApiFormat> = {}
      const nextModel: Record<string, string> = {}
      const nextVisible: Record<string, Set<string>> = {}
      const initialSelected = new Set<string>()
      const legacyOutdated: string[] = []
      const legacyFresh: string[] = []

      for (const device of onlineSnapshot) {
        const snap = nextSnaps[device.id]
        if (!snap) continue
        if (snap.kind === "native") {
          for (const cfg of snap.configs) {
            const verdict = classifyNativeAgentForMatrix(cfg, activeFmtSet, snap.disabledAgentIds)
            if (verdict.kind !== "compatible") continue
            const compatFormats = verdict.compatFormats

            const rowKey = `${device.id}::${cfg.agent_id}`
            const chosenFmt =
              cfg.active_format && compatFormats.includes(cfg.active_format)
                ? cfg.active_format
                : compatFormats[0]!
            nextFormat[rowKey] = chosenFmt

            const formatScope = cfg.supports_multi_model ? compatFormats : [chosenFmt]
            const compatModels = compatibleModelsForFormats(activeProfile, formatScope)
            const scopedProfile: ModelProviderProfile = {
              ...activeProfile,
              models: activeProfile.models.filter((m) => compatModels.some((cm) => cm.id === m.id.trim())),
            }
            const rec = recommendModelFromProfileForAgent(scopedProfile, cfg.agent_id)

            // Default model: keep current model if already on this profile and still present; else pick flagship.
            const prevDefault =
              cfg.mode === "aa_profile" && cfg.active_profile_id === activeProfile.id
                ? (cfg.default_model ?? "")
                : ""
            const chosenDefault =
              prevDefault && compatModels.some((m) => m.id === prevDefault)
                ? prevDefault
                : (rec.modelId ?? (cfg.requires_model ? (compatModels[0]?.id ?? "") : ""))
            nextModel[rowKey] = chosenDefault

            // Visible model set for multi-model agents: native vendor only by default for family agents.
            if (cfg.supports_multi_model && compatModels.length > 0) {
              const existingIds =
                cfg.mode === "aa_profile" && cfg.active_profile_id === activeProfile.id && cfg.models.length > 0
                  ? cfg.models.map((m) => m.id).filter((id) => compatModels.some((cm) => cm.id === id))
                  : []
              const initialIds =
                existingIds.length > 0
                  ? existingIds
                  : defaultVisibleBareModelIdsForAgent(cfg.agent_id, compatModels, true)
              const set = new Set(initialIds)
              if (chosenDefault && compatModels.some((m) => m.id === chosenDefault)) {
                set.add(chosenDefault)
              }
              nextVisible[rowKey] = set
            }

            const blocked = cfg.requires_model && compatModels.length === 0
            if (!blocked && isRecommendedAutoCheck(cfg)) {
              initialSelected.add(rowKey)
            }
          }
        } else if (snap.kind === "legacy") {
          const bindingByAgent = new Map<string, ProviderBindingInfo>()
          for (const b of snap.data.bindings) {
            if (b.source_provider_id !== activeProfile.id) continue
            const prev = bindingByAgent.get(b.agent_id)
            if (!prev || b.is_current) bindingByAgent.set(b.agent_id, b)
          }

          for (const agent of snap.data.agents) {
            const verdict = classifyLegacyAgentForMatrix(agent, activeProfile, snap.disabledAgentIds)
            if (verdict.kind !== "compatible") continue
            const compat = verdict.compatFormats
            const rowKey = `${device.id}::${agent.agent_id}`
            const binding = bindingByAgent.get(agent.agent_id) ?? null
            const chosenFmt =
              binding && compat.includes(binding.source_format) ? binding.source_format : compat[0]!
            nextFormat[rowKey] = chosenFmt

            const formatModels = enabledModelsForFormat(activeProfile, chosenFmt)
            if (!agent.capabilities.supports_multi_model) {
              const prevModel = binding?.applied_summary.models[0] ?? ""
              if (prevModel && formatModels.some((m) => m.id === prevModel)) {
                nextModel[rowKey] = prevModel
              } else {
                nextModel[rowKey] = agent.capabilities.requires_model ? (formatModels[0]?.id ?? "") : ""
              }
            }

            const drift = binding
              ? await evaluateBindingDrift(activeProfile, binding, agent.capabilities)
              : null
            nextDrift[rowKey] = drift

            const blocked =
              agent.proxy_active || (agent.capabilities.requires_model && formatModels.length === 0)
            if (!blocked) {
              if (drift?.outdated) legacyOutdated.push(rowKey)
              else if (!binding) legacyFresh.push(rowKey)
            }
          }
        }
      }

      if (seq !== loadSeqRef.current) return
      for (const key of legacyOutdated.length > 0 ? legacyOutdated : legacyFresh) {
        initialSelected.add(key)
      }

      hasLoadedOnceRef.current = true
      setDriftByRowKey(nextDrift)
      setFormatByRowKey(nextFormat)
      setModelByRowKey(nextModel)
      setVisibleModelsByRowKey(nextVisible)
      setSelectedKeys(initialSelected)
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  const profileId = profile?.id ?? null
  const hasTunnelManager = tunnelManager !== null

  // Strictly fetch ONCE when the dialog opens for a profile (never on background `devices` updates).
  useEffect(() => {
    if (!profileId || !hasTunnelManager) {
      hasLoadedOnceRef.current = false
      loadSeqRef.current += 1
      return
    }
    hasLoadedOnceRef.current = false
    queueMicrotask(() => {
      void loadAllDevices()
    })
  }, [hasTunnelManager, loadAllDevices, profileId])

  // Build structured rows per online device
  const deviceGroups = useMemo(() => {
    if (!profile) return []
    return sortedOnlineDevices.map((device) => {
      const snap = deviceSnapshots[device.id]
      if (!snap || snap.kind === "error") {
        return {
          device,
          isLegacy: false,
          error: snap?.kind === "error" ? snap.error : undefined,
          compatibleRows: [] as MatrixRow[],
          secondaryAgents: [] as SecondaryAgentItem[],
        }
      }

      if (snap.kind === "native") {
        const compatibleRows: NativeMatrixRow[] = []
        const secondaryAgents: SecondaryAgentItem[] = []

        for (const cfg of snap.configs) {
          const verdict = classifyNativeAgentForMatrix(cfg, profileActiveFormatSet, snap.disabledAgentIds)
          if (verdict.kind !== "compatible") {
            secondaryAgents.push({ agentId: cfg.agent_id, reason: verdict.reason, mode: cfg.mode })
            continue
          }
          const compatFormats = verdict.compatFormats
          const rowKey = `${device.id}::${cfg.agent_id}`
          const chosenFmt = formatByRowKey[rowKey] ?? compatFormats[0]!
          const formatScope = cfg.supports_multi_model ? compatFormats : [chosenFmt]
          const compatModels = compatibleModelsForFormats(profile, formatScope)
          const scopedProfile: ModelProviderProfile = {
            ...profile,
            models: profile.models.filter((m) => compatModels.some((cm) => cm.id === m.id.trim())),
          }
          const rec = recommendModelFromProfileForAgent(scopedProfile, cfg.agent_id)
          const orderedModels: VendorFilterModelItem[] =
            rec.sortedModels.length > 0
              ? rec.sortedModels.map((m) => ({ id: m.id, displayName: m.displayName }))
              : compatModels

          compatibleRows.push({
            kind: "native",
            rowKey,
            device,
            config: cfg,
            compatibleFormats: compatFormats,
            compatibleModels: orderedModels,
            recommendedModelId: rec.modelId,
          })
        }

        // Sort: external_proxy first (needs fix), then active/unconfigured, then official_auth alphabetically
        compatibleRows.sort((a, b) => {
          const score = (r: NativeMatrixRow) =>
            r.config.mode === "external_proxy"
              ? 0
              : r.config.mode === "aa_profile" && r.config.active_profile_id === profile.id
                ? 1
                : r.config.mode === "unconfigured"
                  ? 2
                  : 3
          return (
            score(a) - score(b) ||
            agentDisplayName(a.config.agent_id).localeCompare(agentDisplayName(b.config.agent_id))
          )
        })

        return {
          device,
          isLegacy: false,
          error: undefined,
          compatibleRows,
          secondaryAgents,
        }
      }

      // Legacy (`beta.7`) device
      const bindingByAgent = new Map<string, ProviderBindingInfo>()
      for (const b of snap.data.bindings) {
        if (b.source_provider_id !== profile.id) continue
        const prev = bindingByAgent.get(b.agent_id)
        if (!prev || b.is_current) bindingByAgent.set(b.agent_id, b)
      }

      const compatibleRows: LegacyMatrixRow[] = []
      const secondaryAgents: SecondaryAgentItem[] = []

      for (const agent of snap.data.agents) {
        const verdict = classifyLegacyAgentForMatrix(agent, profile, snap.disabledAgentIds)
        if (verdict.kind !== "compatible") {
          secondaryAgents.push({ agentId: agent.agent_id, reason: verdict.reason })
          continue
        }
        const compat = verdict.compatFormats
        const rowKey = `${device.id}::${agent.agent_id}`
        compatibleRows.push({
          kind: "legacy",
          rowKey,
          device,
          agent,
          compatibleFormats: compat,
          binding: bindingByAgent.get(agent.agent_id) ?? null,
          drift: driftByRowKey[rowKey] ?? null,
        })
      }

      compatibleRows.sort((a, b) => {
        const score = (r: LegacyMatrixRow) =>
          r.drift?.outdated ? 0 : r.binding?.is_current ? 1 : r.binding ? 2 : 3
        return (
          score(a) - score(b) ||
          agentDisplayName(a.agent.agent_id).localeCompare(agentDisplayName(b.agent.agent_id))
        )
      })

      return {
        device,
        isLegacy: true,
        error: undefined,
        compatibleRows,
        secondaryAgents,
      }
    })
  }, [deviceSnapshots, driftByRowKey, formatByRowKey, profile, profileActiveFormatSet, sortedOnlineDevices])

  const allCompatibleRows = useMemo(
    () => deviceGroups.flatMap((g) => g.compatibleRows),
    [deviceGroups]
  )

  const hasAnyLegacyDevice = useMemo(
    () => deviceGroups.some((g) => g.isLegacy),
    [deviceGroups]
  )

  const driftKindsSummary = useMemo(() => {
    const set = new Set<DriftChangeKind>()
    for (const row of allCompatibleRows) {
      if (row.kind === "legacy" && row.drift?.outdated) {
        for (const k of row.drift.kinds) set.add(k)
      }
    }
    return Array.from(set)
  }, [allCompatibleRows])

  const hasOutdated = driftKindsSummary.length > 0

  const isRowDisabled = useCallback(
    (row: MatrixRow): { disabled: boolean; reason?: "proxy" | "needs_model" } => {
      if (!profile) return { disabled: true }
      if (row.kind === "native") {
        if (row.config.requires_model && row.compatibleModels.length === 0) {
          return { disabled: true, reason: "needs_model" }
        }
        return { disabled: false }
      }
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

  const selectDeviceRows = (rows: readonly MatrixRow[], mode: "recommended" | "all" | "none") => {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      for (const r of rows) {
        if (isRowDisabled(r).disabled) continue
        if (mode === "none") {
          next.delete(r.rowKey)
        } else if (mode === "all") {
          next.add(r.rowKey)
        } else {
          if (r.kind === "native") {
            if (isRecommendedAutoCheck(r.config)) next.add(r.rowKey)
            else next.delete(r.rowKey)
          } else {
            next.add(r.rowKey)
          }
        }
      }
      return next
    })
  }

  const handleFormatChange = (row: MatrixRow, nextFormat: ProviderApiFormat) => {
    if (!profile) return
    setFormatByRowKey((prev) => ({ ...prev, [row.rowKey]: nextFormat }))
    if (row.kind === "native") {
      if (!row.config.supports_multi_model) {
        const models = compatibleModelsForFormats(profile, [nextFormat])
        const curModel = modelByRowKey[row.rowKey] ?? ""
        if (curModel && !models.some((m) => m.id === curModel)) {
          const scopedProfile: ModelProviderProfile = {
            ...profile,
            models: profile.models.filter((m) => models.some((cm) => cm.id === m.id.trim())),
          }
          const rec = recommendModelFromProfileForAgent(scopedProfile, row.config.agent_id)
          setModelByRowKey((prev) => ({
            ...prev,
            [row.rowKey]: rec.modelId ?? (row.config.requires_model ? (models[0]?.id ?? "") : ""),
          }))
        }
      }
      return
    }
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
        try {
          if (row.kind === "native") {
            const chosenDefault = modelByRowKey[row.rowKey] || row.recommendedModelId || null
            const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
            let selectedModelIds: Set<string> | undefined
            if (row.config.supports_multi_model) {
              const base =
                visibleModelsByRowKey[row.rowKey] ??
                new Set(defaultVisibleBareModelIdsForAgent(row.config.agent_id, row.compatibleModels, true))
              selectedModelIds = new Set(base)
              if (chosenDefault && row.compatibleModels.some((m) => m.id === chosenDefault)) {
                selectedModelIds.add(chosenDefault)
              }
            }
            const payload = profileToApplyConfigInput(profile, {
              selectedModelIds,
              defaultModel: chosenDefault,
              apiFormat: row.config.supports_multi_model ? undefined : chosenFormat,
            })
            await tunnelManager.applyAgentConfig(row.device, row.config.agent_id, payload, true)
          } else {
            const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
            const chosenModel = row.agent.capabilities.supports_multi_model
              ? undefined
              : (modelByRowKey[row.rowKey] ?? "")
            await applyProfileToDeviceAgent(tunnelManager, row.device, row.agent.agent_id, profile, {
              format: chosenFormat,
              selectedModelId: chosenModel,
              switchAfter: switchNow,
              existingLocalProviderId: row.binding?.local_provider_id,
              existingBinding: row.binding,
              fallbackCapabilities: row.agent.capabilities,
            })
          }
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
      void loadAllDevices({ manual: true })
    }
  }

  return (
    <Dialog open={profile !== null} onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {t("providers.matrixTitle", { name: profile?.name ?? "" })}
          </DialogTitle>
          <DialogDescription>{t("gateway.applyMatrixDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Compact protocol & model count summary + manual refresh */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-1.5">
              {profileActiveEndpoints.map((ep) => (
                <span
                  key={ep.format}
                  className="rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                >
                  {formatShortLabel(ep.format)}
                </span>
              ))}
              {enabledModelsTotal > 0 && (
                <span className="tabular-nums">
                  · {t("providers.cardModelsCount", { count: enabledModelsTotal })}
                </span>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1.5 text-muted-foreground hover:text-foreground"
              disabled={loading || refreshing || submitting}
              onClick={() => void loadAllDevices({ manual: true })}
            >
              <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} aria-hidden="true" />
              {t("common.refresh")}
            </Button>
          </div>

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
              {deviceGroups.map(({ device, isLegacy, error, compatibleRows, secondaryAgents }) => {
                const isLocal = device.id === preferredDeviceId
                const showIncompat = Boolean(expandedIncompat[device.id])
                return (
                  <section
                    key={device.id}
                    className="overflow-hidden rounded-2xl border border-border bg-card"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate text-sm font-medium text-foreground">{device.name}</span>
                        {isLocal && (
                          <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                            {t("providers.matrixThisComputer")}
                          </Badge>
                        )}
                        {isLegacy && (
                          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                            {t("gateway.syncStatusLegacy")}
                          </Badge>
                        )}
                      </div>
                      {compatibleRows.length > 0 && !error ? (
                        <div className="flex shrink-0 items-center gap-1 text-xs">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => selectDeviceRows(compatibleRows, "recommended")}
                            className="rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                          >
                            {t("gateway.matrixSelectRecommended")}
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => selectDeviceRows(compatibleRows, "all")}
                            className="rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                          >
                            {t("gateway.matrixSelectAll")}
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => selectDeviceRows(compatibleRows, "none")}
                            className="rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                          >
                            {t("gateway.matrixSelectNone")}
                          </button>
                        </div>
                      ) : (
                        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                          {t("devices.online")}
                        </span>
                      )}
                    </div>

                    {error ? (
                      <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs text-destructive">
                        <span className="min-w-0 flex-1 break-words">{error}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={loading || refreshing || submitting}
                          onClick={() => void loadAllDevices({ manual: true })}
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
                          const status = rowStatus[row.rowKey] ?? "idle"

                          if (row.kind === "native") {
                            const { config } = row
                            const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
                            const chosenDefault = modelByRowKey[row.rowKey] ?? ""
                            const visibleSet =
                              visibleModelsByRowKey[row.rowKey] ??
                              new Set(defaultVisibleBareModelIdsForAgent(config.agent_id, row.compatibleModels, true))
                            const filterOpen = Boolean(expandedFilterRows[row.rowKey])
                            const vendorSummary =
                              config.supports_multi_model && row.compatibleModels.length > 1
                                ? summarizeVisibleVendors(row.compatibleModels, visibleSet, isZh, t)
                                : null

                            return (
                              <div key={row.rowKey} className={cn("py-3", disabled && "opacity-60")}>
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                  <div className="flex min-w-[12rem] flex-1 items-start gap-2.5">
                                    <Checkbox
                                      checked={checked}
                                      disabled={disabled || submitting}
                                      aria-label={`${device.name} ${agentDisplayName(config.agent_id)}`}
                                      className="mt-0.5"
                                      onCheckedChange={(v) => toggleRow(row.rowKey, Boolean(v))}
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <AgentIcon agent={config.agent_id} className="size-3.5 shrink-0" />
                                        <span className="text-sm font-medium text-foreground">
                                          {agentDisplayName(config.agent_id)}
                                        </span>
                                        {config.mode === "official_auth" ? (
                                          <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                                            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                                            {t("gateway.modeOfficialAuth")}
                                          </Badge>
                                        ) : config.mode === "aa_profile" ? (
                                          <Badge variant="secondary" className="h-4.5 max-w-44 gap-1 px-1.5 text-[10px] font-normal">
                                            <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
                                            <span className="truncate">
                                              {config.default_model
                                                ? t("gateway.modeActiveModel", {
                                                    model: cleanModelDisplayName(config.default_model),
                                                  })
                                                : config.active_profile_name || t("providers.matrixStatusActive")}
                                            </span>
                                          </Badge>
                                        ) : config.mode === "external_proxy" ? (
                                          <Badge
                                            variant="warning"
                                            title={config.proxy_url ?? config.base_url ?? undefined}
                                            className="h-4.5 px-1.5 text-[10px] font-normal"
                                          >
                                            {t("gateway.modeExternalProxy")}
                                          </Badge>
                                        ) : config.mode === "custom_external" ? (
                                          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                                            {t("gateway.modeCustomExternal")}
                                          </Badge>
                                        ) : (
                                          <span className="text-[11px] text-muted-foreground">
                                            {t("gateway.modeUnconfigured")}
                                          </span>
                                        )}
                                      </div>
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

                                  {/* Right controls: model selector & vendor filter button */}
                                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                    {status === "running" ? (
                                      <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />
                                    ) : status === "ok" ? (
                                      <span className="inline-flex items-center gap-1 text-xs text-success">
                                        <CheckCircle2Icon className="size-3.5" />
                                        {t("providers.matrixAppliedSuccess")}
                                      </span>
                                    ) : (
                                      <>
                                        {!config.supports_multi_model && row.compatibleFormats.length > 1 && (
                                          <DropdownSelect
                                            value={chosenFormat}
                                            disabled={disabled || submitting}
                                            size="xs"
                                            variant="outline"
                                            label={`${agentDisplayName(config.agent_id)} protocol`}
                                            options={row.compatibleFormats.map((fmt) => ({
                                              value: fmt,
                                              label: formatShortLabel(fmt),
                                            }))}
                                            onChange={(next) => handleFormatChange(row, next)}
                                          />
                                        )}

                                        {row.compatibleModels.length > 0 && (
                                          <DropdownSelect
                                            value={chosenDefault}
                                            disabled={disabled || submitting}
                                            size="xs"
                                            variant="outline"
                                            className="max-w-[13rem]"
                                            label={`${agentDisplayName(config.agent_id)} model`}
                                            options={[
                                              ...(!config.requires_model
                                                ? [{ value: "", label: t("providers.matrixFollowDefault") }]
                                                : []),
                                              ...row.compatibleModels.map((m) => ({
                                                value: m.id,
                                                label:
                                                  m.id === row.recommendedModelId
                                                    ? `${m.displayName} · ${t("gateway.recommendedBadge")}`
                                                    : m.displayName,
                                              })),
                                            ]}
                                            onChange={(next) => {
                                              setModelByRowKey((prev) => ({ ...prev, [row.rowKey]: next }))
                                              if (next && config.supports_multi_model) {
                                                setVisibleModelsByRowKey((prev) => {
                                                  const cur = new Set(prev[row.rowKey] ?? visibleSet)
                                                  cur.add(next)
                                                  return { ...prev, [row.rowKey]: cur }
                                                })
                                              }
                                            }}
                                          />
                                        )}

                                        {vendorSummary && (
                                          <Button
                                            type="button"
                                            variant={filterOpen ? "secondary" : "ghost"}
                                            size="xs"
                                            disabled={disabled || submitting}
                                            onClick={() =>
                                              setExpandedFilterRows((prev) => ({
                                                ...prev,
                                                [row.rowKey]: !prev[row.rowKey],
                                              }))
                                            }
                                            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                          >
                                            <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
                                            <span className="max-w-32 truncate">{vendorSummary}</span>
                                          </Button>
                                        )}
                                      </>
                                    )}
                                  </div>
                                </div>

                                {filterOpen && config.supports_multi_model && row.compatibleModels.length > 1 && (
                                  <div className="mt-2.5 pl-6">
                                    <VendorModelFilterPanel
                                      agentId={config.agent_id}
                                      models={row.compatibleModels}
                                      selectedIds={visibleSet}
                                      requiredModelId={chosenDefault || row.recommendedModelId}
                                      disabled={disabled || submitting}
                                      onChange={(nextSet) =>
                                        setVisibleModelsByRowKey((prev) => ({
                                          ...prev,
                                          [row.rowKey]: nextSet,
                                        }))
                                      }
                                    />
                                  </div>
                                )}
                              </div>
                            )
                          }

                          // Legacy `beta.7` device row
                          const chosenFormat = formatByRowKey[row.rowKey] ?? row.compatibleFormats[0]!
                          const formatModels = profile ? enabledModelsForFormat(profile, chosenFormat) : []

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
                                            label: cleanModelDisplayName(m.name?.trim() || m.id),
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

                    {secondaryAgents.length > 0 && (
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
                                count: secondaryAgents.length,
                              })}
                        </button>
                        {showIncompat && (
                          <div className="mt-2 flex flex-wrap gap-1.5 pb-1">
                            {secondaryAgents.map(({ agentId, reason, mode }) => (
                              <span
                                key={agentId}
                                className="inline-flex items-center gap-1.5 rounded-full border border-border/70 px-2.5 py-0.5 text-[11px] text-muted-foreground"
                              >
                                <AgentIcon agent={agentId} className="size-3 shrink-0" />
                                <span>{agentDisplayName(agentId)}</span>
                                <span className="opacity-70">
                                  ·{" "}
                                  {reason === "not_installed"
                                    ? t("providers.notInstalledTag")
                                    : reason === "disabled"
                                      ? t("providers.disabledTag")
                                      : reason === "read_only"
                                        ? mode === "official_auth"
                                          ? t("gateway.modeOfficialAuth")
                                          : t("gateway.modeReadOnlyTag")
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
                      className="space-y-1 rounded-2xl border border-border/60 bg-card/50 px-4 py-3 opacity-65"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="min-w-0 break-words text-sm text-foreground">{device.name}</span>
                        <Badge variant="outline" className="h-4.5 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {t("providers.matrixOfflineTag")}
                        </Badge>
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t("providers.matrixOfflineHint")}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {hasAnyLegacyDevice ? (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={switchNow}
                disabled={submitting}
                onCheckedChange={(v) => setSwitchNow(Boolean(v))}
              />
              <span>{t("providers.matrixSwitchNow")}</span>
            </label>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t("gateway.applyMatrixBackupNote")}
            </span>
          )}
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
