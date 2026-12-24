"use client"

// New conversation (client-experience-proposal §2.6; v2 task-composer + use-session-creation): pick the device (online
// ones), the agent (what the device reports), and the working directory (home, the device's recent projects, or a
// folder browser) — the last choice is remembered — then write the first message. Once the agent and the directory
// are chosen the agent is started (aa.v3.Sessions/prepare), so its model, permission and thinking options sit in the
// composer before anything is sent (starting with the ones last used with this agent). The conversation is created
// when the first message is sent (create takes the started agent over, with the options picked here), its attachments
// are uploaded into it, the message is sent, and the page moves into the conversation.
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import {
  BotIcon,
  ChevronDownIcon,
  FolderIcon,
  HomeIcon,
  LaptopIcon,
  LoaderCircleIcon,
  MessageSquareDashedIcon,
} from "lucide-react"
import { toast } from "sonner"

import { DropOverlay, useDraftAttachments, useDropZone, useTransferPorts } from "@/components/conversation/attachments"
import { Composer, writeDraft, type ComposerCommand } from "@/components/conversation/composer"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { DeviceFilePickerDialog } from "@/components/workbench/device-file-picker"
import { DirectoryOptions, FolderPickerDialog } from "@/components/workbench/folder-picker"
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { WorkbenchHint } from "@/components/workbench/workbench-hint"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { formatCommandInvocationText } from "@/lib/aap/parts"
import type { CommandInvocation, SelectionValue } from "@/lib/aap/web-client"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import {
  buildDeviceCanonicalMap,
  bumpToTopWithOrderState,
  canonicalProjectOrderKey,
  computeNextOrderWatermark,
} from "@/lib/workbench/drag-reorder"
import { applyAutoReorderOnSend } from "@/lib/workbench/auto-reorder"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import { getDesktopSingleDevice, resolveDesktopLocalDeviceId } from "@/lib/workbench/desktop-single-device"
import { deviceInfoCache, useDevice, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { rememberStart, rememberStartSelection, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { applyDraftPick, changedPicks, usePreparedAgent, withPicks } from "@/lib/workbench/prepared-agent"
import { isSharedDevice } from "@/lib/types/v3"
import {
  agentLabel,
  deviceHref,
  deviceProjects,
  formatProjectDisplayName,
  isHomeDirectory,
  sessionHref,
  tildePath,
} from "@/lib/workbench/tree"
import { titleFromMessage } from "@/lib/workbench/title"
import { discardContextHandoff, peekContextHandoff } from "@/lib/workbench/context-handoff"

const CHIP =
  "h-9 max-w-full min-w-0 gap-2 rounded-full border-border-strong bg-transparent px-3.5 text-sm font-normal"
const EMPTY_PICKS: Record<string, SelectionValue> = {}

function NewConversationInner() {
  const { t } = useI18n()
  const router = useRouter()
  const search = useSearchParams()
  const {
    activeAccount,
    desktopState,
    devices,
    devicesLoaded,
    deviceProjectsMap,
    ensureDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    sidebarOrder,
    commitSidebarOrder,
    sessions,
    refreshSessions,
    prependLocalSession,
    meshConnected,
    meshError,
    retryMesh,
    isLocalDevice,
  } = useWorkbench()
  const desktopMode = isDesktopApp()
  const localDeviceId = desktopMode
    ? resolveDesktopLocalDeviceId({ desktopState, devices, isLocalDevice })
    : null
  const isDesktopSingleDevice = Boolean(getDesktopSingleDevice({ desktopMode, devicesLoaded, devices }))

  const { openRegisterDevice } = useWorkbenchUi()
  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId)
  const last = prefs.lastStart

  const searchKey = search.toString()
  const searchDevice = search.get("device")
  const searchAgent = search.get("agent")
  const searchCwd = search.get("cwd")
  const searchHandoff = search.get("handoff")

  // Device: user pick for current link, else ?device=, else the last one used (if still here and online), else the first online device.
  const [pickedDeviceState, setPickedDeviceState] = useState<{ key: string; value: string } | null>(null)
  const pickedDevice = pickedDeviceState?.key === searchKey ? pickedDeviceState.value : searchDevice
  const setPickedDevice = (value: string) => {
    setPickedDeviceState({ key: searchKey, value })
    if (value) {
      setPrefs((p) => ({ lastStart: rememberStartSelection(p.lastStart, { deviceId: value }) }))
    }
  }
  const deviceId = useMemo(() => {
    const lastOnline = devices.some((d) => d.id === last?.deviceId && d.presence === "online") ? last?.deviceId : null
    const candidates = [pickedDevice, lastOnline, devices.find((d) => d.presence === "online")?.id, devices[0]?.id]
    return candidates.find((id) => id && devices.some((d) => d.id === id)) ?? null
  }, [devices, last?.deviceId, pickedDevice])
  const { device, tunnelDevice, trust, encrypted, info, reload, tunnelManager } = useDevice(deviceId)
  const runtimes = useMemo(() => info.status?.runtimes ?? [], [info.status?.runtimes])

  // Follow live agent runtime enable/disable changes on the selected online device so /new stays up to date.
  const canWatchSelectedAgents = Boolean(
    tunnelManager &&
      tunnelDevice &&
      tunnelDevice.presence === "online" &&
      (!encrypted || Boolean(trust) || (deviceId ? isLocalDevice(deviceId) : false))
  )
  useEffect(() => {
    if (!canWatchSelectedAgents || !tunnelManager || !tunnelDevice) return
    const abort = new AbortController()
    const byId = new Map<string, AgentsListResponseAgentInfo>()
    void (async () => {
      try {
        for await (const ev of tunnelManager.watchAgents(tunnelDevice, abort.signal)) {
          if (abort.signal.aborted) return
          if (ev.type === "snapshot") {
            byId.clear()
            for (const a of ev.agents ?? []) byId.set(a.agent_id, a)
            deviceInfoCache.syncAgentInfos(tunnelManager, tunnelDevice.id, Array.from(byId.values()))
          } else if (ev.agent) {
            byId.set(ev.agent.agent_id, ev.agent)
            deviceInfoCache.syncAgentInfos(tunnelManager, tunnelDevice.id, Array.from(byId.values()))
          }
        }
      } catch {
        // Older Connector without Agents/watch keeps the cached runtime list.
      }
    })()
    return () => abort.abort()
  }, [canWatchSelectedAgents, tunnelDevice, tunnelManager])

  // Agent: user pick for current link, else ?agent=, else the last one used on this device, else the device's first.
  const [pickedAgentState, setPickedAgentState] = useState<{ key: string; device: string | null; agent: string } | null>(null)
  const pickedAgent = useMemo(
    () =>
      pickedAgentState?.key === searchKey
        ? pickedAgentState
        : searchAgent
          ? { device: searchDevice, agent: searchAgent }
          : null,
    [pickedAgentState, searchAgent, searchDevice, searchKey]
  )
  const setPickedAgent = (next: { device: string | null; agent: string }) => {
    setPickedAgentState({ key: searchKey, ...next })
    if (next.device && next.agent) {
      setPrefs((p) => ({
        lastStart: rememberStartSelection(p.lastStart, { deviceId: next.device!, agent: next.agent }),
      }))
    }
  }
  const agent = useMemo(() => {
    const ids = runtimes.map((r) => r.id)
    const candidates = [
      pickedAgent && (pickedAgent.device === null || pickedAgent.device === deviceId) ? pickedAgent.agent : null,
      deviceId ? last?.agentByDevice?.[deviceId] : null,
      ids[0],
    ]
    return candidates.find((a) => a && ids.includes(a)) ?? null
  }, [deviceId, last?.agentByDevice, pickedAgent, runtimes])

  // Directory: user pick for current link, else ?cwd=, else the last one used on this device; null = no project (temporary chat under AA user dir).
  const [pickedCwdState, setPickedCwdState] = useState<{ key: string; device: string | null; cwd: string | null } | null>(null)
  const pickedCwd =
    pickedCwdState?.key === searchKey
      ? pickedCwdState
      : searchCwd
        ? { device: searchDevice, cwd: searchCwd }
        : null
  const setPickedCwd = (next: { device: string | null; cwd: string | null }) => {
    setPickedCwdState({ key: searchKey, ...next })
    if (next.device) {
      setPrefs((p) => ({
        lastStart: rememberStartSelection(p.lastStart, { deviceId: next.device!, cwd: next.cwd }),
      }))
    }
  }
  const cwd =
    pickedCwd && (pickedCwd.device === null || pickedCwd.device === deviceId)
      ? pickedCwd.cwd
      : deviceId
        ? (last?.cwdByDevice?.[deviceId] ?? null)
        : null
  const activeDeviceIds = useMemo(() => (deviceId ? [deviceId] : []), [deviceId])
  const tempContext = useTemporarySessionContext(activeDeviceIds)
  const recent = useMemo(
    () =>
      deviceProjects(
        sessions.filter((s) => s.device_id === deviceId),
        [],
        deviceId ? (deviceProjectsMap[deviceId] ?? []) : [],
        tempContext,
        {
          deviceId: deviceId ?? undefined,
          sortMode: info.settings?.sort_mode ?? "recent",
        }
      ),
    [deviceId, deviceProjectsMap, info.settings?.sort_mode, sessions, tempContext]
  )
  const selectedProjectName = useMemo(
    () =>
      cwd
        ? formatProjectDisplayName(
            cwd,
            recent.find((p) => p.cwd === cwd)?.name,
            t("newConv.homeDirectory")
          )
        : null,
    [cwd, recent, t]
  )
  const [dirMenuOpen, setDirMenuOpen] = useState(false)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [deviceFileOpen, setDeviceFileOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const [inject, setInject] = useState<{ text: string; nonce: number } | null>(null)
  const consumedHandoffRef = useRef<Set<string>>(new Set())

  const quota = useDriveQuota()
  const ports = useTransferPorts(tunnelManager, tunnelDevice)
  const drafts = useDraftAttachments({
    ports,
    cwd: cwd ?? undefined,
    isLocalDevice: Boolean(deviceId && isLocalDevice(deviceId)),
    encrypted,
    rpcMaxBytes: info.settings?.max_rpc_file_bytes,
    quota,
  })

  // Apply one-shot context handoff transferred from another conversation's "Export context -> Hand off".
  useEffect(() => {
    if (!searchHandoff || consumedHandoffRef.current.has(searchHandoff)) return
    const payload = peekContextHandoff(searchHandoff)
    if (!payload) return
    consumedHandoffRef.current.add(searchHandoff)
    drafts.add([payload.file])
    if (payload.prompt) {
      // Schedule state update asynchronously to satisfy react-hooks/set-state-in-effect.
      queueMicrotask(() => {
        setInject((prev) => ({ text: payload.prompt, nonce: (prev?.nonce ?? 0) + 1 }))
      })
    }
    toast.success(t("exportContext.handoffAttached", { name: payload.file.name }))
    // Clean up URL query param and discard payload shortly after so StrictMode re-runs stay safe while refresh won't duplicate.
    const nextParams = new URLSearchParams(search.toString())
    nextParams.delete("handoff")
    const qs = nextParams.toString()
    router.replace(qs ? `/new?${qs}` : "/new", { scroll: false })
    window.setTimeout(() => discardContextHandoff(searchHandoff), 2000)
  }, [drafts, router, search, searchHandoff, t])

  const online = device?.presence === "online"
  const agentName = agent ? agentLabel(agent, runtimes) : "Agent"
  const loadingAgents = online && !info.status && !info.error
  const ready = Boolean(online && agent && tunnelManager && tunnelDevice)

  // The agent, started as soon as it and the directory are chosen; its options, with ephemeral picks made on this page.
  // Remembered non-permission defaults come strictly from Connector's `last_session_config` (single source of truth),
  // never from stale browser localStorage, while local picks recompute dependent options (e.g. model-specific effort).
  const agentKey = deviceId && agent ? `${deviceId}:${agent}` : null
  const [draftPicksState, setDraftPicksState] = useState<{
    key: string | null
    picks: Record<string, SelectionValue>
  }>({ key: null, picks: EMPTY_PICKS })
  const ownPicks = draftPicksState.key === agentKey ? draftPicksState.picks : EMPTY_PICKS
  const { state: prep, baselineConfig, refreshing: prepRefreshing, retry: retryPrepare } = usePreparedAgent({
    tunnelManager,
    device: tunnelDevice,
    agent,
    cwd,
    draftSelections: ownPicks,
    enabled: ready && !info.error,
  })
  const shownConfig = useMemo(
    () => (prep.status === "ready" ? withPicks(prep.prepared.config, ownPicks) : []),
    [ownPicks, prep]
  )

  const drop = useDropZone((files) => drafts.add(files), Boolean(ready))

  // The conversation exists but its first message did not go: continue there, the text waiting in its composer.
  const handOver = (id: string, text: string) => {
    if (!deviceId) return false
    if (text) writeDraft(`${deviceId}:${id}`, text)
    void refreshSessions(deviceId)
    router.push(sessionHref(deviceId, id))
    return true
  }

  const start = async (text: string, command?: CommandInvocation): Promise<boolean> => {
    if (!tunnelManager || !tunnelDevice || !agent || !deviceId) return false
    setStarting(true)
    let created: string | null = null
    const fallbackText = command ? formatCommandInvocationText(command) : text
    try {
      let prepared = prep.status === "ready" ? prep.prepared : null
      if (prepRefreshing && Object.keys(ownPicks).length > 0) {
        try {
          prepared = await tunnelManager.prepareSession(tunnelDevice, {
            agent,
            ...(cwd ? { cwd } : {}),
            draft_selections: ownPicks,
          })
        } catch {
          // Keep the last ready snapshot if the live refresh fails transiently.
        }
      }
      const config: Record<string, SelectionValue> = prepared
        ? changedPicks(baselineConfig ?? prepared.config, withPicks(prepared.config, ownPicks), ownPicks)
        : { ...ownPicks }
      const needsUpload = drafts.items.some((d) => !d.ref)
      const readyFileRefs = drafts.items
        .map((d) => d.ref)
        .filter((r): r is NonNullable<typeof r> => Boolean(r?.isFileRef))
        .map((r) => ({ path: r.path, label: r.name }))
      const canSingleRpc = !needsUpload && (Boolean(text) || Boolean(command) || readyFileRefs.length > 0)

      // Leave naming to the agent. A first-message preview must never become an explicit title.
      const session = await tunnelManager.createSession(tunnelDevice, {
        agent,
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(config).length ? { config } : {}),
        ...(canSingleRpc
          ? {
              initial_send: {
                client_msg_id: `msg_${randomUuid()}`,
                content: command ? undefined : text || undefined,
                ...(command ? { command } : {}),
                file_refs: readyFileRefs.length ? readyFileRefs : undefined,
                delivery: "auto",
              },
            }
          : {}),
      })
      created = session.id
      const nowIso = new Date().toISOString()
      prependLocalSession({
        id: session.id,
        title: session.title,
        agent: session.agent || agent,
        device_id: deviceId,
        cwd: session.cwd || cwd || "",
        state: canSingleRpc ? "running" : "idle",
        unread: false,
        pinned: false,
        ...(session.sort_key ? { sort_key: session.sort_key } : {}),
        updated_at: session.updated_at && session.updated_at > nowIso ? session.updated_at : nowIso,
      }, titleFromMessage(fallbackText))
      setPrefs((p) => ({
        lastStart: rememberStart(p.lastStart, deviceId, agent, cwd),
        startedConversationsCount: (p.startedConversationsCount ?? 0) + 1,
      }))

      if (!canSingleRpc) {
        const refs = drafts.items.length ? await drafts.upload(session.id) : []
        if (refs === null) {
          toast.error(t("attach.blocked"))
          return handOver(session.id, fallbackText)
        }
        const uploadedAttachments = refs.filter((r) => !r.isFileRef)
        const fileRefs = refs.filter((r) => r.isFileRef).map((r) => ({ path: r.path, label: r.name }))
        if (text || command || uploadedAttachments.length || fileRefs.length) {
          await tunnelManager.sendMessage(tunnelDevice, {
            id: session.id,
            client_msg_id: `msg_${randomUuid()}`,
            content: command ? undefined : text || undefined,
            ...(command ? { command } : {}),
            delivery: "auto",
            attachments: uploadedAttachments.length ? uploadedAttachments : undefined,
            file_refs: fileRefs.length ? fileRefs : undefined,
          })
        }
      }
      drafts.clear()
      void applyAutoReorderOnSend({
        deviceId,
        sessionId: session.id,
        cwd: session.cwd || cwd,
        agent: session.agent || agent,
        sortMode: info.settings?.sort_mode,
        sessions,
        deviceProjects: deviceProjectsMap[deviceId] ?? [],
        localPins: new Set(prefs.pins),
        tempContext,
        // Connector already inserts newly created sessions at the top of manual mode; only bump the project if enabled.
        autoReorderSession: false,
        autoReorderProject: prefs.autoReorderProjectOnSend !== false,
        ensureDeviceProject,
        reorderDeviceProject,
        reorderDeviceSession,
        onBumpProjectOrder: (projectCwd, pinned) => {
          const canonMap = buildDeviceCanonicalMap(devices)
          const key = canonicalProjectOrderKey(deviceId, projectCwd, canonMap)
          const partition = pinned ? sidebarOrder.pinned_projects : sidebarOrder.projects
          const nextPart = bumpToTopWithOrderState(
            partition,
            partition?.ids ?? [],
            key,
            computeNextOrderWatermark([session.updated_at])
          )
          if (nextPart) {
            commitSidebarOrder(pinned ? { pinned_projects: nextPart } : { projects: nextPart })
          }
        },
      })
      void refreshSessions(deviceId)
      router.push(sessionHref(deviceId, session.id))
      return true
    } catch (err) {
      const errInfo = inspectRpcError(err)
      const error =
        errInfo.reason === "agent_disabled"
          ? t("newConv.agentDisabled", { agent: agentName })
          : errInfo.reason === "agent_not_installed"
            ? t("newConv.agentNotInstalled", { agent: agentName })
            : errInfo.message
      if (created) {
        toast.error(t("newConv.sendFailed", { error }))
        return handOver(created, fallbackText)
      }
      toast.error(t("newConv.failed", { error }))
      return false
    } finally {
      setStarting(false)
    }
  }

  const startCommands = useMemo<ComposerCommand[]>(() => {
    if (prep.status !== "ready" || !prep.prepared.commands?.length) return []
    const list: ComposerCommand[] = []
    const seen = new Set<string>()
    for (const cmd of prep.prepared.commands) {
      if (cmd.disabled || cmd.execution === "action") continue
      const cmdName = cmd.name.replace(/^\//, "")
      if (!cmdName || seen.has(cmdName.toLowerCase())) continue
      seen.add(cmdName.toLowerCase())
      list.push({
        name: cmdName,
        description: cmd.description ?? "",
        allowAttachments: true,
        run: (arg) => start("", { id: cmd.id, name: cmdName, ...(arg ? { args: arg } : {}) }),
      })
    }
    return list
  }, [prep, start])

  const noDevices = devicesLoaded && devices.length === 0 && !meshError
  const devicesLoading = !devicesLoaded && devices.length === 0 && !meshError

  const newConvCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    const list: StatusCapsuleItem[] = []
    if (!noDevices && device && !online) {
      list.push({
        id: `new-conv-device-offline-${device.id}`,
        tone: "neutral",
        icon: "offline",
        label: t("statusCapsule.deviceOffline"),
        detail: t("newConv.offline"),
      })
    } else if (!noDevices && info.error?.code === "e2e_not_paired") {
      list.push({
        id: `new-conv-device-unpaired-${device?.id ?? "unknown"}`,
        tone: "warning",
        icon: "warning",
        label: t("statusCapsule.deviceUnpaired"),
        detail: t("devices.unpairedHint"),
        ...(device
          ? {
              action: {
                label: t("statusCapsule.goPair"),
                onClick: () => router.push(deviceHref(device.id)),
              },
              secondaryAction: {
                label: t("wb.retry"),
                loading: info.loading,
                onClick: () => void reload(),
              },
            }
          : {
              action: {
                label: t("wb.retry"),
                loading: info.loading,
                onClick: () => void reload(),
              },
            }),
      })
    } else if (!noDevices && info.error) {
      list.push({
        id: `new-conv-device-error-${device?.id ?? "unknown"}`,
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.deviceConnectFailed"),
        technicalDetail: info.error.message,
        action: {
          label: t("wb.retry"),
          loading: info.loading,
          onClick: () => void reload(),
        },
      })
    } else if (prep.status === "failed" && prep.reason !== "agent_auth_required") {
      // Unauthenticated / unconfigured state is surfaced solely on the Device Agents page, never on /new.
      const detail =
        prep.reason === "invalid_cwd"
          ? t("newConv.invalidCwd")
          : prep.reason === "unknown_agent"
            ? t("newConv.unknownAgent", { agent: agentName })
            : prep.reason === "agent_disabled"
              ? t("newConv.agentDisabled", { agent: agentName })
              : prep.reason === "agent_not_installed"
                ? t("newConv.agentNotInstalled", { agent: agentName })
                : t("newConv.agentStartFailed", { agent: agentName, error: prep.message })
      list.push({
        id: `new-conv-prep-failed-${agent ?? "agent"}`,
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.agentPrepareFailed"),
        detail,
        technicalDetail: prep.reason !== "invalid_cwd" ? prep.message : undefined,
        action: {
          label: t("wb.retry"),
          onClick: retryPrepare,
        },
      })
    }
    return list
  }, [agent, agentName, device, info.error, info.loading, noDevices, online, prep, reload, retryPrepare, router, t])

  const hasStatusScope = useStatusCapsuleNotice("new-conversation", newConvCapsuleItems, 75)

  let notice: string | null = null
  let onRetry: (() => void) | null = null
  if (!hasStatusScope && meshError && !meshConnected) {
    notice = `${t("devices.listLoadFailed")}：${meshError}`
    onRetry = retryMesh
  } else if (!hasStatusScope && !noDevices && device && !online) {
    notice = t("newConv.offline")
  } else if (!hasStatusScope && !noDevices && info.error?.code === "e2e_not_paired") {
    notice = t("devices.unpairedHint")
    onRetry = () => void reload()
  } else if (!hasStatusScope && !noDevices && info.error) {
    notice = info.error.message
    onRetry = () => void reload()
  } else if (online && info.status && runtimes.length === 0) {
    notice = `${t("newConv.noAgents")} — ${t("newConv.noAgentsHint")}`
  } else if (!hasStatusScope && prep.status === "failed" && prep.reason !== "agent_auth_required") {
    if (prep.reason === "invalid_cwd") notice = t("newConv.invalidCwd")
    else if (prep.reason === "unknown_agent") notice = t("newConv.unknownAgent", { agent: agentName })
    else if (prep.reason === "agent_disabled") notice = t("newConv.agentDisabled", { agent: agentName })
    else if (prep.reason === "agent_not_installed") notice = t("newConv.agentNotInstalled", { agent: agentName })
    else notice = t("newConv.agentStartFailed", { agent: agentName, error: prep.message })
    onRetry = retryPrepare
  }

  return (
    <div
      data-soft-edge-scroller=""
      className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges]"
      {...drop.handlers}
    >
      <DropOverlay show={drop.over} />
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-6 px-4 pt-[calc(5rem+env(safe-area-inset-top,0px))] pb-[max(4.25rem,env(safe-area-inset-bottom,0px))] sm:px-6">
        <div className="space-y-1.5 text-center">
          <h1 className="font-heading text-2xl font-semibold tracking-tight">{t("newConv.title")}</h1>
          <p className="text-sm text-muted-foreground">
            {isDesktopSingleDevice ? t("newConv.subtitleSingleDevice") : t("newConv.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          {/* Device (hidden on Desktop when strictly one device exists — elevated to the top-left header) */}
          {!isDesktopSingleDevice && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    className={CHIP}
                    disabled={devices.length === 0}
                    aria-busy={devicesLoading || undefined}
                    aria-label={t("newConv.device")}
                  />
                }
              >
                {devicesLoading ? (
                  <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
                ) : device ? (
                  <DeviceStatusIcon device={device} />
                ) : (
                  <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{device?.name ?? t("newConv.chooseDevice")}</span>
                {device && <DeviceProblemIcon device={device} withTooltip={false} />}
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="w-72">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t("newConv.device")}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={deviceId ?? ""} onValueChange={(v) => setPickedDevice(String(v))}>
                    {devices.map((d) => (
                      <DropdownMenuRadioItem key={d.id} value={d.id} disabled={d.presence !== "online"} closeOnClick>
                        <DeviceStatusIcon device={d} />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="min-w-0 truncate">{d.name}</span>
                          <DeviceProblemIcon device={d} withTooltip={false} />
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {d.presence === "online" ? t("devices.online") : t("devices.offline")}
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* Agent */}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  className={CHIP}
                  disabled={devices.length === 0 || !runtimes.length}
                  aria-busy={loadingAgents || undefined}
                  aria-label={t("newConv.agent")}
                />
              }
            >
              {loadingAgents ? (
                <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
              ) : agent ? (
                <AgentIcon agent={agent} name={agentName} />
              ) : (
                <BotIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{agent ? agentName : t("newConv.chooseAgent")}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" className="w-64">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t("newConv.agent")}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={agent ?? ""}
                  onValueChange={(v) => setPickedAgent({ device: deviceId, agent: String(v) })}
                >
                  {runtimes.map((r) => (
                    <DropdownMenuRadioItem key={r.id} value={r.id} closeOnClick>
                      <AgentIcon agent={r.id} name={r.name} />
                      {agentLabel(r.id, runtimes)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Directory */}
          <Popover open={dirMenuOpen} onOpenChange={setDirMenuOpen}>
            <PopoverTrigger
              render={<Button variant="outline" className={CHIP} disabled={noDevices || !online} aria-label={t("newConv.directory")} />}
            >
              {noDevices ? (
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : cwd === null ? (
                <MessageSquareDashedIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : isHomeDirectory(cwd) ? (
                <HomeIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate" title={noDevices ? t("newConv.chooseDirectory") : (cwd ?? t("newConv.noProject"))}>
                {noDevices ? t("newConv.chooseDirectory") : cwd === null ? t("newConv.noProject") : selectedProjectName}
              </span>
              {!noDevices && cwd && !isHomeDirectory(cwd) && (
                <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">{tildePath(cwd)}</span>
              )}
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </PopoverTrigger>
            <PopoverContent
              align="center"
              sideOffset={8}
              className="max-h-[min(23rem,calc(var(--available-height)-0.75rem))] w-80 max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-1.5"
            >
              <DirectoryOptions
                value={cwd}
                recent={recent}
                onPick={(c) => {
                  setPickedCwd({ device: deviceId, cwd: c })
                  setDirMenuOpen(false)
                }}
                onBrowse={() => {
                  setDirMenuOpen(false)
                  setBrowseOpen(true)
                }}
              />
            </PopoverContent>
          </Popover>
        </div>

        {noDevices && (
          <div className="flex flex-col items-center gap-1 text-center text-sm leading-relaxed text-muted-foreground">
            <p className="font-medium text-foreground/85">{t("newConv.noDevices")}</p>
            <p>
              {t("newConv.connectPrefix")}
              <a
                href={DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-foreground"
              >
                {t("newConv.downloadDesktop")}
              </a>
              {t("newConv.connectOr")}
              <button
                type="button"
                onClick={() => openRegisterDevice("cli")}
                className="font-medium text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-foreground"
              >
                {t("newConv.cliLogin")}
              </button>
              {t("newConv.connectSuffix")}
            </p>
          </div>
        )}

        {notice && (
          <div className="flex flex-col items-center gap-2 text-center">
            <p className="text-sm leading-relaxed text-muted-foreground">
              {notice}
              {onRetry && (
                <button type="button" onClick={onRetry} className="ml-2 font-medium text-foreground underline-offset-4 hover:underline">
                  {t("wb.retry")}
                </button>
              )}
            </p>
            {online && info.status && runtimes.length === 0 && device && (
              <Button size="sm" variant="outline" render={<Link href={deviceHref(device.id)} />} nativeButton={false}>
                {t("newConv.manageAgents", { device: device.name })}
              </Button>
            )}
          </div>
        )}

        <Composer
          agent={agentName}
          config={shownConfig}
          configLoading={prep.status === "starting"}
          onConfig={(id, value) => {
            if (!agentKey) return
            setDraftPicksState((prev) => {
              const current = prev.key === agentKey ? prev.picks : EMPTY_PICKS
              return {
                key: agentKey,
                picks: applyDraftPick(current, id, value, shownConfig),
              }
            })
          }}
          usageContext={{
            tunnelManager,
            device: tunnelDevice,
            agentId: agent ?? "",
            supported: Boolean((!device || !isSharedDevice(device)) && runtimes.find((r) => r.id === agent)?.usage),
          }}
          commands={startCommands}
          disabled={!ready || starting}
          autoFocus
          placeholder={starting ? t("newConv.starting") : t("newConv.placeholder", { agent: agentName })}
          drafts={drafts}
          draftKey="new"
          inject={inject}
          onAttachDeviceFile={ready ? () => setDeviceFileOpen(true) : undefined}
          mentionContext={{ deviceId, cwd }}
          onSubmit={(text) => start(text)}
        />
      </div>

      <WorkbenchHint
        prefs={prefs}
        onUpdatePrefs={setPrefs}
        desktopMode={desktopMode}
        localDeviceId={localDeviceId}
        signedIn={Boolean(activeAccount)}
        conversationCount={Math.max(sessions.length, prefs.startedConversationsCount ?? 0)}
        suppressed={Boolean(
          notice ||
            noDevices ||
            starting ||
            !online ||
            (hasStatusScope && newConvCapsuleItems.length > 0)
        )}
      />

      <FolderPickerDialog
        open={browseOpen}
        onOpenChange={setBrowseOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        start={cwd ?? undefined}
        onPick={(path) => setPickedCwd({ device: deviceId, cwd: path })}
      />
      <DeviceFilePickerDialog
        open={deviceFileOpen}
        onOpenChange={setDeviceFileOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        deviceName={device?.name ?? deviceId ?? ""}
        start={cwd ?? undefined}
        onPick={(file) => drafts.addFileRef(file.path, file.name, file.size)}
      />
    </div>
  )
}

/** The launcher, with `useSearchParams` behind a Suspense boundary (static prerendering needs one). */
export function NewConversation() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <NewConversationInner />
    </Suspense>
  )
}
