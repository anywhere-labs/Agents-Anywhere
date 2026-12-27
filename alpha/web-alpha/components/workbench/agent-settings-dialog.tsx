"use client"

// An agent's settings on one device (`aa.v3.Agents`):
// - General: enable/disable, live process status + Restart + restart_required banner, sign-in, scratch dirs, remove (custom)
// - Models: CC Switch providers + subscription usage (for supported built-in agents)
// - Launch: hydrated from `aa.v3.Agents/get_settings`, separating read-only detected executable from optional command override, args, and write-only env vars
import { useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowUpCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FolderIcon,
  LayersIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { DropdownSelect } from "@/components/dropdown-select"
import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { AgentDesktopIntegrationCard } from "@/components/workbench/agent-desktop-integration-card"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { AgentModels } from "@/components/workbench/agent-models"
import { AgentPluginFacetsPanel, normalizeDevicePlatform } from "@/components/workbench/agent-plugin-facets-panel"
import { AgentSignInDialog, type SignInTarget } from "@/components/workbench/agent-sign-in-dialog"
import { AgentUpdateGuidance } from "@/components/workbench/agent-update-guidance"
import { EnvEditor, hasEnvChanges, NO_ENV_CHANGES } from "@/components/workbench/env-editor"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { ProxyConfigCard, validateProxyUrlClient } from "@/components/workbench/proxy-controls"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { SplitDialog, type SplitSection } from "@/components/workbench/split-dialog"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import {
  canShowAgentSignIn,
  filterAllowedSignInMethods,
  useModelCredentialsRestricted,
} from "@/lib/mobile-embed/policy"
import { openExternalUrl } from "@/lib/platform/desktop"
import { isImeComposing } from "@/lib/ui/ime"
import type { AgentSettings as GeneratedAgentSettings } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isNativeConfigurableAgent } from "@/lib/providers/vendor-models"
import { useHostWorkspace } from "@/lib/kernel"
import type { AgentEntry, AgentUpdate, AgyAppDataDir, DeviceRecord, AgentAuthStatus, ProxyMode, UpdateAgentPackageResult } from "@/lib/types/v3"
import { agentUpdatesStore, useDeviceAgentUpdates } from "@/lib/workbench/agent-updates"
import {
  describeAgentUpdateFeedback,
  inspectAgentRestartResult,
  summarizeUpdateFailure,
} from "@/lib/workbench/agent-update-feedback"
import { joinArgs, splitArgs } from "@/lib/workbench/args"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { subscriptionUsageCache } from "@/lib/workbench/subscription-usage"
import { tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export function isBuiltInLaunchCustomized(
  entry: Pick<AgentEntry, "custom" | "customized"> | null,
  loaded: Pick<GeneratedAgentSettings, "command" | "args" | "supports_args" | "env_keys"> | null
): boolean {
  if (!entry || entry.custom) return false
  if (loaded) {
    return (
      loaded.command !== null ||
      (loaded.supports_args && loaded.args !== null && loaded.args.length > 0) ||
      loaded.env_keys.length > 0
    )
  }
  return Boolean(entry.customized)
}

function buildLaunchForm(entry: AgentEntry | null, loaded?: GeneratedAgentSettings | null) {
  const commandOverride =
    loaded !== undefined
      ? (loaded?.command ?? "")
      : entry?.custom
        ? (entry.command_override ?? entry.command ?? "")
        : (entry?.command_override ?? "")
  const args = loaded !== undefined ? (loaded?.args ?? []) : (entry?.args ?? [])
  return {
    name: entry?.name ?? "",
    commandOverride,
    args: joinArgs(args),
  }
}

export function AgentSettingsDialog({
  open,
  onOpenChange,
  tunnelManager,
  device,
  agent,
  entry,
  managed,
  onEntry,
  onStopped,
  onRemoved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agent: { id: string; name: string }
  entry: AgentEntry | null
  managed: boolean
  onEntry: (entry: AgentEntry) => void
  onStopped: () => void
  onRemoved: () => void
}) {
  const [openings, setOpenings] = useState(0)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setOpenings((n) => n + 1)
  }
  return (
    <AgentSettingsBody
      key={`${device?.id}:${agent.id}:${openings}`}
      open={open}
      onOpenChange={onOpenChange}
      tunnelManager={tunnelManager}
      device={device}
      agent={agent}
      entry={entry}
      managed={managed}
      onEntry={onEntry}
      onStopped={onStopped}
      onRemoved={onRemoved}
    />
  )
}

type AgentSection = "general" | "models" | "launch"

