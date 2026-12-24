"use client"

/**
 * Memoized `ThreadEnv` builder and remote-loopback link handler hook for `SessionWorkspacePage`.
 * Connects thread clicks (file refs, subagents, mentions, loopback links, approvals, rewind,
 * regenerate, fork, export, and AAP slots) to the session's side panel, router, and device tunnel.
 */
import { useRouter } from "next/navigation"
import { useMemo } from "react"
import { toast } from "sonner"

import type { ThreadEnv } from "@/components/conversation/env"
import { useRemoteLoopbackLink } from "@/components/conversation/remote-loopback-dialog"
import { useI18n } from "@/components/i18n-provider"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { loadDeviceImage, sentPreview } from "@/lib/attachments/previews"
import { driveRefHref } from "@/lib/drive/refs"
import { resolveOpenTarget } from "@/lib/file-refs"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { openExternalUrl } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { TimelineStore } from "@/lib/timeline/store"
import { isSharedDevice, type DeviceRecord, type Session } from "@/lib/types/v3"
import { detectClientAuthorPlatform, isOtherUserMessage, resolveMessageAuthorLabel } from "@/lib/workbench/authors"
import type { TunnelDevice } from "@/lib/workbench/device-info"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { resolveDevicePath, sessionHref } from "@/lib/workbench/tree"

import type { RewindTargetState } from "./types"

export interface UseSessionThreadEnvParams {
  deviceId: string
  sessionId: string
  device: DeviceRecord | null
  tunnelDevice: TunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  offline: boolean
  session: Session | null
  cwd?: string
  store: TimelineStore
  imageRefreshEpoch: number
  canFork: boolean
  canRewind: boolean
  lockedByOtherWriter: boolean
  providerUnavailable: boolean
  call: <T>(task: () => Promise<T>, ok?: string) => Promise<T | undefined>
  copy: (text: string) => void
  forkAt: (messageId: string) => void
  runRewind: (target: { id: string; content?: string }, mode?: "conversation" | "both") => void
  openPathInPanel: (path: string, line?: number) => void
  openSubagentInPanel: (subagentId: string, title?: string) => void
  openBrowserUrlInPanel: (url: string) => void
  onInjectFollowup: (prompt: string) => void
  onRequestRewind: (target: RewindTargetState) => void
  onOpenExportContext: () => void
}

