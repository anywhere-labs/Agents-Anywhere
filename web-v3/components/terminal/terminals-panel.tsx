"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CircleAlertIcon, LoaderCircleIcon, PlusIcon, RefreshCwIcon, TerminalIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import { openContextMenu } from "@/lib/platform/context-menu"
import { clientLabel } from "@/lib/terminal/label"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import type { DeviceRecord, TerminalInfo } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** Terminals tab of the device page: list, create / close, and the attached xterm.js view. */
export function TerminalsPanel({
  tunnelManager,
  device,
  defaultCwd,
  openNew = false,
  onNewOpened,
}: {
  tunnelManager: DeviceTunnelManager | null
  /** Must be referentially stable across presence heartbeats (see the device page). */
  device: TunnelDevice | null
  defaultCwd?: string
  /** Open a new terminal right away (to paste a command into), once; `onNewOpened` takes the wish back. */
  openNew?: boolean
  onNewOpened?: () => void
}) {
  const { t } = useI18n()
  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // The terminal this page just created attaches with mode=control; any other attach starts as a viewer.
  const [createdId, setCreatedId] = useState<string | null>(null)
  const [label] = useState(() => (typeof navigator === "undefined" ? "Web" : clientLabel(navigator.userAgent)))

  const online = device?.presence === "online"

  const load = useCallback(async () => {
    if (!tunnelManager || !device || device.presence === "offline") {
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listTerminals(device)
      setTerminals(res.terminals)
      setActiveId((prev) => {
        if (prev && res.terminals.some((term) => term.id === prev)) return prev
        const firstRunning = res.terminals.find((term) => term.running)
        return firstRunning?.id ?? res.terminals[0]?.id ?? null
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg)
    } finally {
      setLoading(false)
    }
  }, [device, tunnelManager])

  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      if (online) {
        void load()
      } else {
        setLoading(false)
        setError(null)
      }
    })
    return () => {
      active = false
    }
  }, [load, online])

  // Controllers, viewers and exits change while the list is open: refresh it every 10 s while the page is visible
  // (quietly; a failed poll keeps the last list, but auth/pairing errors halt polling immediately).
  useEffect(() => {
    if (!online || !tunnelManager || !device) return
    let alive = true
    let inFlight = false
    const poll = () => {
      if (!alive || inFlight || document.visibilityState !== "visible") return
      inFlight = true
      void tunnelManager
        .listTerminals(device)
        .then((res) => {
          if (alive) setTerminals(res.terminals)
        })
        .catch((err) => {
          if (!alive) return
          if (
            err instanceof PairingError ||
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403))
          ) {
            alive = false
            window.clearInterval(timer)
          }
        })
        .finally(() => {
          inFlight = false
        })
    }
    const timer = window.setInterval(poll, 10_000)
    document.addEventListener("visibilitychange", poll)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", poll)
    }
  }, [device, online, tunnelManager])

  // The attached view's live control frames are the truth for its own row; a new generation (someone claimed or
  // released) also refreshes the whole list, since viewer counts and other rows may have moved with it.
  const lastGeneration = useRef(new Map<string, number>())
  const handleControl = useCallback(
    (id: string, control: { controller: TerminalInfo["controller"]; generation: number }) => {
      setTerminals((prev) =>
        prev.map((term) =>
          term.id === id ? { ...term, controller: control.controller, generation: control.generation } : term
        )
      )
      const seen = lastGeneration.current.get(id)
      lastGeneration.current.set(id, control.generation)
      if (seen !== undefined && seen !== control.generation) void load()
    },
    [load]
  )

  const transport = useMemo(
    () => (tunnelManager && device ? createMeshTerminalTransport(tunnelManager, device) : null),
    [device, tunnelManager]
  )

  const handleCreate = async () => {
    if (!tunnelManager || !device) return
    try {
      const created = await tunnelManager.createTerminal(device, defaultCwd ? { cwd: defaultCwd } : undefined)
      setCreatedId(created.id)
      setActiveId(created.id)
      setTerminals((prev) => [...prev.filter((term) => term.id !== created.id), created])
      void load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const openedNew = useRef(false)
  useEffect(() => {
    if (!openNew || !online || openedNew.current) return
    let alive = true
    queueMicrotask(() => {
      if (!alive || openedNew.current) return
      openedNew.current = true
      onNewOpened?.()
      void handleCreate()
    })
    return () => {
      alive = false
    }
  })
  useEffect(() => {
    if (!openNew) openedNew.current = false
  }, [openNew])

  const handleClose = async (id: string) => {
    if (!tunnelManager || !device) return
    try {
      await tunnelManager.closeTerminal(device, id)
      if (activeId === id) setActiveId(null)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const select = (id: string) => {
    if (id !== createdId) setCreatedId(null)
    setActiveId(id)
  }

  const active = terminals.find((term) => term.id === activeId) ?? null

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t("devices.tabTerminals")}</p>
        <div className="flex items-center gap-1.5">
          <Button size="icon-sm" variant="ghost" aria-label={t("terminal.refresh")} disabled={!online || loading} onClick={() => void load()}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
          <Button size="sm" disabled={!online || Boolean(error)} onClick={() => void handleCreate()}>
            <PlusIcon className="size-3.5" />
            {t("devices.createTerminal")}
          </Button>
        </div>
      </div>

      {!online ? (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <TerminalIcon className="size-7 stroke-[1.5] text-muted-foreground" />
          <p className="mt-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
        </div>
      ) : loading && terminals.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <LoaderCircleIcon className="size-4 animate-spin" />
          <span>{t("common.loading")}</span>
        </div>
      ) : error && terminals.length === 0 ? (
        <div role="alert" className="flex flex-col items-center justify-center py-16 text-center">
          <CircleAlertIcon className="size-7 stroke-[1.5] text-destructive" />
          <p className="mt-3 text-sm font-medium text-foreground">{t("devices.terminalsLoadFailed")}</p>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">{error}</p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => void load()}>
            <RefreshCwIcon className="size-3.5" />
            {t("wb.retry")}
          </Button>
        </div>
      ) : terminals.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <TerminalIcon className="size-7 stroke-[1.5] text-muted-foreground" />
          <p className="mt-3 text-sm text-muted-foreground">{t("devices.noTerminals")}</p>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-3">
          <div className="min-w-0 max-w-full space-y-2 overflow-hidden rounded-card bg-card p-4">
            {terminals.map((term) => (
              <div
                key={term.id}
                onContextMenu={(e) => {
                  const copy = (val: string) =>
                    void navigator.clipboard
                      ?.writeText(val)
                      .then(() => toast.success(t("common.copied")))
                      .catch(() => toast.error(t("common.copyFailed")))
                  openContextMenu(e, [
                    {
                      id: "switch",
                      label: t("contextMenu.switchTerminal"),
                      icon: "terminal",
                      disabled: term.id === activeId,
                      onSelect: () => select(term.id),
                    },
                    {
                      id: "copy-id",
                      label: t("contextMenu.copyTerminalId"),
                      icon: "copy",
                      onSelect: () => copy(term.id),
                    },
                    term.cwd
                      ? {
                          id: "copy-cwd",
                          label: t("panel.copyPath"),
                          icon: "folder",
                          onSelect: () => copy(term.cwd),
                        }
                      : null,
                    { type: "separator" },
                    {
                      id: "close",
                      label: t("terminal.closeTerminal"),
                      icon: "trash",
                      destructive: true,
                      onSelect: () => void handleClose(term.id),
                    },
                  ])
                }}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-xl bg-background px-3 py-2",
                  term.id === activeId && "bg-surface-raised"
                )}
              >
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => select(term.id)}>
                  <p className="truncate font-mono text-xs font-medium text-foreground">
                    {term.title?.trim() || `${term.shell} · ${term.id.slice(0, 8)}`}
                  </p>
                  <p className="truncate font-mono text-xs text-muted-foreground">{term.cwd}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {!term.running && <Badge variant="secondary">{t("terminal.exitedBadge")}</Badge>}
                    {term.mode !== "pty" && <Badge variant="warning">{term.mode}</Badge>}
                    {term.controller && (
                      <span className="truncate">{t("terminal.controlledBy", { name: term.controller.label })}</span>
                    )}
                    {term.viewers > 0 && (
                      <span className="tabular-nums">{t("terminal.viewers", { count: term.viewers })}</span>
                    )}
                  </div>
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("terminal.closeTerminal")}
                  onClick={() => void handleClose(term.id)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>

          <div className="min-w-0 max-w-full overflow-hidden rounded-card bg-card p-3 lg:col-span-2">
            {active && transport ? (
              <TerminalView
                key={active.id}
                info={active}
                transport={transport}
                initialMode={active.id === createdId ? "control" : "view"}
                label={label}
                onControl={(control) => handleControl(active.id, control)}
                onExit={() => void load()}
              />
            ) : (
              <p className="py-16 text-center text-sm text-muted-foreground">{t("terminal.selectToAttach")}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
