"use client"

/**
 * Messaging, queue actions, and lazy slash-command catalog hook for `SessionWorkspacePage`.
 * Owns optimistic outgoing sends with attachment/file-ref validation, post-send sidebar auto-reorder,
 * queued message steer/remove/edit actions, and on-demand slash command loading/dispatch.
 */
import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import type { DraftAttachments } from "@/components/conversation/attachments"
import type { ComposerCommand, Delivery } from "@/components/conversation/composer"
import { useI18n } from "@/components/i18n-provider"
import { formatCommandInvocationText } from "@/lib/aap/parts"
import type { CommandDescriptor, CommandInvocation } from "@/lib/aap/web-client"
import { randomUuid } from "@/lib/crypto/webcrypto"
import type { MessageKey } from "@/lib/i18n"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { TimelineStore } from "@/lib/timeline/store"
import type { CommandDescriptorView, FilePart, ImagePart, QueuedMessage } from "@/lib/types/v3"
import { applyAutoReorderOnSend } from "@/lib/workbench/auto-reorder"
import type { TunnelDevice, useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  buildDeviceCanonicalMap,
  bumpToTopWithOrderState,
  canonicalProjectOrderKey,
  computeNextOrderWatermark,
} from "@/lib/workbench/drag-reorder"

import type { SessionQueueActions } from "./session-composer-dock"

export interface BuildComposerCommandsParams {
  rawCommands: readonly CommandDescriptorView[]
  canCompact: boolean
  canRename: boolean
  canFork: boolean
  canInterrupt: boolean
  running: boolean
  lastAssistantId: string | null
  runActionCommand: (cmdId: string, arg?: string) => Promise<boolean>
  runTurnCommand: (command: CommandInvocation, delivery: Delivery) => Promise<boolean>
  compact: (instructions?: string) => void
  rename: (next: string) => Promise<void>
  forkAt: (messageId: string) => void
  handleStop: () => void
  t: (key: MessageKey) => string
}

/**
 * Pure builder merging device-declared slash commands with client-level fallback commands
 * (`compact`, `rename`, `fork`, `stop`), deduplicated case-insensitively by command name.
 */
