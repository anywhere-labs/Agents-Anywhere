"use client"

// Workbench-wide floating status capsule for non-session pages (devices, new conversation, Drive, Orches, etc.).
// Session routes mount their own unified SessionStatusCapsule so there is never a duplicate pill.
import { useEffect, useMemo, useRef, useState } from "react"
import { usePathname } from "next/navigation"

import { useI18n } from "@/components/i18n-provider"
import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleItems } from "@/components/workbench/status-capsule-context"
import { useBrowserOnline, useForegroundWake } from "@/hooks/use-browser-online"
import { useWorkbench } from "@/lib/state/workbench-context"

const RECONNECT_DEBOUNCE_MS = 400
const RECOVERED_FLASH_MS = 1600

export function GlobalStatusCapsule() {
  const pathname = usePathname()
  const { t } = useI18n()
  const {
    activeAccount,
    meshConnected,
    meshReconnecting,
    meshReconnectAttempt,
    meshError,
    retryMesh,
  } = useWorkbench()
  const browserOnline = useBrowserOnline()
  const pageItems = useStatusCapsuleItems()
  useForegroundWake()

  // Suppress on conversation routes where SessionPage mounts its own unified status capsule.
  const suppressed = pathname.startsWith("/sessions/")
  const hasCloudAccount = Boolean(activeAccount)
  const needsReconnectPill = hasCloudAccount && browserOnline && meshReconnecting

  // Debounce the reconnecting pill so brief <400ms background resumes never flash.
  const [showReconnecting, setShowReconnecting] = useState(false)
  useEffect(() => {
    if (!needsReconnectPill) {
      const id = window.setTimeout(() => setShowReconnecting(false), 0)
      return () => window.clearTimeout(id)
    }
    const id = window.setTimeout(() => setShowReconnecting(true), RECONNECT_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [needsReconnectPill])

  // Show a brief "Reconnected" confirmation after an actual visible interruption recovers.
  const wasInterruptedRef = useRef(false)
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  useEffect(() => {
    const interrupted = !browserOnline || (hasCloudAccount && (meshReconnecting || Boolean(meshError)))
    if (interrupted) {
      wasInterruptedRef.current = true
      return
    }
    if (wasInterruptedRef.current && browserOnline && (!hasCloudAccount || meshConnected)) {
      wasInterruptedRef.current = false
      const showTimer = window.setTimeout(() => setReconnectedFlash(true), 0)
      const hideTimer = window.setTimeout(() => setReconnectedFlash(false), RECOVERED_FLASH_MS)
      return () => {
        window.clearTimeout(showTimer)
        window.clearTimeout(hideTimer)
      }
    }
  }, [browserOnline, hasCloudAccount, meshConnected, meshError, meshReconnecting])

  const items = useMemo<StatusCapsuleItem[]>(() => {
    if (suppressed) return []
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
      list.push({
        id: "mesh-reconnecting",
        tone: "info",
        icon: "reconnecting",
        label: t("statusCapsule.reconnecting"),
        detail:
          meshReconnectAttempt > 0
            ? t("statusCapsule.reconnectingAttempt", { attempt: meshReconnectAttempt })
            : undefined,
        technicalDetail: meshError ?? undefined,
        action: {
          label: t("statusCapsule.retryNow"),
          onClick: retryMesh,
        },
      })
    } else if (hasCloudAccount && meshError && !meshConnected) {
      list.push({
        id: "mesh-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.serverDisconnected"),
        technicalDetail: meshError,
        action: {
          label: t("statusCapsule.retryNow"),
          onClick: retryMesh,
        },
      })
    } else if (reconnectedFlash && pageItems.length === 0) {
      list.push({
        id: "mesh-reconnected",
        tone: "success",
        icon: "reconnected",
        label: t("statusCapsule.reconnected"),
      })
    }
    if (pageItems.length > 0) {
      const seen = new Set(list.map((i) => i.id))
      for (const item of pageItems) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          list.push(item)
        }
      }
    }
    return list
  }, [
    browserOnline,
    hasCloudAccount,
    meshConnected,
    meshError,
    meshReconnectAttempt,
    pageItems,
    reconnectedFlash,
    retryMesh,
    showReconnecting,
    suppressed,
    t,
  ])

  if (suppressed || items.length === 0) return null
  return <StatusCapsule items={items} className="md:top-[calc(0.75rem+env(safe-area-inset-top,0px))]" />
}
