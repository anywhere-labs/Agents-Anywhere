"use client"

/**
 * Right SidePanel "Terminal" view (`sidepanel.view` key `"terminal"`):
 * attaches to a conversation's remembered device terminal (or spawns a fresh one in `cwd`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { FolderXIcon, LoaderCircleIcon, PlusIcon, SquareTerminalIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Button } from "@/components/ui/button"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { isMissingCwdRpcError, isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { clientLabel } from "@/lib/terminal/label"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import type { DeviceRecord, TerminalInfo } from "@/lib/types/v3"
import { isWorktreePath, projectCwdOf, projectName, tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/**
 * Where a terminal tab remembers the device terminal it attached: per conversation and per tab.
 * Without `tabId` it is the key used before tabs existed, still read by a conversation's first terminal tab.
 */
export const terminalStorageKey = (deviceId: string, sessionId: string, tabId?: string) =>
  tabId
    ? `aa-v3.conv-terminal.${deviceId}.${sessionId}.${tabId}`
    : `aa-v3.conv-terminal.${deviceId}.${sessionId}`

export function ConversationTerminal({
  tunnelManager,
  device,
  sessionId,
  cwd,
  tabId,
  active,
  terminalId,
  onTerminal,
  onMissingCwd,
  storageKey,
  legacyKey,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  cwd?: string
  tabId: string
  active: boolean
  terminalId?: string
  onTerminal: (terminalId: string | null) => void
  onMissingCwd?: (cwd: string) => void
  storageKey: string
  legacyKey?: string
}) {
  const { t } = useI18n()
  const [info, setInfo] = useState<TerminalInfo | null>(null)
  const [created, setCreated] = useState(false)
  const [exited, setExited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [label] = useState(() =>
    typeof navigator === "undefined" ? "Web" : clientLabel(navigator.userAgent),
  )
  const transport = useMemo(
    () => (tunnelManager && device ? createMeshTerminalTransport(tunnelManager, device) : null),
    [device, tunnelManager],
  )

  const onTerminalRef = useRef(onTerminal)
  const onMissingCwdRef = useRef(onMissingCwd)
  const mountedRef = useRef(true)
  const creatingRef = useRef(false)
  const autoAttemptedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    onTerminalRef.current = onTerminal
    onMissingCwdRef.current = onMissingCwd
  })
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const create = useCallback(
    async (targetCwd = cwd) => {
      if (!tunnelManager || !device || creatingRef.current) return
      creatingRef.current = true
      if (mountedRef.current) {
        setBusy(true)
        setError(null)
        setMissingPath(null)
      }
      try {
        const term = await tunnelManager.createTerminal(
          device,
          targetCwd ? { cwd: targetCwd } : undefined,
        )
        window.sessionStorage.setItem(storageKey, term.id)
        if (mountedRef.current) {
          setExited(false)
          setCreated(true)
          setInfo(term)
        }
        onTerminalRef.current(term.id)
      } catch (err) {
        if (!mountedRef.current) return
        if (targetCwd && (isMissingCwdRpcError(err) || isMissingPathRpcError(err))) {
          setMissingPath(targetCwd)
          if (targetCwd === cwd) onMissingCwdRef.current?.(targetCwd)
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        creatingRef.current = false
        if (mountedRef.current) setBusy(false)
      }
    },
    [cwd, device, storageKey, tunnelManager],
  )

  // Re-attach the terminal this tab used before (if still running), else automatically spawn one when active.
  useEffect(() => {
    if (!tunnelManager || !device || device.presence !== "online") return
    if (info && !exited) return
    let alive = true
    const saved =
      terminalId ??
      window.sessionStorage.getItem(storageKey) ??
      (legacyKey ? window.sessionStorage.getItem(legacyKey) : null)
    const attemptKey = `${device.id}:${sessionId}:${tabId}`
    const maybeAutoCreate = () => {
      if (!active || exited || creatingRef.current || autoAttemptedKeyRef.current === attemptKey) {
        return
      }
      autoAttemptedKeyRef.current = attemptKey
      void create()
    }
    if (!saved) {
      maybeAutoCreate()
      return
    }
    void Promise.resolve()
      .then(() => {
        if (!alive) return null
        setChecking(true)
        return tunnelManager.listTerminals(device)
      })
      .then((res) => {
        if (!alive || !res) return
        const found = res.terminals.find((x) => x.id === saved && x.running)
        if (found) {
          window.sessionStorage.setItem(storageKey, found.id)
          setInfo(found)
          if (found.id !== terminalId) onTerminalRef.current(found.id)
        } else {
          window.sessionStorage.removeItem(storageKey)
          if (legacyKey && window.sessionStorage.getItem(legacyKey) === saved) {
            window.sessionStorage.removeItem(legacyKey)
          }
          if (terminalId === saved) onTerminalRef.current(null)
          maybeAutoCreate()
        }
      })
      .catch(() => {
        if (!alive) return
        maybeAutoCreate()
      })
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [active, create, device, exited, info, legacyKey, sessionId, storageKey, tabId, terminalId, tunnelManager])

  const reopen = async () => {
    if (device) {
      window.sessionStorage.removeItem(storageKey)
      if (legacyKey) window.sessionStorage.removeItem(legacyKey)
    }
    onTerminalRef.current(null)
    setInfo(null)
    setExited(false)
    await create()
  }

  const terminalErrorItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active || !error) return []
    return [
      {
        id: `panel-terminal-error-${tabId}`,
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.terminalFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading: busy,
          onClick: () => void create(),
        },
      },
    ]
  }, [active, busy, create, error, t, tabId])

  const hasStatusScope = useStatusCapsuleNotice(`panel-terminal-${tabId}`, terminalErrorItems, 60)

  if (!device || device.presence !== "online") {
    return <p className="p-4 text-sm text-muted-foreground">{t("panel.offline")}</p>
  }
  if (!info || !transport) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        {missingPath ? (
          <div role="alert" className="w-full max-w-xs space-y-3 rounded-2xl bg-card p-4 text-left">
            <div className="flex items-start gap-2.5">
              <FolderXIcon className="mt-0.5 size-4 shrink-0 stroke-[1.5] text-muted-foreground" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {isWorktreePath(missingPath) ? t("panel.worktreeMissingTitle") : t("panel.cwdMissingTitle")}
                </p>
                <p className="text-xs leading-relaxed wrap-break-word text-muted-foreground">
                  {isWorktreePath(missingPath)
                    ? t("panel.worktreeMissingDesc", { cwd: tildePath(missingPath) })
                    : t("panel.cwdMissingDesc", { cwd: tildePath(missingPath) })}
                </p>
              </div>
            </div>
            {isWorktreePath(missingPath) && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void create(projectCwdOf(missingPath))}
              >
                {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
                {t("panel.openTerminalInRepo", { name: projectName(projectCwdOf(missingPath)) })}
              </Button>
            )}
          </div>
        ) : busy || checking ? (
          <>
            <LoaderCircleIcon className="size-6 animate-spin stroke-[1.5] text-muted-foreground" />
            <p className="text-xs text-muted-foreground">{t("panel.startingTerminal")}</p>
          </>
        ) : (
          <>
            <SquareTerminalIcon className="size-7 stroke-[1.5] text-muted-foreground" />
            <p className="text-xs text-muted-foreground">{t("panel.terminalHint")}</p>
            <Button size="sm" disabled={busy} onClick={() => void create()}>
              {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
              {t("devices.createTerminal")}
            </Button>
          </>
        )}
        {!hasStatusScope && error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TerminalView
        key={info.id}
        info={info}
        transport={transport}
        initialMode={created ? "control" : "view"}
        label={label}
        onExit={() => {
          window.sessionStorage.removeItem(storageKey)
          onTerminal(null)
          setExited(true)
        }}
        fill
        className="min-h-0 flex-1"
      />
      {exited && (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-card px-3 py-2 text-xs text-muted-foreground">
          <span>{t("panel.terminalExited")}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void reopen()}>
            {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
            {t("panel.reopenTerminal")}
          </Button>
        </div>
      )}
    </div>
  )
}