export function buildSessionComposerCommands({
  rawCommands,
  canCompact,
  canRename,
  canFork,
  canInterrupt,
  running,
  lastAssistantId,
  runActionCommand,
  runTurnCommand,
  compact,
  rename,
  forkAt,
  handleStop,
  t,
}: BuildComposerCommandsParams): ComposerCommand[] {
  const list: ComposerCommand[] = []
  const seen = new Set<string>()
  for (const cmd of rawCommands) {
    if (cmd.disabled) continue
    const cmdName = cmd.name.replace(/^\//, "")
    if (!cmdName || seen.has(cmdName.toLowerCase())) continue
    seen.add(cmdName.toLowerCase())
    list.push({
      name: cmdName,
      description: cmd.description ?? "",
      ...(cmd.execution !== "action" ? { allowAttachments: true } : {}),
      run: async (arg, delivery) => {
        if (cmd.execution === "action") {
          return runActionCommand(cmd.id, arg || undefined)
        }
        return runTurnCommand({ id: cmd.id, name: cmdName, ...(arg ? { args: arg } : {}) }, delivery)
      },
    })
  }
  if (canCompact && !seen.has("compact")) {
    list.push({ name: "compact", description: t("composer.cmdCompact"), run: (arg) => compact(arg || undefined) })
  }
  if (canRename && !seen.has("rename")) {
    list.push({
      name: "rename",
      description: t("composer.cmdRename"),
      run: async (arg) => {
        if (arg) await rename(arg)
      },
    })
  }
  if (canFork && lastAssistantId && !seen.has("fork")) {
    list.push({ name: "fork", description: t("composer.cmdFork"), run: () => forkAt(lastAssistantId) })
  }
  if (running && canInterrupt && !seen.has("stop")) {
    list.push({ name: "stop", description: t("composer.cmdStop"), run: handleStop })
  }
  return list
}

export interface UseSessionMessagingParams {
  deviceId: string
  sessionId: string
  activeSessionCwd?: string
  activeSessionAgent?: string
  deviceSortMode?: "recent" | "manual"
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: TunnelDevice | null
  store: TimelineStore
  drafts: DraftAttachments
  sessionCommands?: readonly CommandDescriptorView[]
  canCompact: boolean
  canRename: boolean
  canFork: boolean
  canInterrupt: boolean
  running: boolean
  lastAssistantId: string | null
  call: <T>(task: () => Promise<T>, ok?: string) => Promise<T | undefined>
  showError: (err: unknown) => void
  onScrollToEnd: (smooth: boolean) => void
  onInjectText: (text: string) => void
  compact: (instructions?: string) => void
  rename: (next: string) => Promise<void>
  forkAt: (messageId: string) => void
  handleStop: () => void
  localPinIds: string[]
  tempContext: ReturnType<typeof useTemporarySessionContext>
  autoReorderSession: boolean
  autoReorderProject: boolean
}

export interface UseSessionMessagingResult {
  handleSubmit: (text: string, delivery: Delivery, command?: CommandInvocation) => Promise<boolean>
  commands: ComposerCommand[]
  commandsLoading: boolean
  requestCommands: () => Promise<ComposerCommand[]>
  queueActions: SessionQueueActions
}

export function useSessionMessaging({
  deviceId,
  sessionId,
  activeSessionCwd,
  activeSessionAgent,
  deviceSortMode,
  tunnelManager,
  tunnelDevice,
  store,
  drafts,
  sessionCommands,
  canCompact,
  canRename,
  canFork,
  canInterrupt,
  running,
  lastAssistantId,
  call,
  showError,
  onScrollToEnd,
  onInjectText,
  compact,
  rename,
  forkAt,
  handleStop,
  localPinIds,
  tempContext,
  autoReorderSession,
  autoReorderProject,
}: UseSessionMessagingParams): UseSessionMessagingResult {
  const { t } = useI18n()
  const {
    devices,
    sessions,
    deviceProjectsMap,
    ensureDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    sidebarOrder,
    commitSidebarOrder,
  } = useWorkbench()

  const handleSubmit = useCallback(
    async (text: string, delivery: Delivery, command?: CommandInvocation): Promise<boolean> => {
      if (!tunnelManager || !tunnelDevice) return false
      const refs = drafts.items.map((d) => d.ref).filter((r): r is NonNullable<typeof r> => Boolean(r))
      if (refs.length !== drafts.items.length) {
        toast.error(drafts.busy ? t("attach.busy") : t("attach.blocked"))
        return false
      }
      const uploadedAttachments = refs.filter((r) => !r.isFileRef)
      const fileRefs = refs.filter((r) => r.isFileRef).map((r) => ({ path: r.path, label: r.name }))
      const clientMsgId = `msg_${randomUuid()}`
      const sentIds = drafts.items.map((d) => d.id)
      const optimisticText = command ? formatCommandInvocationText(command) : text
      const parts: (ImagePart | FilePart | { type: "text"; text: string })[] = [
        ...refs.map((a) =>
          !a.isFileRef && a.mime.startsWith("image/")
            ? ({ type: "image", path: a.path, mime: a.mime, name: a.name, size: a.size } as const)
            : ({
                type: "file",
                path: a.path,
                mime: a.mime,
                name: a.name,
                size: a.size,
                ...(a.isFileRef ? { isFileRef: true as const } : {}),
              } as const)
        ),
        ...(optimisticText ? [{ type: "text" as const, text: optimisticText }] : []),
      ]
      const currentControl = store.get().control
      const isSessionRunning = currentControl?.state === "running"
      const isQueuedSend = isSessionRunning && delivery === "queue"
      const isNativeSteerSend =
        isSessionRunning && delivery === "steer" && currentControl?.steer === "native"
      if (!isQueuedSend) {
        store.addOutgoing({
          id: clientMsgId,
          seq: Number.MAX_SAFE_INTEGER,
          done: true,
          role: "user",
          ...(isNativeSteerSend ? { steered: true } : {}),
          client_msg_id: clientMsgId,
          created_at: new Date().toISOString(),
          parts,
        })
      }
      onScrollToEnd(true)
      try {
        await tunnelManager.sendMessage(tunnelDevice, {
          id: sessionId,
          client_msg_id: clientMsgId,
          content: command ? undefined : text || undefined,
          ...(command ? { command } : {}),
          delivery,
          attachments: uploadedAttachments.length ? uploadedAttachments : undefined,
          file_refs: fileRefs.length ? fileRefs : undefined,
        })
        drafts.clear(sentIds)
        void applyAutoReorderOnSend({
          deviceId,
          sessionId,
          cwd: activeSessionCwd,
          agent: activeSessionAgent,
          sortMode: deviceSortMode,
          sessions,
          deviceProjects: deviceProjectsMap[deviceId] ?? [],
          localPins: new Set(localPinIds),
          tempContext,
          autoReorderSession,
          autoReorderProject,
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
              computeNextOrderWatermark([])
            )
            if (nextPart) {
              commitSidebarOrder(pinned ? { pinned_projects: nextPart } : { projects: nextPart })
            }
          },
        })
        return true
      } catch (err) {
        if (!isQueuedSend) store.removeOutgoing(clientMsgId)
        showError(err)
        return false
      }
    },
    [
      activeSessionAgent,
      activeSessionCwd,
      autoReorderProject,
      autoReorderSession,
      commitSidebarOrder,
      deviceId,
      deviceProjectsMap,
      deviceSortMode,
      devices,
      drafts,
      ensureDeviceProject,
      localPinIds,
      onScrollToEnd,
      reorderDeviceProject,
      reorderDeviceSession,
      sessionId,
      sessions,
      showError,
      sidebarOrder,
      store,
      t,
      tempContext,
      tunnelDevice,
      tunnelManager,
    ]
  )

  // Lazy on-demand slash command catalog: `watchSession` subscribes with `include_commands: false` so initial
  // session open stays lean; commands load once when the user opens "/" or submits a "/..." invocation.
  const commandsCacheKey = `${deviceId}:${sessionId}`
  const [lazyCommandsState, setLazyCommandsState] = useState<{
    key: string
    status: "idle" | "loading" | "loaded" | "error"
    commands: CommandDescriptor[]
  }>({ key: "", status: "idle", commands: [] })
  const commandsInflightRef = useRef<{ key: string; promise: Promise<CommandDescriptor[]> } | null>(null)

  const runActionCommand = useCallback(
    async (cmdId: string, arg?: string): Promise<boolean> => {
      if (!tunnelManager || !tunnelDevice) return false
      const res = await call(() => tunnelManager.runSessionCommand(tunnelDevice, sessionId, cmdId, arg))
      if (res) {
        toast.success(res.notice || t("composer.commandDone"))
        return true
      }
      return false
    },
    [call, sessionId, t, tunnelDevice, tunnelManager]
  )

  const runTurnCommand = useCallback(
    (command: CommandInvocation, delivery: Delivery): Promise<boolean> => {
      if (!tunnelManager || !tunnelDevice) return Promise.resolve(false)
      return handleSubmit("", delivery, command)
    },
    [handleSubmit, tunnelDevice, tunnelManager]
  )

  const buildCommands = useCallback(
    (rawCommands: readonly CommandDescriptorView[]): ComposerCommand[] =>
      buildSessionComposerCommands({
        rawCommands,
        canCompact,
        canRename,
        canFork,
        canInterrupt,
        running,
        lastAssistantId,
        runActionCommand,
        runTurnCommand,
        compact,
        rename,
        forkAt,
        handleStop,
        t,
      }),
    [
      canCompact,
      canFork,
      canInterrupt,
      canRename,
      compact,
      forkAt,
      handleStop,
      lastAssistantId,
      rename,
      runActionCommand,
      runTurnCommand,
      running,
      t,
    ]
  )

  const activeLazyCommands = lazyCommandsState.key === commandsCacheKey ? lazyCommandsState : null
  const effectiveRawCommands = useMemo<readonly CommandDescriptorView[]>(() => {
    if (sessionCommands?.length) return sessionCommands
    if (activeLazyCommands?.commands.length) return activeLazyCommands.commands
    return []
  }, [activeLazyCommands?.commands, sessionCommands])

  const commands = useMemo<ComposerCommand[]>(
    () => buildCommands(effectiveRawCommands),
    [buildCommands, effectiveRawCommands]
  )

  const commandsLoading = activeLazyCommands?.status === "loading"

  const requestCommands = useCallback(async (): Promise<ComposerCommand[]> => {
    if (sessionCommands?.length) {
      return buildCommands(sessionCommands)
    }
    if (activeLazyCommands?.status === "loaded" && activeLazyCommands.commands.length > 0) {
      return buildCommands(activeLazyCommands.commands)
    }
    if (!tunnelManager || !tunnelDevice) {
      return buildCommands([])
    }
    const inflight = commandsInflightRef.current
    if (inflight && inflight.key === commandsCacheKey) {
      const raw = await inflight.promise
      return buildCommands(raw)
    }
    setLazyCommandsState((prev) => ({
      key: commandsCacheKey,
      status: "loading",
      commands: prev.key === commandsCacheKey ? prev.commands : [],
    }))
    const promise = tunnelManager
      .getSessionCommands(tunnelDevice, sessionId)
      .then((loaded) => {
        setLazyCommandsState({ key: commandsCacheKey, status: "loaded", commands: loaded })
        return loaded
      })
      .catch(() => {
        setLazyCommandsState((prev) => ({
          key: commandsCacheKey,
          status: "error",
          commands: prev.key === commandsCacheKey ? prev.commands : [],
        }))
        return [] as CommandDescriptor[]
      })
      .finally(() => {
        if (commandsInflightRef.current?.promise === promise) {
          commandsInflightRef.current = null
        }
      })
    commandsInflightRef.current = { key: commandsCacheKey, promise }
    const raw = await promise
    return buildCommands(raw)
  }, [activeLazyCommands, buildCommands, commandsCacheKey, sessionCommands, sessionId, tunnelDevice, tunnelManager])

  const queueActions = useMemo<SessionQueueActions>(
    () => ({
      onSteer: (q: QueuedMessage) =>
        tunnelManager && tunnelDevice && void call(() => tunnelManager.steerQueued(tunnelDevice, sessionId, q.client_msg_id)),
      onRemove: (q: QueuedMessage) =>
        tunnelManager && tunnelDevice && void call(() => tunnelManager.cancelQueued(tunnelDevice, sessionId, q.client_msg_id)),
      onEdit: (q: QueuedMessage) => {
        if (!tunnelManager || !tunnelDevice) return
        void call(async () => {
          await tunnelManager.cancelQueued(tunnelDevice, sessionId, q.client_msg_id)
          onInjectText(q.content)
          // Its files are already on the device: they come back as ready chips (preserving device file_ref flags).
          if (q.attachments?.length) {
            drafts.restore(
              q.attachments.map((att) => ({
                path: att.path,
                name: att.name,
                mime: att.mime,
                size: att.size,
                ...(att.type === "file" && att.isFileRef ? { isFileRef: true } : {}),
              }))
            )
          }
        })
      },
    }),
    [call, drafts, onInjectText, sessionId, tunnelDevice, tunnelManager]
  )

  return {
    handleSubmit,
    commands,
    commandsLoading,
    requestCommands,
    queueActions,
  }
}
