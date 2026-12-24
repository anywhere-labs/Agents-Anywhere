"use client"

/**
 * Floating top status capsule for a conversation session: surfaces network offline, debounced
 * reconnection, brief reconnected confirmation, terminal connection/mesh errors, off-screen
 * pending approval jump pills, partial history load failures, offline read-only, and missing CWD.
 */
import { useEffect, useMemo, useRef, useState } from "react"

import { useI18n } from "@/components/i18n-provider"
import { useMessageScroller } from "@/components/ui/message-scroller"
import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useBrowserOnline } from "@/hooks/use-browser-online"
import { isDesktopApp } from "@/lib/platform/desktop"
import { isWorktreePath, tildePath } from "@/lib/workbench/tree"

import type { SessionConnectError } from "./types"

const RECONNECT_PILL_DEBOUNCE_MS = 350
const RECONNECTED_FLASH_MS = 1600

export interface SessionStatusCapsuleProps {
  hasMessages: boolean
  offline: boolean
  reconnecting: boolean
  reconnectAttempt: number
  connectError: SessionConnectError | null
  meshConnected: boolean
  meshReconnecting: boolean
  meshReconnectAttempt: number
  meshError: string | null
  canNormalFallback: boolean
  loadFailed: boolean
  loadError?: string
  missingCwd: string | null
  blockingPendingCount: number
  pendingApprovalsLabel?: string
  onRetry: () => void
  onNormalFallback: () => void
}

export function SessionStatusCapsule({
  hasMessages,
  offline,
  reconnecting,
  reconnectAttempt,
  connectError,
  meshConnected,
  meshReconnecting,
  meshReconnectAttempt,
  meshError,
  canNormalFallback,
  loadFailed,
  loadError,
  missingCwd,
  blockingPendingCount,
  pendingApprovalsLabel,
  onRetry,
  onNormalFallback,
}: SessionStatusCapsuleProps) {
  const { t } = useI18n()
  const browserOnline = useBrowserOnline()
  const { atEnd, scrollToEnd } = useMessageScroller()

  const activeReconnecting = browserOnline && !offline && (reconnecting || meshReconnecting)
  const [showReconnecting, setShowReconnecting] = useState(false)
  useEffect(() => {
    if (!activeReconnecting) {
      const id = window.setTimeout(() => setShowReconnecting(false), 0)
      return () => window.clearTimeout(id)
    }
    const id = window.setTimeout(() => setShowReconnecting(true), RECONNECT_PILL_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [activeReconnecting])

  const wasInterruptedRef = useRef(false)
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  useEffect(() => {
    const interrupted =
      !browserOnline ||
      reconnecting ||
      meshReconnecting ||
      Boolean(connectError) ||
      Boolean(meshError && !meshConnected)
    if (interrupted) {
      wasInterruptedRef.current = true
      return
    }
    if (wasInterruptedRef.current && !offline) {
      wasInterruptedRef.current = false
      const showTimer = window.setTimeout(() => setReconnectedFlash(true), 0)
      const hideTimer = window.setTimeout(() => setReconnectedFlash(false), RECONNECTED_FLASH_MS)
      return () => {
        window.clearTimeout(showTimer)
        window.clearTimeout(hideTimer)
      }
    }
  }, [browserOnline, connectError, meshConnected, meshError, meshReconnecting, offline, reconnecting])

  const items = useMemo<StatusCapsuleItem[]>(() => {
    const list: StatusCapsuleItem[] = []

    if (!browserOnline) {
      list.push({
        id: "browser-offline",
        tone: "neutral",
        icon: "offline",
        label: t("statusCapsule.networkOffline"),
        detail: t("statusCapsule.networkOfflineDetail"),
      })
    } else if (showReconnecting) {
      const attempt = Math.max(reconnectAttempt, meshReconnectAttempt)
      list.push({
        id: "session-reconnecting",
        tone: "info",
        icon: "reconnecting",
        label: t("statusCapsule.reconnecting"),
        detail:
          attempt > 0
            ? t("statusCapsule.reconnectingAttempt", { attempt })
            : undefined,
        technicalDetail: connectError?.message ?? meshError ?? undefined,
        action: {
          label: t("statusCapsule.retryNow"),
          onClick: onRetry,
        },
      })
    } else if (
      connectError &&
      hasMessages &&
      connectError.code !== "e2e_not_paired" &&
      connectError.code !== "tunnel_revoked"
    ) {
      const isLocallyLocked = connectError.code === "e2e_required_locally"
      list.push({
        id: "session-connect-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.connectionLost"),
        detail: isLocallyLocked
          ? t(isDesktopApp() ? "devices.locallyLockedErrorDesktop" : "devices.locallyLockedError")
          : undefined,
        technicalDetail: isLocallyLocked ? undefined : connectError.message,
        action:
          isLocallyLocked && canNormalFallback
            ? { label: t("devices.normalFallbackAction"), onClick: onNormalFallback }
            : { label: t("statusCapsule.retryNow"), onClick: onRetry },
      })
    } else if (meshError && !meshConnected && !meshReconnecting && hasMessages) {
      list.push({
        id: "session-mesh-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.serverDisconnected"),
        technicalDetail: meshError,
        action: { label: t("statusCapsule.retryNow"), onClick: onRetry },
      })
    } else if (reconnectedFlash) {
      list.push({
        id: "session-reconnected",
        tone: "success",
        icon: "reconnected",
        label: t("statusCapsule.reconnected"),
      })
    }

    if (!atEnd && blockingPendingCount > 0) {
      list.push({
        id: "pending-approvals",
        tone: "warning",
        icon: "approval",
        label: pendingApprovalsLabel ?? t("statusCapsule.pendingApprovals", { count: blockingPendingCount }),
        badge: t("statusCapsule.jump"),
        directAction: () => scrollToEnd(true),
      })
    }

    if (loadFailed && hasMessages) {
      list.push({
        id: "load-partial-failed",
        tone: "warning",
        icon: "warning",
        label: t("statusCapsule.loadPartialFailed"),
        detail: t("conv.loadFailedPartial", { error: loadError ?? t("conv.loadFailedUnknown") }),
        action: { label: t("wb.retry"), onClick: onRetry },
      })
    }

    if (offline && hasMessages) {
      list.push({
        id: "device-offline",
        tone: "neutral",
        icon: "offline",
        label: t("statusCapsule.offlineReadOnly"),
        detail: t("conv.offlineReadOnly"),
      })
    }

    if (!offline && missingCwd) {
      const worktree = isWorktreePath(missingCwd)
      list.push({
        id: "missing-cwd",
        tone: "warning",
        icon: "warning",
        label: worktree ? t("statusCapsule.worktreeMissing") : t("statusCapsule.cwdMissing"),
        detail: worktree
          ? t("conv.worktreeMissing", { cwd: tildePath(missingCwd) })
          : t("conv.cwdMissing", { cwd: tildePath(missingCwd) }),
      })
    }

    return list
  }, [
    atEnd,
    blockingPendingCount,
    browserOnline,
    canNormalFallback,
    connectError,
    hasMessages,
    loadError,
    loadFailed,
    meshConnected,
    meshError,
    meshReconnectAttempt,
    meshReconnecting,
    missingCwd,
    offline,
    onNormalFallback,
    onRetry,
    pendingApprovalsLabel,
    reconnectAttempt,
    reconnectedFlash,
    scrollToEnd,
    showReconnecting,
    t,
  ])

  if (items.length === 0) return null
  return <StatusCapsule items={items} />
}