function AgentSettingsBody({
  open,
  onOpenChange,
  tunnelManager,
  device,
  agent,
  entry,
  managed,
  onEntry,
  onStopped,
  onRemoved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agent: { id: string; name: string }
  entry: AgentEntry | null
  managed: boolean
  onEntry: (entry: AgentEntry) => void
  onStopped: () => void
  onRemoved: () => void
}) {
  const { t } = useI18n()
  const { refreshDeviceProjects } = useHostWorkspace()
  const hideModelCredentials = useModelCredentialsRestricted()
  const online = device?.presence === "online"
  const name = entry?.name ?? agent.name

  const [loadedSettings, setLoadedSettings] = useState<GeneratedAgentSettings | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [settingsRetryNonce, setSettingsRetryNonce] = useState(0)
  const targetSettingsKey = open && managed && tunnelManager && device && online ? `${device.id}:${agent.id}:${settingsRetryNonce}` : null
  const [loadedSettingsKey, setLoadedSettingsKey] = useState<string | null>(null)
  const loadingSettings = targetSettingsKey !== null && loadedSettingsKey !== targetSettingsKey
  const [authStatus, setAuthStatus] = useState<AgentAuthStatus | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [authRetryNonce, setAuthRetryNonce] = useState(0)
  const targetAuthKey = open && managed && tunnelManager && device && online ? `${device.id}:${agent.id}:${authRetryNonce}` : null
  const [loadedAuthKey, setLoadedAuthKey] = useState<string | null>(null)
  const loadingAuth = targetAuthKey !== null && loadedAuthKey !== targetAuthKey
  const [confirmSignOut, setConfirmSignOut] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [form, setForm] = useState(() => buildLaunchForm(entry))
  const [env, setEnv] = useState(NO_ENV_CHANGES)
  const [newScratchDir, setNewScratchDir] = useState("")
  const [savingScratch, setSavingScratch] = useState(false)
  const [pendingAutoTitle, setPendingAutoTitle] = useState<boolean | null>(null)
  const [browseScratchOpen, setBrowseScratchOpen] = useState(false)
  const [savingAgyStorageDir, setSavingAgyStorageDir] = useState(false)
  const [pendingAgyStorageDir, setPendingAgyStorageDir] = useState<AgyAppDataDir | null>(null)
  const [proxyMode, setProxyMode] = useState<ProxyMode>("system")
  const [proxyUrl, setProxyUrl] = useState("")
  const [proxyNoProxy, setProxyNoProxy] = useState("")
  const [proxyError, setProxyError] = useState<string | null>(null)
  const [savingProxy, setSavingProxy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [lastUpdateResult, setLastUpdateResult] = useState<UpdateAgentPackageResult | null>(null)
  const [showUpdateLog, setShowUpdateLog] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [signIn, setSignIn] = useState<SignInTarget | null>(null)
  const [section, setSection] = useState<AgentSection | null>(null)

  // Hydrate persisted overrides (command, args, env_keys, supports_args, base_args) from `aa.v3.Agents/get_settings`.
  useEffect(() => {
    if (!targetSettingsKey || !tunnelManager || !device) return
    let alive = true
    void tunnelManager
      .getAgentSettings(device, agent.id)
      .then((res) => {
        if (!alive) return
        setSettingsError(null)
        setLoadedSettings(res)
        setForm(buildLaunchForm(entry, res))
        const loadedProxy = res.proxy
        setProxyMode(loadedProxy?.mode ?? "system")
        setProxyUrl(loadedProxy?.url ?? "")
        setProxyNoProxy(loadedProxy?.no_proxy ?? "")
        setProxyError(null)
      })
      .catch((err) => {
        if (!alive) return
        setSettingsError(inspectRpcError(err).message)
      })
      .finally(() => {
        if (alive) setLoadedSettingsKey(targetSettingsKey)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id, device, targetSettingsKey, tunnelManager])

  // On-demand read-only sign-in status check (`aa.v3.Agents/auth_status`).
  useEffect(() => {
    if (!targetAuthKey || !tunnelManager || !device) return
    let alive = true
    void tunnelManager
      .getAgentAuthStatus(device, agent.id)
      .then((res) => {
        if (!alive) return
        setAuthError(null)
        setAuthStatus(res)
      })
      .catch((err) => {
        if (!alive) return
        setAuthError(inspectRpcError(err).message)
      })
      .finally(() => {
        if (alive) setLoadedAuthKey(targetAuthKey)
      })
    return () => {
      alive = false
    }
  }, [agent.id, device, targetAuthKey, tunnelManager])

  const updatesSnap = useDeviceAgentUpdates(device?.id)
  const agentUpdateInfo = updatesSnap.updates[agent.id] ?? null
  const checkingAgentUpdate = Boolean(updatesSnap.checkingAgentIds[agent.id] || updatesSnap.checkingAll)
  const updatingAgentPkg = Boolean(updatesSnap.updatingAgentIds[agent.id])

  // Populate single-agent update check from device cache if not yet checked when dialog opens.
  useEffect(() => {
    if (!open || !managed || !online || !tunnelManager || !device || !entry || entry.custom) return
    if (agentUpdateInfo || checkingAgentUpdate) return
    void agentUpdatesStore.checkOne(tunnelManager, device, agent.id)
  }, [agent.id, agentUpdateInfo, checkingAgentUpdate, device, entry, managed, online, open, tunnelManager])

  const handleCheckAgentUpdate = () => {
    if (!tunnelManager || !device) return
    void agentUpdatesStore.checkOne(tunnelManager, device, agent.id, { force: true })
  }

  const handleOneClickUpdate = async () => {
    if (!tunnelManager || !device) return
    setLastUpdateResult(null)
    try {
      const { result, entry: updated } = await agentUpdatesStore.runUpdate(tunnelManager, device, agent.id)
      setLastUpdateResult(result)
      if (updated) onEntry(updated)
      const feedback = describeAgentUpdateFeedback(result, name, t, summarizeUpdateFailure(result))
      setShowUpdateLog(feedback.showLogByDefault)
      if (feedback.level === "success") {
        toast.success(feedback.message)
        onStopped()
      } else if (feedback.level === "warning") {
        toast.warning(feedback.message)
        onStopped()
      } else {
        toast.error(feedback.message)
      }
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    }
  }

  const lastUpdateFailure = summarizeUpdateFailure(lastUpdateResult)
  const lastUpdateFeedback = lastUpdateResult
    ? describeAgentUpdateFeedback(lastUpdateResult, name, t, lastUpdateFailure)
    : null
  const savedEnvKeys = loadedSettings?.env_keys ?? entry?.env_keys ?? []
  const supportsArgs = loadedSettings ? loadedSettings.supports_args : (entry?.custom === true || agent.id !== "claude")
  const baseArgs = loadedSettings?.base_args ?? []
  const savedCommandOverride =
    loadedSettings !== null
      ? (loadedSettings.command ?? "")
      : entry?.custom
        ? (entry.command_override ?? entry.command ?? "")
        : (entry?.command_override ?? "")
  const savedArgs = loadedSettings !== null ? (loadedSettings.args ?? []) : (entry?.args ?? [])
  const effectiveScratchDirs = loadedSettings?.scratch_dirs ?? entry?.scratch_dirs ?? []
  const defaultScratchDirs = loadedSettings?.default_scratch_dirs ?? entry?.default_scratch_dirs ?? []
  const autoTitle = pendingAutoTitle ?? entry?.auto_title ?? loadedSettings?.auto_title
  const effectiveAgyStorageDir: AgyAppDataDir =
    pendingAgyStorageDir ??
    loadedSettings?.agy_app_data_dir ??
    entry?.agy_app_data_dir ??
    "antigravity-cli"
  const scratchCustomized =
    effectiveScratchDirs.length !== defaultScratchDirs.length ||
    effectiveScratchDirs.some((dir, idx) => dir !== defaultScratchDirs[idx])
  const launchCustomized = isBuiltInLaunchCustomized(entry, loadedSettings)
  const customized = launchCustomized

  const dirty =
    entry !== null &&
    ((entry.custom === true && form.name.trim() !== entry.name) ||
      form.commandOverride.trim() !== savedCommandOverride ||
      (supportsArgs && joinArgs(splitArgs(form.args)) !== joinArgs(savedArgs)) ||
      hasEnvChanges(env))

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && dirty && !saving) {
      setConfirmDiscard(true)
      return
    }
    onOpenChange(nextOpen)
  }

  const update = async (
    patch: Omit<AgentUpdate, "id">
  ): Promise<{ entry: AgentEntry; settings: GeneratedAgentSettings | null } | null> => {
    if (!tunnelManager || !device) return null
    try {
      const next = await tunnelManager.updateAgent(device, { id: agent.id, ...patch })
      onEntry(next)
      const fresh = await tunnelManager.getAgentSettings(device, agent.id).catch(() => null)
      if (fresh) {
        setSettingsError(null)
        setLoadedSettings(fresh)
      }
      return { entry: next, settings: fresh }
    } catch (err) {
      const info = inspectRpcError(err)
      toast.error(
        info.reason === "program_not_found"
          ? t("install.programNotFound")
          : info.reason === "program_path_relative"
            ? t("install.programRelative")
            : info.reason === "agent_name_taken"
              ? t("addAgent.nameTaken")
              : info.reason === "command_not_found"
                ? t("addAgent.commandNotFound", { command: patch.command ?? "" })
                : info.reason === "scratch_dir_too_broad"
                  ? t("agent.scratchDirsTooBroad")
                  : info.reason === "args_unsupported"
                    ? t("agent.argsUnsupported")
                    : info.reason === "invalid_proxy"
                      ? t("proxy.urlInvalid")
                      : info.message
      )
      return null
    }
  }

  const saveScratchDirs = async (nextDirs: string[] | null) => {
    if (!tunnelManager || !device) return
    setSavingScratch(true)
    const res = await update({ scratch_dirs: nextDirs })
    setSavingScratch(false)
    if (!res) return
    const resolvedDirs = res.entry.scratch_dirs ?? []
    deviceInfoCache.patchAgentScratchDirs(tunnelManager, device.id, agent.id, resolvedDirs)
    void refreshDeviceProjects(device.id)
    toast.success(t("common.saved"))
  }

  const saveAutoTitle = async (enabled: boolean) => {
    setPendingAutoTitle(enabled)
    await update({ auto_title: enabled })
    setPendingAutoTitle(null)
  }

  const addScratchDir = async (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    if (effectiveScratchDirs.some((dir) => dir.trim() === trimmed)) {
      toast.error(t("agent.scratchDirsDuplicate"))
      return
    }
    const next = [...effectiveScratchDirs, trimmed]
    setNewScratchDir("")
    await saveScratchDirs(next)
  }

  const savedProxyMode: ProxyMode = loadedSettings?.proxy?.mode ?? "system"
  const savedProxyUrl = loadedSettings?.proxy?.url ?? ""
  const savedProxyNoProxy = loadedSettings?.proxy?.no_proxy ?? ""
  const proxyCustomDirty =
    proxyMode === "custom" &&
    (savedProxyMode !== "custom" ||
      proxyUrl.trim() !== savedProxyUrl.trim() ||
      proxyNoProxy.trim() !== savedProxyNoProxy.trim())

  const saveAgentProxy = async (next: { mode: ProxyMode; url: string; noProxy: string }) => {
    if (!tunnelManager || !device) return
    setSavingProxy(true)
    setProxyError(null)
    const res = await update({
      proxy: {
        mode: next.mode,
        url: next.url.trim() ? next.url.trim() : null,
        no_proxy: next.noProxy.trim() ? next.noProxy.trim() : null,
      },
    })
    setSavingProxy(false)
    if (!res) return
    const persisted = res.settings?.proxy
    setProxyMode(persisted?.mode ?? next.mode)
    setProxyUrl(persisted?.url ?? next.url.trim())
    setProxyNoProxy(persisted?.no_proxy ?? next.noProxy.trim())
    subscriptionUsageCache.invalidate(tunnelManager, device.id, agent.id)
    toast.success(res.entry.restart_required ? t("agent.savedRestart") : t("proxy.saved"))
  }

  const handleAgentProxyModeChange = (nextMode: ProxyMode) => {
    setProxyError(null)
    setProxyMode(nextMode)
    if (nextMode === "custom") return
    if (nextMode === savedProxyMode) return
    void saveAgentProxy({ mode: nextMode, url: savedProxyUrl, noProxy: savedProxyNoProxy })
  }

  const handleSaveAgentCustomProxy = () => {
    const invalid = validateProxyUrlClient(proxyUrl)
    if (invalid === "required") {
      setProxyError(t("proxy.urlRequired"))
      return
    }
    if (invalid === "invalid") {
      setProxyError(t("proxy.urlInvalid"))
      return
    }
    void saveAgentProxy({ mode: "custom", url: proxyUrl.trim(), noProxy: proxyNoProxy.trim() })
  }

  const saveAgyStorageDir = async (nextDir: AgyAppDataDir) => {
    if (!tunnelManager || !device || nextDir === effectiveAgyStorageDir) return
    setPendingAgyStorageDir(nextDir)
    setSavingAgyStorageDir(true)
    const res = await update({ agy_app_data_dir: nextDir })
    setSavingAgyStorageDir(false)
    setPendingAgyStorageDir(null)
    if (!res) return
    toast.success(t("common.saved"))
  }

  const save = async () => {
    if (!entry) return
    const nextCmd = form.commandOverride.trim()
    if (entry.custom && !nextCmd) {
      toast.error(t("agent.commandRequired"))
      return
    }
    if (entry.custom && !form.name.trim()) {
      toast.error(t("addAgent.nameRequired"))
      return
    }
    setSaving(true)
    const envPatch: Record<string, string | null> = { ...env.set }
    for (const key of env.removed) envPatch[key] = null
    const nextArgs = splitArgs(form.args)
    const res = await update({
      ...(entry.custom && form.name.trim() !== entry.name ? { name: form.name.trim() } : {}),
      ...(nextCmd !== savedCommandOverride ? { command: nextCmd ? nextCmd : null } : {}),
      ...(supportsArgs && joinArgs(nextArgs) !== joinArgs(savedArgs)
        ? { args: nextArgs.length > 0 ? nextArgs : null }
        : {}),
      ...(Object.keys(envPatch).length ? { env: envPatch } : {}),
    })
    setSaving(false)
    if (!res) return
    setForm(buildLaunchForm(res.entry, res.settings ?? undefined))
    setEnv(NO_ENV_CHANGES)
    toast.success(res.entry.restart_required ? t("agent.savedRestart") : t("common.saved"))
  }

  const reset = async () => {
    setConfirmReset(false)
    const res = await update({ reset: true, existing_env_keys: savedEnvKeys })
    if (!res) return
    setForm(buildLaunchForm(res.entry, res.settings ?? undefined))
    setEnv(NO_ENV_CHANGES)
    toast.success(t("common.saved"))
  }

  const remove = async () => {
    if (!tunnelManager || !device) return
    setRemoving(true)
    try {
      await tunnelManager.removeAgent(device, agent.id, (entry?.busy ?? 0) > 0)
      toast.success(t("agent.removed", { agent: name }))
      onRemoved()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
      setRemoving(false)
      setConfirmRemove(false)
    }
  }

  const restart = async () => {
    if (!tunnelManager || !device) return
    setRestarting(true)
    try {
      const next = await tunnelManager.restartAgent(device, agent.id)
      onEntry(next)
      const inspection = inspectAgentRestartResult(next)
      if (!inspection.ok) {
        toast.error(
          inspection.error
            ? t("agent.restartFailedBecause", { error: inspection.error })
            : t("agent.restartFailed")
        )
      } else {
        toast.success(t("agent.restarted"))
      }
      onStopped()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setRestarting(false)
    }
  }

  const signOut = async () => {
    if (!tunnelManager || !device) return
    setSigningOut(true)
    try {
      await tunnelManager.signOutAgent(device, agent.id)
      setConfirmSignOut(false)
      subscriptionUsageCache.invalidate(tunnelManager, device.id, agent.id)
      setAuthRetryNonce((n) => n + 1)
      toast.success(t("agent.signedOut", { agent: name }))
      void tunnelManager
        .listAgents(device)
        .then((res) => {
          const updated = res.agents.find((item) => item.id === agent.id)
          if (updated) onEntry(updated)
        })
        .catch(() => undefined)
      onStopped()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setSigningOut(false)
    }
  }

  const signInMethods = entry?.sign_in ?? []
  const allowedSignInMethods = filterAllowedSignInMethods(signInMethods, hideModelCredentials)
  const supportsModelGateway =
    !hideModelCredentials &&
    (Boolean(entry?.capabilities?.supports_config) ||
      isNativeConfigurableAgent(agent.id) ||
      Boolean(entry?.cc_switch))
  const hasDeclarativeSettings = Boolean(loadedSettings?.settings_schema && loadedSettings.settings_schema.length > 0)
  const hasDeclarativeAddon =
    loadedSettings?.addon_status !== undefined || Boolean(loadedSettings?.actions && loadedSettings.actions.length > 0)
  const hasDeclarativeFacets = hasDeclarativeSettings || hasDeclarativeAddon
  const schemaHasAutoTitle = Boolean(loadedSettings?.settings_schema?.some((f) => f.key === "auto_title"))
  const devicePlatform = normalizeDevicePlatform(deviceInfoCache.get(tunnelManager, device?.id).status?.platform)
  const canSignIn = canShowAgentSignIn({
    signInMethods,
    canSignInFromAuthStatus: authStatus?.can_sign_in,
    supportsModelGateway,
    hideModelCredentials,
  })
  const canSignOut = Boolean(authStatus?.can_sign_out && authStatus.status === "authenticated")
  const authHint =
    authError && !authStatus
      ? t("agent.authLoadFailed")
      : authStatus?.status === "authenticated"
        ? authStatus.account_label
          ? t("agent.authSignedInAs", { account: authStatus.account_label })
          : t("agent.authSignedIn")
        : authStatus?.status === "unauthenticated"
          ? t("agent.authSignedOut")
          : !loadingAuth && !canSignIn
            ? t(hideModelCredentials ? "agent.authExternalRestricted" : "agent.authExternal")
            : undefined

  const sections: SplitSection<AgentSection>[] = [
    { id: "general", label: t("settings.nav.general"), Icon: SlidersHorizontalIcon },
    ...(!hideModelCredentials && (supportsModelGateway || entry?.usage)
      ? [{ id: "models" as const, label: entry?.usage ? t("agent.models") : t("models.providers"), Icon: LayersIcon }]
      : []),
    ...(managed && entry ? [{ id: "launch" as const, label: t("agent.launch"), Icon: SquareTerminalIcon }] : []),
  ]
  const shown = (sections.find((s) => s.id === section) ?? sections[0]).id
  const formSection = shown === "launch" || (shown === "general" && entry?.custom === true)

  const subtitleParts = [
    entry?.version ? `v${entry.version}` : null,
    entry?.protocol ? entry.protocol.toUpperCase() : null,
    entry?.custom ? t("agent.custom") : null,
    customized ? t("agent.customized") : null,
  ].filter(Boolean)

  const processLabel = !entry
    ? t("common.loading")
    : entry.status === "starting"
      ? t("device.agentStarting")
      : entry.sleeping
        ? t("device.agentSleeping")
        : entry.status === "error"
          ? t("agent.statusError")
          : entry.running > 0
            ? t("device.agentRunning")
            : t("agent.notRunning")
  const processHint = entry?.status === "error" && entry.last_error ? entry.last_error : undefined

  return (
    <>
      <SplitDialog
        open={open}
        onOpenChange={handleDialogOpenChange}
        title={name}
        heading={
          <span className="flex min-w-0 items-center gap-3">
            <AgentIcon
              agent={agent.id}
              name={name}
              iconHash={entry?.icon_hash}
              deviceId={device?.id}
              className="size-6 shrink-0"
            />
            <span className="min-w-0">
              <span className="block truncate">{name}</span>
              {subtitleParts.length > 0 && (
                <span className="block truncate text-xs font-normal text-muted-foreground">
                  {subtitleParts.join(" · ")}
                </span>
              )}
            </span>
          </span>
        }
        description={t("agent.dialogDesc", { agent: name })}
        sections={sections}
        section={section}
        onSection={setSection}
        footer={
          managed && (formSection || dirty) ? (
            <div className="flex items-center justify-end gap-2">
              {dirty && <span className="mr-auto text-xs text-muted-foreground">{t("agent.unsaved")}</span>}
              <Button size="sm" disabled={!dirty || saving || !online} onClick={() => void save()}>
                {saving && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("common.save")}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-6">
          {entry?.restart_required && entry.enabled && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-warning/10 px-4 py-3 text-sm">
              <div className="flex min-w-0 items-center gap-2.5">
                <AlertTriangleIcon className="size-4 shrink-0 text-warning" />
                <p className="font-medium text-foreground">{t("agent.restartRequiredTitle")}</p>
              </div>
              <Button size="sm" variant="outline" disabled={!online || restarting} onClick={() => void restart()}>
                {restarting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <RotateCwIcon className="size-3.5" />}
                {t("agent.restartNow")}
              </Button>
            </div>
          )}

          {shown === "general" && (
            <>
              {!managed && <p className="text-sm text-muted-foreground">{t("agent.unmanaged")}</p>}
              {managed && (
                <Group>
                  <Card>
                    {entry?.custom && (
                      <div className="space-y-1.5 py-3">
                        <label className="text-sm text-foreground" htmlFor="agent-name">
                          {t("addAgent.name")}
                        </label>
                        <Input
                          id="agent-name"
                          value={form.name}
                          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                          maxLength={80}
                          autoComplete="off"
                        />
                      </div>
                    )}
                    <Row label={t("agent.enabled")}>
                      <Switch
                        checked={entry?.enabled ?? true}
                        disabled={!entry || !online}
                        onCheckedChange={(v) => void update({ enabled: Boolean(v) })}
                        aria-label={t("agent.enabled")}
                      />
                    </Row>
                    {typeof autoTitle === "boolean" && !schemaHasAutoTitle && (
                      <Row label={t("agent.autoTitle")} hint={t("agent.autoTitleHint")}>
                        <Switch
                          checked={autoTitle}
                          disabled={!online || pendingAutoTitle !== null}
                          onCheckedChange={(enabled) => void saveAutoTitle(enabled)}
                          aria-label={t("agent.autoTitle")}
                        />
                      </Row>
                    )}
                  </Card>
                </Group>
              )}
              <Group title={managed ? t("agent.running") : undefined}>
                <Card>
                  {managed && (
                    <div className="py-3">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <p className={entry?.status === "error" ? "text-sm font-medium text-destructive" : "text-sm text-foreground"}>
                            {processLabel}
                          </p>
                          {processHint && (
                            <p className="mt-0.5 text-xs break-words text-destructive/90">{processHint}</p>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!entry || !entry.enabled || restarting || updatingAgentPkg || !online}
                          onClick={() => void restart()}
                        >
                          {restarting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <RotateCwIcon className="size-3.5" />}
                          {t("agent.restartNow")}
                        </Button>
                      </div>
                    </div>
                  )}
                  {managed && entry && !entry.custom && (
                    <div className="py-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-foreground">{t("agent.versionRow")}</p>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {checkingAgentUpdate
                              ? t("agent.updateChecking")
                              : agentUpdateInfo?.status === "update_available" && agentUpdateInfo.latest_version
                                ? agentUpdateInfo.current_version
                                  ? t("agent.updateAvailable", {
                                      current: agentUpdateInfo.current_version,
                                      latest: agentUpdateInfo.latest_version,
                                    })
                                  : t("agent.updateAvailableSimple", { latest: agentUpdateInfo.latest_version })
                                : agentUpdateInfo?.status === "up_to_date" && (agentUpdateInfo.current_version || entry.version)
                                  ? t("agent.updateUpToDate", {
                                      current: agentUpdateInfo.current_version ?? entry.version ?? "",
                                    })
                                  : agentUpdateInfo?.status === "error"
                                    ? t("agent.updateCheckFailed", {
                                        current: agentUpdateInfo.current_version ?? entry.version ?? "?",
                                      })
                                    : entry.version
                                      ? `v${entry.version}`
                                      : t("agent.versionUnknown")}
                          </p>
                          <AgentUpdateGuidance info={agentUpdateInfo} className="mt-0.5" />
                        </div>
                        {agentUpdateInfo?.supported !== false && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {agentUpdateInfo?.update_available && agentUpdateInfo.can_update ? (
                              <>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  disabled={!online || checkingAgentUpdate || updatingAgentPkg}
                                  onClick={handleCheckAgentUpdate}
                                  aria-label={t("agent.updateCheckAction")}
                                  title={t("agent.updateCheckAction")}
                                  className="text-muted-foreground hover:text-foreground"
                                >
                                  <RefreshCwIcon className={checkingAgentUpdate ? "size-3.5 animate-spin" : "size-3.5"} />
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={!online || updatingAgentPkg || restarting}
                                  onClick={() => void handleOneClickUpdate()}
                                >
                                  {updatingAgentPkg ? (
                                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                                  ) : (
                                    <ArrowUpCircleIcon className="size-3.5" />
                                  )}
                                  {updatingAgentPkg ? t("agent.updating") : t("agent.updateNow")}
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!online || checkingAgentUpdate || updatingAgentPkg}
                                onClick={handleCheckAgentUpdate}
                              >
                                {checkingAgentUpdate ? (
                                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                                ) : (
                                  <RefreshCwIcon className="size-3.5" />
                                )}
                                {t("agent.updateCheckAction")}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      {lastUpdateResult && lastUpdateFeedback && lastUpdateFeedback.level !== "success" && (
                        <div className="mt-2.5 space-y-2 border-t border-border pt-2.5">
                          <p
                            className={
                              lastUpdateFeedback.level === "error"
                                ? "text-xs text-destructive"
                                : "text-xs text-warning"
                            }
                          >
                            {lastUpdateFeedback.message}
                          </p>
                          {lastUpdateResult.output && (
                            <div className="space-y-1.5">
                              <button
                                type="button"
                                onClick={() => setShowUpdateLog((v) => !v)}
                                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                              >
                                {showUpdateLog ? (
                                  <ChevronDownIcon className="size-3.5" />
                                ) : (
                                  <ChevronRightIcon className="size-3.5" />
                                )}
                                {showUpdateLog ? t("agent.updateHideLog") : t("agent.updateShowLog")}
                              </button>
                              {showUpdateLog && (
                                <pre className="max-h-40 overflow-auto rounded-lg bg-background p-2.5 font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">
                                  {lastUpdateResult.output}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  <Row label={t("agentSignIn.row")} hint={authHint}>
                    {loadingAuth && !authStatus && signInMethods.length === 0 ? (
                      <Skeleton className="h-7 w-16 rounded-full bg-foreground/10" />
                    ) : (
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {authError && !authStatus && (
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={!online}
                            onClick={() => {
                              setAuthError(null)
                              setAuthRetryNonce((n) => n + 1)
                            }}
                          >
                            {t("wb.retry")}
                          </Button>
                        )}
                        {canSignOut && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            disabled={!online || signingOut}
                            onClick={() => setConfirmSignOut(true)}
                          >
                            {signingOut && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                            {t("agent.signOut")}
                          </Button>
                        )}
                        {canSignIn && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!online}
                            onClick={() =>
                              setSignIn({
                                id: agent.id,
                                name,
                                methods: allowedSignInMethods,
                                supportsCredentials: supportsModelGateway,
                                programName: entry?.program ?? entry?.command ?? null,
                              })
                            }
                          >
                            {t("agentSignIn.action")}
                          </Button>
                        )}
                      </div>
                    )}
                  </Row>
                  {entry?.website && (
                    <Row label={t("agent.docs")}>
                      <Button variant="outline" size="sm" onClick={() => openExternalUrl(entry.website!)}>
                        <ExternalLinkIcon className="size-3.5" />
                        {t("agent.docs")}
                      </Button>
                    </Row>
                  )}
                </Card>
              </Group>
              {managed && entry && (
                <Group
                  title={t("agent.proxyTitle")}
                  description={
                    <>
                      {t("agent.proxyDesc")}
                      <HelpLearnMoreLink
                        href="/help/proxies#why-isolated"
                        onNavigate={() => onOpenChange(false)}
                      />
                    </>
                  }
                >
                  {loadingSettings && !loadedSettings ? (
                    <Card>
                      <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                        <span className="sr-only">{t("common.loading")}</span>
                        <Skeleton className="h-4 w-28 rounded-full bg-foreground/10" />
                        <Skeleton className="h-7 w-44 rounded-full bg-foreground/10" />
                      </div>
                    </Card>
                  ) : (
                    <ProxyConfigCard
                      idPrefix={`agent-${agent.id}`}
                      mode={proxyMode}
                      url={proxyUrl}
                      noProxy={proxyNoProxy}
                      disabled={!online}
                      saving={savingProxy}
                      dirty={proxyCustomDirty}
                      error={proxyError}
                      modeHint={
                        proxyMode === "system"
                          ? t("proxy.agentHintSystem")
                          : proxyMode === "direct"
                            ? t("proxy.agentHintDirect")
                            : t("proxy.agentHintCustom")
                      }
                      onModeChange={handleAgentProxyModeChange}
                      onUrlChange={(nextUrl) => {
                        setProxyUrl(nextUrl)
                        if (proxyError) setProxyError(null)
                      }}
                      onNoProxyChange={setProxyNoProxy}
                      onSaveCustom={handleSaveAgentCustomProxy}
                    />
                  )}
                </Group>
              )}
              {managed && entry && hasDeclarativeFacets && (
                <AgentPluginFacetsPanel
                  agentId={agent.id}
                  device={device}
                  tunnelManager={tunnelManager}
                  online={online}
                  platform={devicePlatform}
                  settingsSchema={loadedSettings?.settings_schema}
                  settingsValues={loadedSettings?.settings_values}
                  configuredSecretKeys={loadedSettings?.configured_secret_keys}
                  actions={loadedSettings?.actions}
                  addonStatus={loadedSettings?.addon_status}
                  onSaveSettings={async (patch) => {
                    const res = await update({ settings: patch })
                    if (!res) return null
                    return { restartRequired: Boolean(res.entry.restart_required) }
                  }}
                  onRefreshStatus={async () => {
                    if (!tunnelManager || !device) return
                    const fresh = await tunnelManager.getAgentSettings(device, agent.id).catch(() => null)
                    if (fresh) setLoadedSettings(fresh)
                  }}
                  onAddonStatusChange={(nextStatus) =>
                    setLoadedSettings((prev) => (prev ? { ...prev, addon_status: nextStatus } : prev))
                  }
                />
              )}
              {managed && entry && !hasDeclarativeFacets && !loadingSettings && (agent.id === "antigravity" || agent.id === "codex") && (
                <AgentDesktopIntegrationCard
                  agentId={agent.id}
                  tunnelManager={tunnelManager}
                  device={device}
                  online={online}
                  entry={entry}
                  onUpdate={update}
                />
              )}
              {managed && entry && !hasDeclarativeFacets && !loadingSettings && agent.id === "antigravity" && (
                <Group
                  title={t("agent.agyStorageDir")}
                  description={t("agent.agyStorageDirDesc")}
                >
                  <Card>
                    {loadingSettings && !loadedSettings && entry.agy_app_data_dir === undefined ? (
                      <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                        <span className="sr-only">{t("common.loading")}</span>
                        <Skeleton className="h-4 w-36 rounded-full bg-foreground/10" />
                        <Skeleton className="h-8 w-32 rounded-full bg-foreground/10" />
                      </div>
                    ) : (
                      <Row
                        label={t("agent.agyStorageDirLabel")}
                        hint={
                          effectiveAgyStorageDir === "antigravity"
                            ? t("agent.agyStorageDirDesktopHint")
                            : t("agent.agyStorageDirCliHint")
                        }
                      >
                        <DropdownSelect
                          value={effectiveAgyStorageDir}
                          options={[
                            { value: "antigravity-cli", label: t("agent.agyStorageDirCli") },
                            { value: "antigravity", label: t("agent.agyStorageDirDesktop") },
                          ]}
                          disabled={!online || savingAgyStorageDir}
                          onChange={(val) => void saveAgyStorageDir(val)}
                          label={t("agent.agyStorageDirLabel")}
                          align="end"
                        />
                      </Row>
                    )}
                  </Card>
                </Group>
              )}
              {managed && entry && (
                <Group
                  title={t("agent.scratchDirs")}
                  description={t("agent.scratchDirsHint")}
                  action={
                    scratchCustomized && (
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-muted-foreground"
                        disabled={!online || savingScratch}
                        onClick={() => void saveScratchDirs(null)}
                      >
                        {t("agent.reset")}
                      </Button>
                    )
                  }
                >
                  <Card>
                    {loadingSettings && !loadedSettings && entry.scratch_dirs === undefined ? (
                      <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                        <span className="sr-only">{t("common.loading")}</span>
                        <Skeleton className="h-4 w-44 rounded-full bg-foreground/10" />
                        <Skeleton className="size-4 rounded-full bg-foreground/10" />
                      </div>
                    ) : effectiveScratchDirs.length === 0 ? (
                      <p className="py-2.5 text-xs text-muted-foreground">{t("agent.scratchDirsEmpty")}</p>
                    ) : (
                      effectiveScratchDirs.map((dir) => (
                        <div key={dir} className="flex items-center justify-between gap-3 py-2.5">
                          <span className="flex min-w-0 items-center gap-2.5">
                            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                            <code className="min-w-0 truncate font-mono text-xs text-foreground" title={dir}>
                              {tildePath(dir)}
                            </code>
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("agent.scratchDirsRemove", { path: tildePath(dir) })}
                            disabled={!online || savingScratch}
                            onClick={() => void saveScratchDirs(effectiveScratchDirs.filter((d) => d !== dir))}
                          >
                            <Trash2Icon className="size-3.5 text-muted-foreground" />
                          </Button>
                        </div>
                      ))
                    )}
                    <div className="flex flex-wrap items-center gap-2 py-2.5">
                      <Input
                        value={newScratchDir}
                        onChange={(e) => setNewScratchDir(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return
                          if (e.key === "Enter") {
                            e.preventDefault()
                            void addScratchDir(newScratchDir)
                          }
                        }}
                        placeholder={t("agent.scratchDirsPlaceholder")}
                        aria-label={t("agent.scratchDirs")}
                        disabled={!online || savingScratch}
                        className="h-8 min-w-44 flex-1 font-mono text-sm"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!online || savingScratch}
                        onClick={() => setBrowseScratchOpen(true)}
                      >
                        <FolderIcon className="size-3.5" />
                        {t("newConv.browse")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!online || savingScratch || !newScratchDir.trim()}
                        onClick={() => void addScratchDir(newScratchDir)}
                      >
                        {t("agent.envAdd")}
                      </Button>
                    </div>
                  </Card>
                </Group>
              )}
              {entry?.custom && (
                <Group>
                  <Card>
                    <Row label={t("agent.remove")} hint={t("agent.removeHint")}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        disabled={!online || removing}
                        onClick={() => setConfirmRemove(true)}
                      >
                        {t("agent.remove")}
                      </Button>
                    </Row>
                  </Card>
                </Group>
              )}
            </>
          )}

          {!hideModelCredentials && shown === "models" && entry && (
            <AgentModels
              tunnelManager={tunnelManager}
              device={device}
              agentId={agent.id}
              name={name}
              entry={entry}
              online={online}
              onProviderSwitched={(providerId) => {
                setAuthRetryNonce((n) => n + 1)
                onEntry({
                  ...entry,
                  provider_id: providerId,
                  ...(entry.cc_switch
                    ? {
                        cc_switch: {
                          ...entry.cc_switch,
                          ...(providerId ? { provider: { id: providerId } } : { provider: undefined }),
                        },
                      }
                    : {}),
                })
                onStopped()
              }}
              onSignIn={
                canSignIn
                  ? () =>
                      setSignIn({
                        id: agent.id,
                        name,
                        methods: signInMethods,
                        supportsCredentials: supportsModelGateway,
                        programName: entry?.program ?? entry?.command ?? null,
                      })
                  : undefined
              }
            />
          )}

          {shown === "launch" && entry && (
            <Group
              action={
                launchCustomized && (
                  <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={!online || saving} onClick={() => setConfirmReset(true)}>
                    {t("agent.reset")}
                  </Button>
                )
              }
            >
              <Card>
                {loadingSettings && !loadedSettings ? (
                  <div role="status" aria-busy="true" className="divide-y divide-border">
                    <span className="sr-only">{t("common.loading")}</span>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-24 rounded-full bg-foreground/10" />
                      <Skeleton className="h-9 w-full rounded-full bg-foreground/10" />
                    </div>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-16 rounded-full bg-foreground/10" />
                      <Skeleton className="h-9 w-full rounded-full bg-foreground/10" />
                    </div>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-20 rounded-full bg-foreground/10" />
                      <Skeleton className="h-8 w-3/4 rounded-full bg-foreground/10" />
                    </div>
                  </div>
                ) : settingsError && !loadedSettings ? (
                  <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                    <span className="min-w-0 flex-1 break-words text-destructive">
                      {t("agent.settingsLoadFailed", { error: settingsError })}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!online}
                      onClick={() => {
                        setSettingsError(null)
                        setSettingsRetryNonce((n) => n + 1)
                      }}
                    >
                      {t("wb.retry")}
                    </Button>
                  </div>
                ) : (
                  <>
                    {entry.builtin && entry.program && (
                      <Row label={t("agent.detectedProgram")}>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <code className="max-w-xs truncate font-mono text-xs text-muted-foreground" title={entry.program}>
                            {entry.program}
                          </code>
                          <CopyButton
                            value={entry.program}
                            copyLabel={t("common.copy")}
                            copyFailedLabel={t("common.copyFailed")}
                          />
                        </div>
                      </Row>
                    )}
                    <div className="space-y-1.5 py-3">
                      <label className="text-sm text-foreground" htmlFor="agent-command">
                        {entry.custom ? t("agent.command") : t("agent.commandOverride")}
                      </label>
                      <Input
                        id="agent-command"
                        value={form.commandOverride}
                        onChange={(e) => setForm((f) => ({ ...f, commandOverride: e.target.value }))}
                        placeholder={entry.custom ? undefined : t("agent.commandOverridePlaceholder")}
                        className="font-mono text-sm"
                        spellCheck={false}
                      />
                    </div>
                    {supportsArgs && (
                      <div className="space-y-1.5 py-3">
                        <label className="text-sm text-foreground" htmlFor="agent-args">
                          {entry.custom || baseArgs.length === 0 ? t("agent.args") : t("agent.extraArgs")}
                        </label>
                        <Input
                          id="agent-args"
                          value={form.args}
                          onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))}
                          placeholder={!entry.custom && baseArgs.length > 0 ? t("agent.extraArgsPlaceholder") : undefined}
                          className="font-mono text-sm"
                          spellCheck={false}
                        />
                        {!entry.custom && baseArgs.length > 0 && (
                          <p className="font-mono text-xs text-muted-foreground">
                            {t("agent.extraArgsHint", { base: joinArgs(baseArgs) })}
                          </p>
                        )}
                      </div>
                    )}
                    {!hideModelCredentials && (
                      <EnvEditor saved={savedEnvKeys} draft={env} onDraft={setEnv} />
                    )}
                  </>
                )}
              </Card>
            </Group>
          )}
        </div>
      </SplitDialog>

      <FolderPickerDialog
        open={browseScratchOpen}
        onOpenChange={setBrowseScratchOpen}
        tunnelManager={tunnelManager}
        device={device}
        onPick={(pickedPath) => void addScratchDir(pickedPath)}
      />
      <AgentSignInDialog
        target={signIn}
        onClose={() => setSignIn(null)}
        tunnelManager={tunnelManager}
        device={device}
        onSignedIn={() => {
          if (!tunnelManager || !device) return
          subscriptionUsageCache.invalidate(tunnelManager, device.id, agent.id)
          setAuthRetryNonce((n) => n + 1)
          void tunnelManager
            .listAgents(device)
            .then((res) => {
              const updated = res.agents.find((item) => item.id === agent.id)
              if (updated) onEntry(updated)
            })
            .catch(() => undefined)
        }}
      />
      <ConfirmDialog
        open={confirmSignOut}
        onOpenChange={(next) => {
          if (!next && !signingOut) setConfirmSignOut(false)
        }}
        title={t("agent.signOutTitle", { agent: name })}
        description={t("agent.signOutDesc", { agent: name })}
        confirmLabel={t("agent.signOut")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={signingOut}
        onConfirm={() => void signOut()}
      />
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("agent.removeTitle", { agent: name })}
        description={(entry?.busy ?? 0) > 0 ? t("agent.removeBusyDesc", { count: entry?.busy ?? 0 }) : t("agent.removeDesc")}
        confirmLabel={t("agent.remove")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={removing}
        onConfirm={() => void remove()}
      />
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title={t("agent.resetTitle", { agent: name })}
        description={t("agent.resetDesc")}
        confirmLabel={t("agent.reset")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => void reset()}
      />
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t("agent.unsavedDiscardTitle")}
        description={t("agent.unsavedDiscardDesc")}
        confirmLabel={t("agent.unsavedDiscardAction")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={() => {
          setConfirmDiscard(false)
          onOpenChange(false)
        }}
      />
    </>
  )
}
