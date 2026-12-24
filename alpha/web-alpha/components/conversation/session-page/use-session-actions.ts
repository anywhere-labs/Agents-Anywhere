"use client"

/**
 * Session lifecycle and control actions hook for `SessionWorkspacePage`.
 * Owns RPC error toast mapping, `stop`, `rewind`, `set_config` (with optimistic rollback),
 * `rename`, `fork`, `compact`, pin/hide toggles, session reload & image cache invalidation,
 * lock/provider recovery delegation, JSON export, and clipboard copy.
 */
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import type { DraftAttachments } from "@/components/conversation/attachments"
import { useI18n } from "@/components/i18n-provider"
import { formatCommandInvocationText } from "@/lib/aap/parts"
import { isLockedByOtherWriterError, isProviderUnavailableError } from "@/lib/aap/session-lock"
import { AapClientError, type CommandInvocation, type SelectionValue } from "@/lib/aap/web-client"
import { invalidateDeviceImages } from "@/lib/attachments/previews"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { inspectRpcError, isMissingCwdRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { TimelineStore } from "@/lib/timeline/store"
import type { CommandDescriptorView, Control, SessionSummary } from "@/lib/types/v3"
import type { TunnelDevice } from "@/lib/workbench/device-info"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { toggleIn, type WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"
import { withPicks } from "@/lib/workbench/prepared-agent"
import { signInNeeded, signInText } from "@/lib/workbench/sign-in"
import { deviceHref, isWorktreePath, sessionHref, sessionKey, tildePath } from "@/lib/workbench/tree"

import { buildSessionExportFilename, errorText } from "./types"
import { useSessionLockRecovery } from "./use-session-lock-recovery"

export interface UseSessionActionsParams {
  deviceId: string
  sessionId: string
  agentName: string
  cwd?: string
  title: string
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: TunnelDevice | null
  store: TimelineStore
  drafts: DraftAttachments
  offline: boolean
  transportReadOnly: boolean
  lockedByOtherWriter: boolean
  pinned: boolean
  sessionHidden: boolean
  canHideSession: boolean
  controlState?: Control["state"]
  summaryState?: SessionSummary["state"]
  summaryPinned?: boolean
  liveBlockingCount: number
  sessionCommands?: readonly CommandDescriptorView[]
  localPins: string[]
  setPrefs: (
    patch:
      | Partial<WorkbenchLocalPrefs>
      | ((prev: WorkbenchLocalPrefs) => Partial<WorkbenchLocalPrefs>)
  ) => void
  reportMissingCwd: (path: string) => void
  onInjectText: (text: string) => void
  onScrollToEnd: (smooth: boolean) => void
  setConnecting: (connecting: boolean) => void
  bumpRetryNonce: () => void
}

export interface UseSessionActionsResult {
  showError: (err: unknown) => void
  call: <T>(task: () => Promise<T>, ok?: string) => Promise<T | undefined>
  handleStop: () => void
  runRewind: (target: { id: string; content?: string }, mode?: "conversation" | "both") => void
  handleConfig: (configId: string, value: SelectionValue) => void
  rename: (next: string) => Promise<void>
  forkAt: (messageId: string) => void
  compact: (instructions?: string) => void
  handleTogglePin: () => void
  handleToggleHide: () => Promise<void>
  reload: () => Promise<void>
  reloading: boolean
  imageRefreshEpoch: number
  continueWithProvider: (providerId: string, providerName: string) => Promise<void>
  continuingWithProvider: boolean
  pollLockedSession: (manual: boolean) => Promise<void>
  retryingTakeover: boolean
  exportJson: () => void
  copy: (text: string) => void
}

export function useSessionActions({
  deviceId,
  sessionId,
  agentName,
  cwd,
  title,
  tunnelManager,
  tunnelDevice,
  store,
  drafts,
  offline,
  transportReadOnly,
  lockedByOtherWriter,
  pinned,
  sessionHidden,
  canHideSession,
  controlState,
  summaryState,
  summaryPinned,
  liveBlockingCount,
  sessionCommands,
  localPins,
  setPrefs,
  reportMissingCwd,
  onInjectText,
  onScrollToEnd,
  setConnecting,
  bumpRetryNonce,
}: UseSessionActionsParams): UseSessionActionsResult {
  const router = useRouter()
  const { t } = useI18n()
  const { patchLocalSessionMeta, prependLocalSession, refreshSessions, setDeviceSessionHidden } = useWorkbench()

  const [imageRefreshEpoch, setImageRefreshEpoch] = useState(0)
  const [reloadingSessionId, setReloadingSessionId] = useState<string | null>(null)
  const reloading = reloadingSessionId === sessionId
  const activeSessionRef = useRef(sessionId)
  const configSeqRef = useRef(0)

  useEffect(() => {
    activeSessionRef.current = sessionId
    configSeqRef.current += 1
  }, [sessionId])

  // A failed call as a toast. The session's agent turned off on the device (aa.v3.Device/update_agent), or no longer
  // there, refuses new turns: say so, with the way to the device page where it is turned on or installed again.
  const showError = useCallback(
    (err: unknown) => {
      if (isLockedByOtherWriterError(err)) {
        toast.error(t("conv.lockedByOtherError", { agent: agentName || "Agent" }))
        return
      }
      if (isProviderUnavailableError(err)) {
        toast.error(t("conv.providerLockedError", { agent: agentName || "Agent" }))
        return
      }
      const infoErr = inspectRpcError(err)
      if (isMissingCwdRpcError(err)) {
        const target =
          typeof infoErr.details?.cwd === "string" && infoErr.details.cwd ? infoErr.details.cwd : (cwd ?? "")
        if (target) reportMissingCwd(target)
        const shown = target ? tildePath(target) : "—"
        toast.error(
          target && isWorktreePath(target)
            ? t("conv.worktreeMissing", { cwd: shown })
            : t("conv.cwdMissing", { cwd: shown })
        )
        return
      }
      const reason = infoErr.reason
      const text =
        reason === "agent_disabled"
          ? t("conv.agentDisabled")
          : reason === "agent_not_installed"
            ? t("conv.agentNotInstalled")
            : reason === "unknown_agent"
              ? t("conv.agentRemoved")
              : reason === "agent_auth_required"
                ? signInText(t, agentName, signInNeeded(err))
                : null
      if (text) {
        toast.error(text, { action: { label: t("conv.openDevice"), onClick: () => router.push(deviceHref(deviceId)) } })
      } else {
        toast.error(infoErr.message)
      }
    },
    [agentName, cwd, deviceId, reportMissingCwd, router, t]
  )

  const call = useCallback(
    async <T,>(task: () => Promise<T>, ok?: string): Promise<T | undefined> => {
      try {
        const res = await task()
        if (ok) toast.success(ok)
        return res
      } catch (err) {
        showError(err)
        return undefined
      }
    },
    [showError]
  )

  const { continueWithProvider, continuingWithProvider, pollLockedSession, retryingTakeover } =
    useSessionLockRecovery({
      deviceId,
      sessionId,
      agentName,
      cwd,
      tunnelManager,
      tunnelDevice,
      store,
      transportReadOnly,
      lockedByOtherWriter,
      activeSessionRef,
      showError,
    })

  const handleTogglePin = useCallback(() => {
    const nextPinned = !pinned
    const key = sessionKey({ device_id: deviceId, id: sessionId })
    setPrefs((p) => ({ pins: toggleIn(p.pins, key, nextPinned) }))
    patchLocalSessionMeta(deviceId, sessionId, { pinned: nextPinned })
    if (tunnelManager && tunnelDevice && !offline) {
      void tunnelManager
        .setSessionPinned(tunnelDevice, sessionId, nextPinned)
        .catch(() => {
          void refreshSessions(deviceId)
        })
    }
  }, [deviceId, offline, patchLocalSessionMeta, pinned, refreshSessions, sessionId, setPrefs, tunnelDevice, tunnelManager])

  const handleStop = useCallback(() => {
    if (!tunnelManager || !tunnelDevice) return
    void call(() => tunnelManager.stopSession(tunnelDevice, sessionId))
  }, [call, sessionId, tunnelDevice, tunnelManager])

  const runRewind = useCallback(
    (target: { id: string; content?: string }, mode: "conversation" | "both" = "conversation") => {
      if (!tunnelManager || !tunnelDevice) return
      // Snapshot the rewound user message before the RPC removes it from the timeline so we can
      // restore it straight into the composer for quick editing (pure rewind only, not regenerate).
      const rewoundMsg = !target.content
        ? store.get().messages.find((m) => m.id === target.id && m.role === "user")
        : undefined
      const restoreText =
        rewoundMsg && rewoundMsg.role === "user"
          ? rewoundMsg.parts
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("")
          : ""
      const restoreFileRefs =
        rewoundMsg && rewoundMsg.role === "user"
          ? rewoundMsg.parts.filter(
              (p): p is Extract<(typeof rewoundMsg.parts)[number], { type: "file" }> =>
                p.type === "file" && Boolean(p.isFileRef && p.path)
            )
          : []

      void call(async () => {
        const res = await tunnelManager.rewindSession(
          tunnelDevice,
          sessionId,
          target.id,
          target.content,
          mode
        )
        if (!target.content) {
          if (restoreText) {
            onInjectText(restoreText)
          }
          for (const ref of restoreFileRefs) {
            drafts.addFileRef(ref.path, ref.name, ref.size)
          }
        }
        return res
      })
    },
    [call, drafts, onInjectText, sessionId, store, tunnelDevice, tunnelManager]
  )

  const handleConfig = useCallback(
    (configId: string, value: SelectionValue) => {
      if (!tunnelManager || !tunnelDevice) return
      const targetSessionId = sessionId
      const seq = ++configSeqRef.current
      const prevSession = store.get().session
      if (prevSession && prevSession.id === targetSessionId && prevSession.config?.length) {
        const optimisticConfig = withPicks(prevSession.config, { [configId]: value })
        if (optimisticConfig !== prevSession.config) {
          store.apply({ type: "session", session: { ...prevSession, config: optimisticConfig } })
        }
      }
      void call(async () => {
        try {
          const updated = await tunnelManager.setSessionConfig(tunnelDevice, targetSessionId, configId, value)
          if (activeSessionRef.current !== targetSessionId || configSeqRef.current !== seq) return
          store.apply({ type: "session", session: updated })
        } catch (err) {
          if (activeSessionRef.current === targetSessionId && configSeqRef.current === seq && prevSession) {
            store.apply({ type: "session", session: prevSession })
          }
          throw err
        }
      })
    },
    [call, sessionId, store, tunnelDevice, tunnelManager]
  )

  const rename = useCallback(
    async (next: string) => {
      if (!tunnelManager || !tunnelDevice) return
      const updated = await call(() => tunnelManager.renameSession(tunnelDevice, sessionId, next))
      if (updated) {
        store.apply({ type: "session", session: updated })
        patchLocalSessionMeta(deviceId, sessionId, { title: updated.title || next })
      }
    },
    [call, deviceId, patchLocalSessionMeta, sessionId, store, tunnelDevice, tunnelManager]
  )

  const forkAt = useCallback(
    (messageId: string) => {
      if (!tunnelManager || !tunnelDevice) return
      void call(async () => {
        const forked = await tunnelManager.forkSession(tunnelDevice, sessionId, messageId)
        const nowIso = new Date().toISOString()
        prependLocalSession({
          id: forked.id,
          title: forked.title,
          agent: forked.agent,
          device_id: deviceId,
          cwd: forked.cwd || cwd || "",
          state: "idle",
          unread: false,
          pinned: false,
          ...(forked.sort_key ? { sort_key: forked.sort_key } : {}),
          updated_at: forked.updated_at && forked.updated_at > nowIso ? forked.updated_at : nowIso,
        })
        toast.success(t("conv.forked"))
        void refreshSessions(deviceId)
        router.push(sessionHref(deviceId, forked.id))
      })
    },
    [call, cwd, deviceId, prependLocalSession, refreshSessions, router, sessionId, t, tunnelDevice, tunnelManager]
  )

  const compact = useCallback(
    (instructions?: string) => {
      if (!tunnelManager || !tunnelDevice) return
      const runTurnCompact = async (cmdId: string, cmdName: string) => {
        const command: CommandInvocation = {
          id: cmdId,
          name: cmdName,
          ...(instructions?.trim() ? { args: instructions.trim() } : {}),
        }
        const clientMsgId = `msg_${randomUuid()}`
        store.addOutgoing({
          id: clientMsgId,
          seq: Number.MAX_SAFE_INTEGER,
          done: true,
          role: "user",
          client_msg_id: clientMsgId,
          created_at: new Date().toISOString(),
          parts: [{ type: "text", text: formatCommandInvocationText(command) }],
        })
        onScrollToEnd(true)
        try {
          await tunnelManager.sendMessage(tunnelDevice, {
            id: sessionId,
            client_msg_id: clientMsgId,
            command,
            delivery: "auto",
          })
          return { message_id: clientMsgId }
        } catch (err) {
          store.removeOutgoing(clientMsgId)
          throw err
        }
      }
      const knownCompact = (sessionCommands ?? []).find(
        (c) => c.name.replace(/^\//, "").toLowerCase() === "compact" || c.id.toLowerCase() === "compact"
      )
      if (knownCompact && knownCompact.execution !== "action") {
        void call(
          () => runTurnCompact(knownCompact.id, knownCompact.name.replace(/^\//, "")),
          t("conv.compactStarted")
        )
        return
      }
      void call(async () => {
        try {
          return await tunnelManager.compactSession(tunnelDevice, sessionId, instructions)
        } catch (err) {
          // ACP agents execute `/compact` as a `turn` slash command via `sessions.send` rather than `runCommand`.
          const msg = err instanceof Error ? err.message : String(err)
          if (!/unsupported_capability|sessions\.send|`turn`/i.test(msg)) throw err
          return await runTurnCompact("compact", "compact")
        }
      }, t("conv.compactStarted"))
    },
    [call, onScrollToEnd, sessionCommands, sessionId, store, t, tunnelDevice, tunnelManager]
  )

  const reload = useCallback(async () => {
    const effectiveState =
      liveBlockingCount > 0 ? "waiting" : (controlState ?? summaryState)
    if (
      !tunnelManager ||
      !tunnelDevice ||
      transportReadOnly ||
      reloading ||
      effectiveState === "running" ||
      effectiveState === "waiting"
    ) {
      return
    }
    if (lockedByOtherWriter) {
      await pollLockedSession(true)
      return
    }
    const targetSessionId = sessionId
    setReloadingSessionId(targetSessionId)
    try {
      const res = await tunnelManager.reloadSession(tunnelDevice, targetSessionId)
      if (activeSessionRef.current !== targetSessionId) return
      setConnecting(true)
      store.reset()
      sharedFilePreviewCache.deleteDevice(deviceId)
      invalidateDeviceImages(deviceId)
      setImageRefreshEpoch((n) => n + 1)
      if (res.session) {
        store.apply({ type: "session", session: res.session })
      }
      bumpRetryNonce()
      void refreshSessions(deviceId)
      toast.success(res.notice || t("conv.reloaded"))
    } catch (err) {
      if (activeSessionRef.current !== targetSessionId) return
      const infoErr = inspectRpcError(err)
      if (infoErr.reason === "busy" || (err instanceof AapClientError && err.code === "busy")) {
        toast.error(t("conv.reloadWhileRunning"))
      } else {
        showError(err)
      }
    } finally {
      setReloadingSessionId((prev) => (prev === targetSessionId ? null : prev))
    }
  }, [
    bumpRetryNonce,
    controlState,
    deviceId,
    liveBlockingCount,
    lockedByOtherWriter,
    pollLockedSession,
    refreshSessions,
    reloading,
    sessionId,
    setConnecting,
    showError,
    store,
    summaryState,
    t,
    transportReadOnly,
    tunnelDevice,
    tunnelManager,
  ])

  const handleToggleHide = useCallback(async () => {
    if (!canHideSession) return
    const nextHidden = !sessionHidden
    const key = `${deviceId}:${sessionId}`
    const wasPinned = Boolean(summaryPinned || localPins.includes(key))
    try {
      if (nextHidden && localPins.includes(key)) {
        setPrefs((p) => ({ pins: p.pins.filter((k) => k !== key) }))
      }
      const res = await setDeviceSessionHidden(deviceId, sessionId, nextHidden, { unpin: wasPinned })
      if (nextHidden) {
        toast.success(t("conv.hiddenToast"), {
          action: {
            label: t("common.undo"),
            onClick: () => {
              void setDeviceSessionHidden(deviceId, sessionId, false)
                .then(() => toast.success(t("conv.unhiddenToast")))
                .catch((err) => toast.error(errorText(err)))
            },
          },
        })
        router.replace("/")
      } else if (res.unhidParentProject) {
        toast.success(
          t("conv.unhiddenWithProjectToast", {
            project: res.unhidParentProject.name || res.unhidParentProject.cwd,
          })
        )
      } else {
        toast.success(t("conv.unhiddenToast"))
      }
    } catch (err) {
      if (nextHidden && wasPinned) {
        setPrefs((p) => ({ pins: p.pins.includes(key) ? p.pins : [...p.pins, key] }))
      }
      toast.error(errorText(err))
    }
  }, [
    canHideSession,
    deviceId,
    localPins,
    router,
    sessionHidden,
    sessionId,
    setDeviceSessionHidden,
    setPrefs,
    summaryPinned,
    t,
  ])

  const exportJson = useCallback(() => {
    const snap = store.get()
    const blob = new Blob(
      [JSON.stringify({ session: snap.session, control: snap.control, messages: snap.messages }, null, 2)],
      { type: "application/json" }
    )
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = buildSessionExportFilename(title, sessionId)
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }, [sessionId, store, title])

  const copy = useCallback(
    (text: string) => {
      void navigator.clipboard
        ?.writeText(text)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
  )

  return {
    showError,
    call,
    handleStop,
    runRewind,
    handleConfig,
    rename,
    forkAt,
    compact,
    handleTogglePin,
    handleToggleHide,
    reload,
    reloading,
    imageRefreshEpoch,
    continueWithProvider,
    continuingWithProvider,
    pollLockedSession,
    retryingTakeover,
    exportJson,
    copy,
  }
}