export function useSessionThreadEnv({
  deviceId,
  sessionId,
  device,
  tunnelDevice,
  tunnelManager,
  offline,
  session,
  cwd,
  store,
  imageRefreshEpoch,
  canFork,
  canRewind,
  lockedByOtherWriter,
  providerUnavailable,
  call,
  copy,
  forkAt,
  runRewind,
  openPathInPanel,
  openSubagentInPanel,
  openBrowserUrlInPanel,
  onInjectFollowup,
  onRequestRewind,
  onOpenExportContext,
}: UseSessionThreadEnvParams) {
  const router = useRouter()
  const { t } = useI18n()
  const { navigateAppRoute } = useWorkbenchUi()
  const { activeAccount, clientIdentity, isLocalDevice } = useWorkbench()

  const remoteLoopback = useRemoteLoopbackLink({
    deviceName: device?.name ?? deviceId,
    isLocalDevice: Boolean(device?.is_local || isLocalDevice(deviceId)),
    deviceOnline: !offline,
    serverUrl: activeAccount?.serverUrl,
    tunnelManager,
    tunnelDevice,
    onOpenOriginal: openExternalUrl,
    onOpenPreview: (_preview, sourceUrl) => openBrowserUrlInPanel(sourceUrl),
    onNotifyExisting: (name) => toast.success(t("loopbackPrompt.openedExisting", { device: name })),
  })
  const openLoopbackUrl = remoteLoopback.openUrl

  const sessionMetaId = session?.id
  const sessionMetaAgent = session?.agent
  const sessionMetaCwd = session?.cwd
  const sessionMetaTitle = session?.title
  const myName = activeAccount?.user.display_name ?? ""
  const myId = activeAccount?.user.id
  const myPub = clientIdentity?.publicKey
  const sharedDevice = Boolean(device && isSharedDevice(device))
  const sharedOwnerName = sharedDevice ? (device?.owner_display_name ?? null) : null
  const currentAuthorPlatform = useMemo(() => detectClientAuthorPlatform(), [])

  const threadEnv = useMemo<ThreadEnv>(
    () => ({
      me: myName,
      whoIs: (author, authorPlatform, authorUserId, authorName) =>
        resolveMessageAuthorLabel({
          author,
          authorPlatform,
          authorUserId,
          authorName,
          currentPlatform: currentAuthorPlatform,
          myUserId: myId,
          myClientId: clientIdentity?.clientId,
          myPublicKey: myPub,
          isSharedDevice: sharedDevice,
          sharedOwnerName,
          t,
        }),
      isOtherUser: (author, authorUserId) =>
        isOtherUserMessage({
          author,
          authorUserId,
          myUserId: myId,
          isSharedDevice: sharedDevice,
        }),
      // Approvals are answered in the dock above the composer; the thread marks the waiting tool call.
      approvals: "host",
      reduceMotion: false,
      imageSrc: (path, _mime, _name, opts) => (opts?.cacheBust ? "" : (sentPreview(path) ?? "")),
      loadImage:
        tunnelManager && tunnelDevice
          ? (path, mime, opts) => {
              if (opts?.force) {
                sharedFilePreviewCache.delete(tunnelDevice.id, path)
              }
              return loadDeviceImage(tunnelManager, tunnelDevice, path, mime, opts)
            }
          : undefined,
      imageRefreshEpoch,
      answer: (requestId, optionId, input) => {
        if (!tunnelManager || !tunnelDevice) return
        void call(() =>
          tunnelManager.interactSession(tunnelDevice, {
            session_id: sessionId,
            interaction_id: requestId,
            action_id: optionId,
            ...(input !== undefined ? { input } : {}),
          })
        )
      },
      open: (target) => {
        const resolved = resolveOpenTarget(target, cwd)
        if (resolved.kind === "app_route") {
          navigateAppRoute(resolved.route)
          return
        }
        if (resolved.kind === "drive") {
          router.push(driveRefHref(resolved.ref))
          return
        }
        if (resolved.kind === "url") {
          openLoopbackUrl(resolved.url)
          return
        }
        if (resolved.path) {
          openPathInPanel(resolved.path, resolved.line)
        }
      },
      openSubagent: (subagentId, title) => {
        openSubagentInPanel(subagentId, title)
      },
      sendFollowup:
        lockedByOtherWriter || providerUnavailable
          ? undefined
          : (prompt) => {
              onInjectFollowup(prompt)
            },
      openThread: (threadId) => {
        router.push(sessionHref(deviceId, threadId))
      },
      canOpenMention: (mention) =>
        mention.kind === "session" ||
        mention.kind === "device" ||
        (mention.kind === "file" && !mention.isDir && mention.deviceId === deviceId),
      openMention: (mention) => {
        if (mention.kind === "session") {
          router.push(sessionHref(mention.deviceId, mention.sessionId))
        } else if (mention.kind === "device") {
          router.push(`/devices/${encodeURIComponent(mention.deviceId)}`)
        } else if (mention.kind === "file" && !mention.isDir && mention.deviceId === deviceId) {
          openPathInPanel(resolveDevicePath(mention.path, cwd))
        }
      },
      copy,
      rewind: canRewind
        ? (messageId, filesRestorable) => {
            onRequestRewind({ id: messageId, filesRestorable, restoreFiles: false })
          }
        : undefined,
      regenerate: canRewind
        ? (messageId) => {
            const s = store.get()
            const index = s.messages.findIndex((m) => m.id === messageId)
            const message = s.messages[index]
            if (!message || message.role !== "user") return
            const content = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("")
            if (!content.trim()) return
            if (index > 0 || s.has_more) {
              onRequestRewind({
                id: messageId,
                content,
                filesRestorable: message.files_restorable,
                restoreFiles: false,
              })
            } else {
              runRewind({ id: messageId, content }, "conversation")
            }
          }
        : undefined,
      fork: canFork ? forkAt : undefined,
      exportContext: onOpenExportContext,
      getSlot:
        tunnelManager && tunnelDevice
          ? (slotId) => tunnelManager.getSlot(tunnelDevice, sessionId, slotId)
          : undefined,
      watchSlot:
        tunnelManager && tunnelDevice
          ? (slotId, signal) => tunnelManager.watchSlot(tunnelDevice, sessionId, slotId, signal)
          : undefined,
      sessionMeta:
        sessionMetaId && sessionMetaAgent !== undefined
          ? { id: sessionMetaId, agent: sessionMetaAgent, cwd: sessionMetaCwd ?? "", title: sessionMetaTitle ?? "" }
          : undefined,
      isLocalDevice: Boolean(device?.is_local || isLocalDevice(deviceId)),
    }),
    [
      call,
      canFork,
      canRewind,
      clientIdentity?.clientId,
      copy,
      currentAuthorPlatform,
      cwd,
      device?.is_local,
      deviceId,
      forkAt,
      imageRefreshEpoch,
      isLocalDevice,
      lockedByOtherWriter,
      myId,
      myName,
      myPub,
      navigateAppRoute,
      onInjectFollowup,
      onOpenExportContext,
      onRequestRewind,
      openLoopbackUrl,
      openPathInPanel,
      openSubagentInPanel,
      providerUnavailable,
      router,
      runRewind,
      sessionId,
      sessionMetaAgent,
      sessionMetaCwd,
      sessionMetaId,
      sessionMetaTitle,
      sharedDevice,
      sharedOwnerName,
      store,
      t,
      tunnelDevice,
      tunnelManager,
    ]
  )

  return { threadEnv, remoteLoopback }
}
