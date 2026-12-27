"use client"

// The agents of a device (a section of its page). The ones that can be used come first, by name: a switch, start or
// stop, settings. The ones the Connector knows that are not installed are apart from them, folded into one line until
// it is opened (or nothing is installed yet): each opens its install dialog, and one being installed stays in sight.
// "+" adds an agent of one's own.
import { useCallback, useEffect, useRef, useState } from "react"
import { AlertTriangleIcon, ArrowRightIcon, ArrowUpCircleIcon, ChevronRightIcon, LoaderCircleIcon, PlusIcon, RefreshCwIcon, RotateCwIcon, SettingsIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { AddAgentDialog } from "@/components/workbench/add-agent-dialog"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { AgentInstallDialog } from "@/components/workbench/agent-install-dialog"
import { AgentSettingsDialog } from "@/components/workbench/agent-settings-dialog"
import { AgentSignInDialog, type SignInTarget } from "@/components/workbench/agent-sign-in-dialog"
import { InstallProgressBar, installStageLabelKey } from "@/components/workbench/install-progress-bar"
import { SectionLabel } from "@/components/workbench/section-label"
import { Skeleton } from "@/components/ui/skeleton"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  canShowAgentSignIn,
  filterAllowedSignInMethods,
  useModelCredentialsRestricted,
} from "@/lib/mobile-embed/policy"
import { openContextMenu } from "@/lib/platform/context-menu"
import { isNativeConfigurableAgent } from "@/lib/providers/vendor-models"
import type { AgentAuthStatus, AgentEntry, AgentUpdateInfo, DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { isInstalling, splitAgents, type ListedAgent } from "@/lib/workbench/agents"
import {
  getTrackedAgentInstall,
  useAnyTrackedAgentInstall,
  useTrackedAgentInstall,
} from "@/lib/workbench/agent-install-tracker"
import {
  agentUpdatesStore,
  isAgentUpdatesCheckDue,
  useDeviceAgentUpdates,
} from "@/lib/workbench/agent-updates"
import {
  describeAgentUpdateFeedback,
  inspectAgentRestartResult,
  summarizeUpdateFailure,
  updateManagedByMessageKey,
} from "@/lib/workbench/agent-update-feedback"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import type { DeviceAgentsState } from "@/lib/workbench/use-device-agents"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** Marks shown on the folded line, as a glimpse of what is in it. */
const PREVIEW_ICONS = 10

export function DeviceAgents({
  tunnelManager,
  device,
  online,
  state,
  agents,
  loading,
  error,
  showErrorRetry = true,
  refreshing,
  readOnly = false,
  defaultUnfolded = false,
  hideSectionHeader = false,
  onRefresh,
  onOpenTerminal,
  onOpenPlugins,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  state: DeviceAgentsState
  /** The device's agents with what the page knows of them, in any order. */
  agents: ListedAgent[]
  loading: boolean
  /** Non-null when loading agents or connecting to the device failed. */
  error?: string | null
  /** Hide the inline retry button when a page-level banner already exposes one. */
  showErrorRetry?: boolean
  refreshing: boolean
  /** Collaborator read-only mode: hides install, add, toggle, restart, and settings controls. */
  readOnly?: boolean
  /** Expand the uninstalled agents list immediately (e.g. inside Onboarding's "More agents" modal). */
  defaultUnfolded?: boolean
  /** Omit the outer "Agents" SectionLabel when hosted inside a titled modal header. */
  hideSectionHeader?: boolean
  onRefresh: () => void
  onOpenTerminal?: () => void
  onOpenPlugins?: () => void
}) {
  const { t } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const [unfolded, setUnfolded] = useState<boolean | null>(defaultUnfolded ? true : null)
  const [settings, setSettings] = useState<{ id: string; name: string } | null>(null)
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null)
  const [installId, setInstallId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [restarting, setRestarting] = useState<string | null>(null)
  const [exitingSafeMode, setExitingSafeMode] = useState(false)
  const [authByAgentId, setAuthByAgentId] = useState<Record<string, AgentAuthStatus>>({})
  const [authRefreshNonce, setAuthRefreshNonce] = useState(0)
  const authProbedKeyRef = useRef<string>("")

  const { usable, more } = splitAgents(agents)
  const open = unfolded ?? usable.length === 0
  const anyTrackedInstall = useAnyTrackedAgentInstall(device?.id)
  const shownMore = open
    ? more
    : more.filter(
        (a) =>
          isInstalling(a.entry?.install?.job) ||
          (anyTrackedInstall && getTrackedAgentInstall(device?.id, a.id) !== null)
      )
  const updatesSnap = useDeviceAgentUpdates(device?.id)
  const installedIdsKey = usable
    .filter((a) => a.installed && !a.entry?.missing)
    .map((a) => a.id)
    .join(",")

  // Silent background agent update check (6-hour TTL matching Connector cache, re-checks on long-lived tabs).
  useEffect(() => {
    if (!online || loading || readOnly || !state.managed || !tunnelManager || !device) return
    if (usable.length === 0) return
    if (!isAgentUpdatesCheckDue(updatesSnap)) return
    void agentUpdatesStore.checkDevice(tunnelManager, device)
  }, [device, loading, online, readOnly, state.managed, tunnelManager, updatesSnap, usable.length])

  // On-demand auth status probe for installed agents on the Device Agents page (the sole place unauthenticated status appears).
  useEffect(() => {
    if (!online || loading || readOnly || !state.managed || !tunnelManager || !device || !installedIdsKey) return
    const runKey = `${device.id}|${installedIdsKey}|${authRefreshNonce}`
    if (authProbedKeyRef.current === runKey) return
    authProbedKeyRef.current = runKey

    const ids = installedIdsKey.split(",").filter(Boolean)
    const abort = new AbortController()
    let cursor = 0
    const worker = async () => {
      while (!abort.signal.aborted) {
        const idx = cursor
        cursor += 1
        if (idx >= ids.length) break
        const id = ids[idx]!
        try {
          const res = await tunnelManager.getAgentAuthStatus(device, id)
          if (!abort.signal.aborted) {
            setAuthByAgentId((prev) => ({ ...prev, [id]: res }))
          }
        } catch {
          // Older Connector without auth_status stays gracefully silent.
        }
      }
    }
    const concurrency = Math.min(4, ids.length)
    void Promise.all(Array.from({ length: concurrency }, () => worker()))
    return () => {
      abort.abort()
    }
  }, [authRefreshNonce, device, installedIdsKey, loading, online, readOnly, state.managed, tunnelManager])

  const refreshSingleAgentAuth = useCallback(
    (id: string) => {
      if (!tunnelManager || !device || !online) return
      void tunnelManager
        .getAgentAuthStatus(device, id)
        .then((res) => setAuthByAgentId((prev) => ({ ...prev, [id]: res })))
        .catch(() => undefined)
    },
    [device, online, tunnelManager]
  )

  const handleRefresh = () => {
    onRefresh()
    setAuthRefreshNonce((n) => n + 1)
    if (online && !readOnly && state.managed && tunnelManager && device) {
      void agentUpdatesStore.checkDevice(tunnelManager, device, { force: true })
    }
  }

  const runOneClickUpdate = async (id: string, agentName: string) => {
    if (!tunnelManager || !device) return
    try {
      const { result, entry: updated } = await agentUpdatesStore.runUpdate(tunnelManager, device, id)
      if (updated) state.put(updated)
      const feedback = describeAgentUpdateFeedback(result, agentName, t, summarizeUpdateFailure(result))
      if (feedback.level === "success") {
        toast.success(feedback.message)
      } else if (feedback.level === "warning") {
        toast.warning(feedback.message)
      } else {
        toast.error(feedback.message)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const toggle = async (id: string, enabled: boolean) => {
    if (!tunnelManager || !device) return
    const before = state.entryOf(id)
    // The switch answers at once; the Connector starts (or stops) in the background and reports the rest.
    if (before) {
      state.put({
        ...before,
        enabled,
        status: enabled ? "starting" : "disabled",
        sleeping: false,
        restart_required: false,
        last_error: null,
        running: enabled ? before.running : 0,
      })
    }
    try {
      state.put(await tunnelManager.updateAgent(device, { id, enabled }))
      void deviceInfoCache.load(tunnelManager, device, true)
    } catch (err) {
      if (before) state.put(before)
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const restart = async (id: string) => {
    if (!tunnelManager || !device) return
    setRestarting(id)
    try {
      const next = await tunnelManager.restartAgent(device, id)
      state.put(next)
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
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setRestarting(null)
    }
  }

  const handleExitSafeMode = async () => {
    if (!tunnelManager || !device) return
    setExitingSafeMode(true)
    try {
      await tunnelManager.exitSafeMode(device)
      toast.success(t("plugins.safeModeExited"))
      await state.load()
      onRefresh()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setExitingSafeMode(false)
    }
  }

  return (
    <section>
      {state.pluginHost?.safe_mode && !readOnly && (
        <div
          role="alert"
          data-slot="plugin-safe-mode-banner"
          className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-warning/10 px-4 py-3 text-sm"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-foreground">{t("plugins.safeModeBannerTitle")}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("plugins.safeModeBannerDesc")}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {onOpenPlugins && (
              <Button type="button" size="sm" variant="ghost" onClick={onOpenPlugins}>
                {t("plugins.managePlugins")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!online || exitingSafeMode}
              onClick={() => void handleExitSafeMode()}
            >
              {exitingSafeMode ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" />
              ) : (
                <RotateCwIcon className="size-3.5" />
              )}
              {exitingSafeMode ? t("plugins.exitingSafeMode") : t("plugins.exitSafeModeShort")}
            </Button>
          </div>
        </div>
      )}
      {!hideSectionHeader && (
        <SectionLabel
          action={
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                disabled={refreshing || !online}
                onClick={handleRefresh}
                className="text-muted-foreground hover:text-foreground"
              >
                <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
                {t("common.refresh")}
              </Button>
              {state.managed && !readOnly && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={!online || Boolean(error)}
                  onClick={() => setAdding(true)}
                  aria-label={t("addAgent.title")}
                  title={t("addAgent.title")}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <PlusIcon className="size-4" />
                </Button>
              )}
            </div>
          }
        >
          {t("device.agents")}
        </SectionLabel>
      )}

      {!online ? (
        <p className="px-2 py-2 text-sm text-muted-foreground">{t("newConv.offline")}</p>
      ) : loading ? (
        <AgentListSkeleton />
      ) : error && usable.length === 0 && more.length === 0 ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-3.5 py-2.5 text-sm">
          <span className="min-w-0 flex-1 text-muted-foreground">{t("devices.agentsLoadFailed")}</span>
          {showErrorRetry && (
            <Button type="button" variant="outline" size="xs" disabled={refreshing} onClick={onRefresh}>
              <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
              {t("wb.retry")}
            </Button>
          )}
        </div>
      ) : usable.length === 0 ? (
        <p className="px-2 py-2 text-sm text-muted-foreground">{more.length > 0 ? t("device.noInstalledAgents") : t("newConv.noAgents")}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {usable.map((a) => (
            <UsableAgent
              key={a.id}
              deviceId={device?.id}
              agent={a}
              online={online}
              restarting={restarting === a.id}
              authStatus={authByAgentId[a.id] ?? null}
              updateInfo={updatesSnap.updates[a.id] ?? null}
              updating={Boolean(updatesSnap.updatingAgentIds[a.id])}
              readOnly={readOnly}
              hideModelCredentials={hideModelCredentials}
              onOpen={() => {
                if (readOnly) return
                if (a.entry?.missing) setInstallId(a.id)
                else setSettings({ id: a.id, name: a.name })
              }}
              onConfigureAuth={() => {
                if (readOnly) return
                setSignInTarget({
                  id: a.id,
                  name: a.name,
                  methods: filterAllowedSignInMethods(a.entry?.sign_in ?? [], hideModelCredentials),
                  supportsCredentials: hideModelCredentials
                    ? false
                    : isNativeConfigurableAgent(a.id) || Boolean(a.entry?.cc_switch),
                  programName: a.entry?.program ?? a.entry?.command ?? null,
                })
              }}
              onSettings={() => {
                if (!readOnly) setSettings({ id: a.id, name: a.name })
              }}
              onRestart={() => {
                if (!readOnly) void restart(a.id)
              }}
              onUpdate={() => {
                if (!readOnly) void runOneClickUpdate(a.id, a.name)
              }}
              onToggle={(enabled) => {
                if (!readOnly) void toggle(a.id, enabled)
              }}
            />
          ))}
        </ul>
      )}

      {online && !loading && !readOnly && more.length > 0 && (
        <div className="mt-1">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setUnfolded(!open)}
            className="flex min-h-10 w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-muted-foreground transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <span className="flex size-5 shrink-0 items-center justify-center">
              <ChevronRightIcon className={cn("size-4 transition-transform", open && "rotate-90")} />
            </span>
            <span className="shrink-0 text-sm">{t("device.agentsNotInstalled", { count: more.length })}</span>
            {!open && (
              <span className="ml-auto flex h-4 min-w-0 flex-wrap items-center justify-end gap-x-3 overflow-hidden">
                {more.slice(0, PREVIEW_ICONS).map((a) => (
                  <AgentIcon
                    key={a.id}
                    agent={a.id}
                    name={a.name}
                    iconHash={a.entry?.icon_hash}
                    deviceId={device?.id}
                    className="size-4"
                  />
                ))}
              </span>
            )}
          </button>
          {shownMore.length > 0 && (
            <ul className="mt-1 grid gap-2 sm:grid-cols-2">
              {shownMore.map((a) => (
                <li key={a.id}>
                  <InstallableAgent deviceId={device?.id} agent={a} onOpen={() => setInstallId(a.id)} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {settings && (
        <AgentSettingsDialog
          open
          onOpenChange={(next) => {
            if (!next) {
              const closedId = settings.id
              setSettings(null)
              refreshSingleAgentAuth(closedId)
            }
          }}
          tunnelManager={tunnelManager}
          device={device}
          agent={settings}
          entry={state.entryOf(settings.id)}
          managed={state.managed}
          onEntry={state.put}
          onStopped={() => void state.load()}
          onRemoved={() => {
            state.drop(settings.id)
            setSettings(null)
            if (tunnelManager && device) void deviceInfoCache.load(tunnelManager, device, true)
          }}
        />
      )}
      <AgentSignInDialog
        target={signInTarget}
        onClose={() => setSignInTarget(null)}
        tunnelManager={tunnelManager}
        device={device}
        onSignedIn={(agentId) => {
          refreshSingleAgentAuth(agentId)
          void state.load()
        }}
      />
      <AgentInstallDialog
        open={installId !== null}
        onOpenChange={(next) => {
          if (!next) setInstallId(null)
        }}
        tunnelManager={tunnelManager}
        device={device}
        entry={installId ? state.entryOf(installId) : null}
        onEntry={state.put}
        onSearch={state.search}
        onOpenTerminal={
          onOpenTerminal
            ? () => {
                setInstallId(null)
                onOpenTerminal()
              }
            : undefined
        }
      />
      <AddAgentDialog
        open={adding}
        onOpenChange={setAdding}
        tunnelManager={tunnelManager}
        device={device}
        onAdded={(entry: AgentEntry) => {
          state.put(entry)
          setAdding(false)
          setSettings({ id: entry.id, name: entry.name })
          if (tunnelManager && device) void deviceInfoCache.load(tunnelManager, device, true)
        }}
      />
    </section>
  )
}

/**
 * Placeholder rows shaped like the agents that will replace them, while the device is asked which ones it has.
 * The count and widths are fixed so the list does not jump between re-renders.
 */
function AgentListSkeleton() {
  const { t } = useI18n()
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">{t("newConv.loadingAgents")}</span>
      <ul className="flex flex-col" aria-hidden="true">
        {["w-20", "w-14", "w-24", "w-16"].map((width) => (
          <li key={width} className="flex min-h-13 items-center gap-3 px-2 py-2">
            <Skeleton className="size-5 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={cn("h-3.5 rounded", width)} />
              <Skeleton className="h-3 w-12 rounded" />
            </div>
            <Skeleton className="h-5 w-11 shrink-0 rounded-full" />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** An agent that is there: its state, auth badge, update pill, settings, restart and switch. */
function UsableAgent({
  deviceId,
  agent: a,
  online,
  restarting,
  authStatus,
  updateInfo,
  updating,
  readOnly = false,
  hideModelCredentials = false,
  onOpen,
  onConfigureAuth,
  onSettings,
  onRestart,
  onUpdate,
  onToggle,
}: {
  deviceId?: string
  agent: ListedAgent
  online: boolean
  restarting: boolean
  authStatus: AgentAuthStatus | null
  updateInfo: AgentUpdateInfo | null
  updating: boolean
  readOnly?: boolean
  hideModelCredentials?: boolean
  onOpen: () => void
  onConfigureAuth: () => void
  onSettings: () => void
  onRestart: () => void
  onUpdate: () => void
  onToggle: (enabled: boolean) => void
}) {
  const { t } = useI18n()
  const { entry } = a
  const status = entry?.status
  const isError = status === "error"
  const needsRestart = Boolean(entry?.restart_required && a.enabled)
  const hasUpdate = Boolean(updateInfo?.update_available && updateInfo.latest_version)
  const canOneClickUpdate = Boolean(hasUpdate && updateInfo?.can_update)
  const updateManagedHintKey = updateManagedByMessageKey(updateInfo?.update_managed_by)
  const isUnauthenticated = Boolean(!readOnly && a.installed && !entry?.missing && authStatus?.status === "unauthenticated")
  const isAuthenticated = Boolean(!readOnly && a.installed && !entry?.missing && authStatus?.status === "authenticated")
  const canOpenAuthConfig = Boolean(
    isUnauthenticated &&
      canShowAgentSignIn({
        signInMethods: entry?.sign_in,
        canSignInFromAuthStatus: authStatus?.can_sign_in,
        supportsModelGateway: isNativeConfigurableAgent(a.id) || Boolean(entry?.cc_switch),
        hideModelCredentials,
      })
  )
  const shortAuthLabel =
    authStatus?.account_label && authStatus.account_label.length <= 24 ? authStatus.account_label : null

  const meta = [
    ...(updateManagedHintKey ? [t(updateManagedHintKey)] : []),
    ...(entry?.missing
      ? [t("device.agentMissing", { program: entry.missing })]
      : !a.installed
        ? [t("device.agentNotFound", { command: entry?.command ?? "" })]
        : []),
    ...(status === "starting" ? [t("device.agentStarting")] : []),
    ...(entry?.sleeping ? [t("device.agentSleeping")] : []),
    ...(isError ? [t("device.agentError", { error: entry?.last_error ?? "" })] : []),
    ...(needsRestart ? [t("device.agentRestart")] : []),
    ...(a.count > 0 ? [t("device.agentConversations", { count: a.count })] : []),
    ...(a.running ? [t("device.agentRunning")] : []),
    ...(!a.enabled && status !== "starting" ? [t("device.agentOff")] : []),
    ...(entry?.custom ? [t("agent.custom")] : []),
    ...(!entry?.custom && entry?.customized ? [t("agent.customized")] : []),
  ].join(" · ")

  return (
    <li
      onContextMenu={
        readOnly
          ? undefined
          : (e) =>
              openContextMenu(e, [
                {
                  id: "settings",
                  label: t("contextMenu.agentSettings"),
                  icon: "settings",
                  onSelect: onSettings,
                },
                canOneClickUpdate && updateInfo?.latest_version
                  ? {
                      id: "update",
                      label: t("contextMenu.updateAgent", { version: `v${updateInfo.latest_version}` }),
                      icon: "download",
                      disabled: !online || updating || restarting,
                      onSelect: onUpdate,
                    }
                  : null,
                entry && a.installed && a.enabled
                  ? {
                      id: "restart",
                      label: t("contextMenu.restartAgent"),
                      icon: "refresh",
                      disabled: !online || restarting,
                      onSelect: onRestart,
                    }
                  : null,
                entry && a.installed
                  ? {
                      id: "toggle",
                      label: entry.enabled ? t("contextMenu.disableAgent") : t("contextMenu.enableAgent"),
                      icon: "power",
                      disabled: !online,
                      onSelect: () => onToggle(!entry.enabled),
                    }
                  : null,
              ])
      }
      className={cn(
        "group flex min-h-13 items-center gap-1 rounded-xl pr-2",
        !readOnly && "transition-colors hover:bg-surface-hover"
      )}
    >
      {readOnly ? (
        <div
          title={isError && entry?.last_error ? entry.last_error : meta || undefined}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-3 rounded-xl py-2 pl-2 text-left",
            (!a.enabled || !a.installed) && "opacity-60"
          )}
        >
          <AgentIcon agent={a.id} name={a.name} iconHash={entry?.icon_hash} deviceId={deviceId} className="size-5 text-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">{a.name}</span>
            {meta && (
              <span
                className={cn(
                  "block truncate text-xs",
                  isError ? "text-destructive" : needsRestart ? "text-warning" : "text-muted-foreground"
                )}
              >
                {meta}
              </span>
            )}
          </span>
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          title={isError && entry?.last_error ? entry.last_error : meta || undefined}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-3 rounded-xl py-2 pl-2 text-left focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
            (!a.enabled || !a.installed) && "opacity-60"
          )}
        >
          <AgentIcon agent={a.id} name={a.name} iconHash={entry?.icon_hash} deviceId={deviceId} className="size-5 text-foreground" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{a.name}</span>
              {isAuthenticated && (
                <span
                  data-slot="agent-auth-dot"
                  className="size-1.5 shrink-0 rounded-full bg-success"
                  title={
                    shortAuthLabel
                      ? t("device.agentAuthSignedInWith", { label: shortAuthLabel })
                      : t("device.agentAuthSignedIn")
                  }
                  aria-label={
                    shortAuthLabel
                      ? t("device.agentAuthSignedInWith", { label: shortAuthLabel })
                      : t("device.agentAuthSignedIn")
                  }
                />
              )}
            </span>
            {meta && (
              <span
                className={cn(
                  "block truncate text-xs",
                  isError ? "text-destructive" : needsRestart ? "text-warning" : "text-muted-foreground"
                )}
              >
                {meta}
              </span>
            )}
          </span>
        </button>
      )}
      {!readOnly && (
        <>
          <div className="flex shrink-0 items-center gap-1">
            {canOpenAuthConfig && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!online}
                onClick={onConfigureAuth}
                className="h-7 gap-1 rounded-lg px-2 text-xs font-medium text-warning hover:bg-warning/10 hover:text-warning"
              >
                <span>{t(hideModelCredentials ? "agentSignIn.action" : "device.agentAuthConfigureAction")}</span>
                <ArrowRightIcon className="size-3" aria-hidden="true" />
              </Button>
            )}
            {hasUpdate && updateInfo?.latest_version && (
              canOneClickUpdate ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={!online || updating || restarting}
                  onClick={onUpdate}
                  className="h-7 rounded-full px-2.5 text-xs font-medium"
                  title={t("agent.updateToVersion", { version: `v${updateInfo.latest_version}` })}
                >
                  {updating ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                  ) : (
                    <ArrowUpCircleIcon className="size-3.5" />
                  )}
                  <span className="max-w-28 truncate">
                    {updating
                      ? t("agent.updating")
                      : t("agent.updateToVersion", { version: `v${updateInfo.latest_version}` })}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={onSettings}
                  className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  {t("agent.updateBadgeNew", { version: `v${updateInfo.latest_version}` })}
                </Button>
              )
            )}
            {entry && a.installed && a.enabled && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={!online || restarting}
                onClick={onRestart}
                aria-label={t("device.agentRestartAction", { agent: a.name })}
                title={t("device.agentRestartAction", { agent: a.name })}
                className="text-muted-foreground hover:text-foreground"
              >
                {restarting ? <LoaderCircleIcon className="size-4 animate-spin" /> : <RotateCwIcon className="size-3.5" />}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onSettings}
              aria-label={t("device.agentSettings", { agent: a.name })}
              title={t("device.agentSettings", { agent: a.name })}
              className="text-muted-foreground hover:text-foreground"
            >
              <SettingsIcon className="size-4" />
            </Button>
          </div>
          {entry && (
            <Switch
              checked={entry.enabled && a.installed}
              disabled={!online || !a.installed || restarting}
              onCheckedChange={(v) => onToggle(Boolean(v))}
              aria-label={`${t("agent.enabled")} · ${a.name}`}
              className="ml-1 shrink-0"
            />
          )}
        </>
      )}
    </li>
  )
}

/** An agent that can be installed. */
function InstallableAgent({
  deviceId,
  agent: a,
  onOpen,
}: {
  deviceId?: string
  agent: ListedAgent
  onOpen: () => void
}) {
  const { t } = useI18n()
  const job = a.entry?.install?.job
  const tracked = useTrackedAgentInstall(deviceId, a.id)
  const busy = isInstalling(job) || tracked !== null
  const progress =
    busy && typeof job?.progress === "number" && Number.isFinite(job.progress) ? job.progress : null
  const stageLabel = busy ? t(installStageLabelKey(job?.stage)) : null
  const meta = busy
    ? stageLabel ?? t("install.running")
    : [
        ...(job?.state === "failed" ? [t("device.agentInstallFailed")] : []),
        ...(a.count > 0 ? [t("device.agentConversations", { count: a.count })] : []),
      ].join(" · ")
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex h-full min-h-12 w-full min-w-0 flex-col justify-center gap-2 rounded-xl bg-card px-3 py-2 text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
    >
      <span className="flex w-full min-w-0 items-center gap-3">
        <AgentIcon
          agent={a.id}
          name={a.name}
          iconHash={a.entry?.icon_hash}
          deviceId={deviceId}
          className="size-5 shrink-0 text-foreground"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-foreground">{a.name}</span>
          {meta && <span className="block truncate text-xs text-muted-foreground">{meta}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
          {busy && <LoaderCircleIcon className="size-3.5 animate-spin" />}
          {busy ? (progress !== null ? `${Math.round(progress)}%` : t("install.inProgress")) : t("device.agentInstall")}
        </span>
      </span>
      {busy && (
        <InstallProgressBar
          value={progress}
          size="sm"
          ariaLabel={stageLabel ?? t("install.running")}
        />
      )}
    </button>
  )
}
