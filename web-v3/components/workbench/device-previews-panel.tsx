"use client"

// Unified Device Port Previews Panel (`aa.v3.Previews`: `list_ports`, `list`, `open`, `update`, `close`, `watch`).
// Merges detected local TCP ports and active FRP preview tunnels into one calm switch-driven list:
//   - Each row has a self-explanatory Switch (ON = open private preview, OFF = close preview) with the
//     "Open preview" button right beside it when active.
//   - Manual port forwarding (`+`) and scan port-range settings (`SlidersHorizontal`) open compact dialogs
//     on demand so the main view stays uncluttered.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CircleAlertIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { SectionLabel } from "@/components/workbench/section-label"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { shallowEqual, useHostHttp, useHostMirror } from "@/lib/kernel"
import type {
  DeviceTunnelManager,
  ListeningPortInfo,
  PreviewInfo,
} from "@/lib/mesh/device-tunnel"
import { isNativeMobileBridgeActive, nativeOpenPreview } from "@/lib/mobile-embed/native-ui"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { guardImeFormEnter } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import {
  applyPreviewWatchEvent,
  createPreviewWatchState,
  type PreviewWatchState,
} from "@/lib/workbench/preview-events"
import {
  DEFAULT_PORT_RANGE,
  PORT_RANGE_PRESETS,
  readSavedPortRange,
  validatePortRange,
  writeSavedPortRange,
  type PortRange,
} from "@/lib/workbench/port-range"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

interface UnifiedPortRow {
  key: string
  port: number
  host: string
  processName: string | null
  listening: boolean
  preview: PreviewInfo | null
}

function isUnsupportedPortScanError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === "method_not_found") return true
  const msg = err instanceof Error ? err.message : String(err)
  return /method_not_found|list_ports/i.test(msg)
}

export function DevicePreviewsPanel({
  tunnelManager,
  device,
  online,
  encrypted,
  privateOnly = false,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  encrypted: boolean
  /** Collaborators on shared devices may only open private previews. */
  privateOnly?: boolean
}) {
  const { t, locale } = useI18n()
  const hostHttp = useHostHttp()
  const { hasAccount, localDeviceId } = useHostMirror(
    (s) => ({ hasAccount: s.accountId !== null, localDeviceId: s.localDeviceId }),
    shallowEqual
  )
  const desktopState = useOptionalWorkbench()?.desktopState ?? null
  const isLocal = Boolean(device && localDeviceId && device.id === localDeviceId)
  const offlineDesktop =
    (isDesktopApp() && !hasAccount) || (isLocal && isDesktopApp() && !desktopState?.status?.online)
  const frpAvailable = Boolean(device && online && !offlineDesktop)

  // ── Listening Ports State ──
  const [portRange, setPortRange] = useState<PortRange>(() => readSavedPortRange())
  const [rangeOpen, setRangeOpen] = useState(false)
  const [minPortDraft, setMinPortDraft] = useState(() => String(readSavedPortRange().min))
  const [maxPortDraft, setMaxPortDraft] = useState(() => String(readSavedPortRange().max))
  const [listeningPorts, setListeningPorts] = useState<ListeningPortInfo[]>([])
  const [portsLoading, setPortsLoading] = useState(false)
  const [portsError, setPortsError] = useState<string | null>(null)
  const [portsUnsupported, setPortsUnsupported] = useState(false)

  // ── FRP Previews State ──
  const [previewState, setPreviewState] = useState<PreviewWatchState>(() => createPreviewWatchState())
  const previews = previewState.previews
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [togglingKey, setTogglingKey] = useState<string | null>(null)
  const [visitingId, setVisitingId] = useState<string | null>(null)

  // ── Manual Add Dialog State ──
  const [addOpen, setAddOpen] = useState(false)
  const [portInput, setPortInput] = useState("")
  const [hostInput, setHostInput] = useState("127.0.0.1")
  const [titleInput, setTitleInput] = useState("")
  const [visibility, setVisibility] = useState<"private" | "public">("private")
  const [submitting, setSubmitting] = useState(false)

  const loadListeningPorts = useCallback(
    async (range: PortRange) => {
      if (!tunnelManager || !device || !online) return
      setPortsLoading(true)
      setPortsError(null)
      try {
        const res = await tunnelManager.listListeningPorts(device, {
          min_port: range.min,
          max_port: range.max,
        })
        setPortsUnsupported(false)
        setListeningPorts(res.ports)
      } catch (err) {
        if (isUnsupportedPortScanError(err)) {
          setPortsUnsupported(true)
          setListeningPorts([])
        } else {
          setPortsError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setPortsLoading(false)
      }
    },
    [device, online, tunnelManager]
  )

  const reloadPreviews = useCallback(async () => {
    if (!tunnelManager || !device || !frpAvailable) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listPreviews(device)
      setPreviewState((prev) => applyPreviewWatchEvent(prev, { type: "snapshot", previews: res.previews }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, frpAvailable, tunnelManager])

  const refreshAll = useCallback(() => {
    void loadListeningPorts(portRange)
    if (frpAvailable) void reloadPreviews()
  }, [frpAvailable, loadListeningPorts, portRange, reloadPreviews])

  useEffect(() => {
    if (!online || !device) {
      setListeningPorts([])
      setPortsError(null)
      setPortsLoading(false)
      return
    }
    void loadListeningPorts(portRange)
  }, [device, loadListeningPorts, online, portRange])

  useEffect(() => {
    if (!frpAvailable || !tunnelManager || !device) {
      setPreviewState(createPreviewWatchState())
      setError(null)
      setLoading(false)
      return
    }
    const abort = new AbortController()
    let active = true
    setPreviewState(createPreviewWatchState())
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        for await (const ev of tunnelManager.watchPreviews(device, abort.signal)) {
          if (!active || abort.signal.aborted) break
          setLoading(false)
          setPreviewState((prev) => applyPreviewWatchEvent(prev, ev, { updateStrategy: "prepend" }))
        }
      } catch (err) {
        if (!active || abort.signal.aborted) return
        setLoading(false)
        setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      active = false
      abort.abort()
    }
  }, [device, frpAvailable, tunnelManager])

  const openExternal = (url: string) => {
    if (isNativeMobileBridgeActive()) {
      nativeOpenPreview(url)
      return
    }
    const bridge = getDesktopBridge()
    if (bridge) {
      void bridge.openExternal(url)
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }

  const visitPreview = async (p: PreviewInfo) => {
    setVisitingId(p.preview_id)
    try {
      const targetUrl = await resolvePreviewOpenUrl({
        preview: p,
        hostHttp,
      })
      openExternal(targetUrl)
    } catch (err) {
      toast.error(
        t("previews.openInBrowserFailed", {
          error: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setVisitingId(null)
    }
  }

  const copyPreviewUrl = (url: string) => {
    void navigator.clipboard
      ?.writeText(url)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const applyPortRange = (nextMin: number, nextMax: number): boolean => {
    const valid = validatePortRange(nextMin, nextMax)
    if (!valid) {
      toast.error(t("previews.portRangeInvalid"))
      return false
    }
    setPortRange(valid)
    setMinPortDraft(String(valid.min))
    setMaxPortDraft(String(valid.max))
    writeSavedPortRange(valid)
    return true
  }

  const handleToggleRow = async (row: UnifiedPortRow, nextChecked: boolean) => {
    if (!tunnelManager || !device || !frpAvailable) return
    setTogglingKey(row.key)
    try {
      if (nextChecked) {
        const created = await tunnelManager.openPreview(device, {
          local_port: row.port,
          local_host: row.host || "127.0.0.1",
          visibility: "private",
          ...(row.processName ? { title: `${row.processName} :${row.port}` } : {}),
        })
        setPreviewState((prev) =>
          applyPreviewWatchEvent(prev, { type: "opened", preview: created }, { updateStrategy: "prepend" })
        )
        toast.success(t("previews.opened"))
      } else if (row.preview) {
        const id = row.preview.preview_id
        await tunnelManager.closePreview(device, id)
        setPreviewState((prev) => applyPreviewWatchEvent(prev, { type: "closed", preview_id: id }))
        toast.success(t("previews.closed"))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingKey((cur) => (cur === row.key ? null : cur))
    }
  }

  const handleManualOpen = async () => {
    if (!tunnelManager || !device || !frpAvailable) return
    const port = Number.parseInt(portInput.trim(), 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error(t("previews.invalidPort"))
      return
    }
    setSubmitting(true)
    try {
      const created = await tunnelManager.openPreview(device, {
        local_port: port,
        local_host: hostInput.trim() || "127.0.0.1",
        visibility: privateOnly ? "private" : visibility,
        ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
      })
      setPreviewState((prev) =>
        applyPreviewWatchEvent(prev, { type: "opened", preview: created }, { updateStrategy: "prepend" })
      )
      setPortInput("")
      setTitleInput("")
      setAddOpen(false)
      toast.success(t("previews.opened"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const toggleVisibility = async (p: PreviewInfo) => {
    if (!tunnelManager || !device || privateOnly) return
    const nextVis = p.visibility === "private" ? "public" : "private"
    try {
      const updated = await tunnelManager.updatePreview(device, {
        preview_id: p.preview_id,
        visibility: nextVis,
      })
      setPreviewState((prev) =>
        applyPreviewWatchEvent(prev, { type: "updated", preview: updated }, { updateStrategy: "in_place" })
      )
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClose = async (previewId: string) => {
    if (!tunnelManager || !device) return
    try {
      await tunnelManager.closePreview(device, previewId)
      setPreviewState((prev) => applyPreviewWatchEvent(prev, { type: "closed", preview_id: previewId }))
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  // Merge detected local ports and active FRP previews into a single stable port-sorted list.
  const rows = useMemo<UnifiedPortRow[]>(() => {
    const out: UnifiedPortRow[] = []
    const matchedPreviewIds = new Set<string>()
    const previewByPort = new Map<number, PreviewInfo>()
    for (const p of previews) {
      if (p.status !== "closed" && !previewByPort.has(p.local_port)) {
        previewByPort.set(p.local_port, p)
      }
    }
    for (const lp of listeningPorts) {
      const matched = previewByPort.get(lp.port) ?? null
      if (matched) matchedPreviewIds.add(matched.preview_id)
      out.push({
        key: matched ? `preview:${matched.preview_id}` : `port:${lp.port}`,
        port: lp.port,
        host: lp.host || "127.0.0.1",
        processName: lp.process_name ?? null,
        listening: true,
        preview: matched,
      })
    }
    for (const p of previews) {
      if (p.status === "closed" || matchedPreviewIds.has(p.preview_id)) continue
      out.push({
        key: `preview:${p.preview_id}`,
        port: p.local_port,
        host: p.local_host || "127.0.0.1",
        processName: null,
        listening: false,
        preview: p,
      })
    }
    out.sort((a, b) => a.port - b.port || a.key.localeCompare(b.key))
    return out
  }, [listeningPorts, previews])

  const previewCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!online) return []
    const list: StatusCapsuleItem[] = []
    if (error && rows.length > 0) {
      list.push({
        id: "device-previews-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.previewsLoadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading,
          onClick: () => void reloadPreviews(),
        },
      })
    }
    if (portsError && !portsUnsupported && rows.length > 0) {
      list.push({
        id: "device-ports-error",
        tone: "warning",
        icon: "warning",
        label: t("previews.runningPortsTitle"),
        technicalDetail: portsError,
        action: {
          label: t("wb.retry"),
          loading: portsLoading,
          onClick: () => void loadListeningPorts(portRange),
        },
      })
    }
    return list
  }, [error, loadListeningPorts, loading, online, portRange, portsError, portsLoading, portsUnsupported, reloadPreviews, rows.length, t])
  const hasStatusScope = useStatusCapsuleNotice("device-previews", previewCapsuleItems, 60)

  const busyLoading = portsLoading || loading

  if (!online) {
    return (
      <div className="flex flex-col items-center justify-center rounded-card bg-card py-16 text-center">
        <GlobeIcon className="size-7 stroke-[1.5] text-muted-foreground" />
        <p className="mt-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
      </div>
    )
  }

  const formatExpiry = (iso: string) =>
    t("previews.expiresAt", {
      time: new Date(iso).toLocaleTimeString(locale === "zh-CN" ? "zh-CN" : "en-US", {
        hour: "2-digit",
        minute: "2-digit",
      }),
    })

  return (
    <div className="space-y-4">
      {encrypted && !offlineDesktop && (
        <div className="flex items-start gap-2.5 rounded-2xl bg-card px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          <LockIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <p>{t("previews.encryptedNotice")}</p>
        </div>
      )}

      <section>
        <SectionLabel
          action={
            <div className="flex items-center gap-0.5">
              {frpAvailable && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("previews.manualTitle")}
                  title={t("previews.manualTitle")}
                  onClick={() => setAddOpen(true)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <PlusIcon className="size-3.5" />
                </Button>
              )}
              {!portsUnsupported && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("previews.portRangeLabel")}
                  title={`${t("previews.portRangeLabel")} (${portRange.min}–${portRange.max})`}
                  onClick={() => {
                    setMinPortDraft(String(portRange.min))
                    setMaxPortDraft(String(portRange.max))
                    setRangeOpen(true)
                  }}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <SlidersHorizontalIcon className="size-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.refresh")}
                title={t("common.refresh")}
                disabled={busyLoading}
                onClick={refreshAll}
                className="text-muted-foreground hover:text-foreground"
              >
                <RefreshCwIcon className={cn("size-3.5", busyLoading && "animate-spin")} />
              </Button>
            </div>
          }
        >
          <span className="flex items-center gap-1.5">
            <span>{t("previews.pageTitle")}</span>
            {!busyLoading && (
              <span className="font-normal tabular-nums opacity-70">· {rows.length}</span>
            )}
          </span>
        </SectionLabel>

        {!hasStatusScope && (error || portsError) && rows.length > 0 && (
          <div role="alert" className="mb-2 flex flex-wrap items-center justify-between gap-2 px-2 text-xs text-destructive">
            <span className="min-w-0 flex-1 break-words">{error || portsError}</span>
            <Button type="button" variant="outline" size="xs" onClick={refreshAll}>
              <RefreshCwIcon className="size-3" />
              {t("wb.retry")}
            </Button>
          </div>
        )}

        {busyLoading && rows.length === 0 ? (
          <div className="flex items-center justify-center gap-2 rounded-card bg-card py-14 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            <span>{t("common.loading")}</span>
          </div>
        ) : (error || portsError) && rows.length === 0 ? (
          <div role="alert" className="flex flex-col items-center justify-center rounded-card bg-card px-6 py-14 text-center">
            <CircleAlertIcon className="size-7 stroke-[1.5] text-destructive" />
            <p className="mt-3 text-sm font-medium text-foreground">{t("devices.previewsLoadFailed")}</p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">{error || portsError}</p>
            <Button type="button" variant="outline" size="sm" className="mt-4" onClick={refreshAll}>
              <RefreshCwIcon className="size-3.5" />
              {t("wb.retry")}
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-card bg-card px-6 py-14 text-center">
            <GlobeIcon className="size-7 stroke-[1.5] text-muted-foreground" />
            <p className="mt-3 text-sm text-muted-foreground">
              {portsUnsupported
                ? t("previews.empty")
                : t("previews.runningPortsEmpty", { min: portRange.min, max: portRange.max })}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {!portsUnsupported &&
                portRange.min === DEFAULT_PORT_RANGE.min &&
                portRange.max === DEFAULT_PORT_RANGE.max && (
                  <Button type="button" variant="outline" size="sm" onClick={() => applyPortRange(1024, 49151)}>
                    {t("previews.portRangeAll")}
                  </Button>
                )}
              {frpAvailable && (
                <Button type="button" variant="secondary" size="sm" onClick={() => setAddOpen(true)}>
                  <PlusIcon className="size-3.5" />
                  {t("previews.manualTitle")}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border/60 rounded-card bg-card">
            {rows.map((row) => {
              const p = row.preview
              const active = Boolean(p)
              const busy = togglingKey === row.key
              const label = p?.title || row.processName

              return (
                <div
                  key={row.key}
                  onContextMenu={
                    p
                      ? (e) =>
                          openContextMenu(e, [
                            {
                              id: "visit",
                              label: t("previews.visit"),
                              icon: "external-link",
                              onSelect: () => void visitPreview(p),
                            },
                            {
                              id: "copy-url",
                              label: t("panel.copyUrl"),
                              icon: "link",
                              onSelect: () => copyPreviewUrl(p.url),
                            },
                            !privateOnly
                              ? {
                                  id: "toggle-visibility",
                                  label:
                                    p.visibility === "private"
                                      ? t("previews.makePublic")
                                      : t("previews.makePrivate"),
                                  icon: p.visibility === "private" ? "globe" : "lock",
                                  onSelect: () => void toggleVisibility(p),
                                }
                              : null,
                            { type: "separator" },
                            {
                              id: "close",
                              label: t("previews.close"),
                              icon: "trash",
                              destructive: true,
                              onSelect: () => void handleClose(p.preview_id),
                            },
                          ])
                      : undefined
                  }
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          row.listening ? "bg-success" : "bg-muted-foreground/40"
                        )}
                        aria-hidden="true"
                      />
                      <span className="shrink-0 font-mono text-sm font-medium tabular-nums text-foreground">
                        :{row.port}
                      </span>
                      {label && (
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          {label}
                        </span>
                      )}
                      {row.host && row.host !== "127.0.0.1" && row.host !== "localhost" && (
                        <span className="hidden shrink-0 font-mono text-xs text-muted-foreground/75 sm:inline">
                          {row.host}
                        </span>
                      )}
                      {p?.visibility === "public" && (
                        <Badge variant="destructive" className="gap-1">
                          <GlobeIcon className="size-3" />
                          {t("previews.public")}
                        </Badge>
                      )}
                      {p?.status && p.status !== "active" && (
                        <Badge variant={p.status === "error" ? "destructive" : "warning"}>
                          {p.status}
                        </Badge>
                      )}
                    </div>
                    {p && (
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-xs text-muted-foreground">
                        <span className="min-w-0 truncate font-mono">{p.url}</span>
                        {p.expires_at && (
                          <span className="shrink-0 tabular-nums opacity-80">
                            · {formatExpiry(p.expires_at)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {p ? (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={visitingId === p.preview_id}
                          onClick={() => void visitPreview(p)}
                        >
                          {visitingId === p.preview_id ? (
                            <LoaderCircleIcon className="size-3 animate-spin" />
                          ) : (
                            <ExternalLinkIcon className="size-3" />
                          )}
                          {t("previews.visit")}
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t("drive.moreActions", { name: p.title || `:${row.port}` })}
                                className="text-muted-foreground hover:text-foreground"
                              />
                            }
                          >
                            <EllipsisIcon className="size-3.5" />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => copyPreviewUrl(p.url)}>
                              <CopyIcon className="size-3.5" />
                              {t("panel.copyUrl")}
                            </DropdownMenuItem>
                            {isLocal && isDesktopApp() && (
                              <DropdownMenuItem onClick={() => openExternal(`http://${row.host}:${row.port}`)}>
                                <ExternalLinkIcon className="size-3.5" />
                                {t("previews.openLocal")}
                              </DropdownMenuItem>
                            )}
                            {!privateOnly && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem onClick={() => void toggleVisibility(p)}>
                                  {p.visibility === "private" ? (
                                    <GlobeIcon className="size-3.5" />
                                  ) : (
                                    <LockIcon className="size-3.5" />
                                  )}
                                  {p.visibility === "private"
                                    ? t("previews.makePublic")
                                    : t("previews.makePrivate")}
                                </DropdownMenuItem>
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </>
                    ) : (
                      isLocal &&
                      isDesktopApp() && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => openExternal(`http://${row.host}:${row.port}`)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <ExternalLinkIcon className="size-3" />
                          {t("previews.openLocal")}
                        </Button>
                      )
                    )}
                    <Switch
                      checked={active}
                      disabled={!frpAvailable || busy}
                      aria-label={`:${row.port}`}
                      onCheckedChange={(checked) => void handleToggleRow(row, Boolean(checked))}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {offlineDesktop && (
        <p className="px-2 text-xs leading-relaxed text-muted-foreground">
          {t("previews.offlineDesktopHint")}
        </p>
      )}
      {privateOnly && frpAvailable && (
        <p className="px-2 text-xs text-muted-foreground">
          {t("sharing.previewsPrivateOnlyHint")}
        </p>
      )}

      {/* Manual Port Forward Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("previews.manualTitle")}</DialogTitle>
            <DialogDescription>{t("previews.pageDesc")}</DialogDescription>
          </DialogHeader>
          <form
            id="manual-preview-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              void handleManualOpen()
            }}
          >
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">{t("previews.host")}</span>
                <Input
                  value={hostInput}
                  onChange={(e) => setHostInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (guardImeFormEnter(e)) return
                  }}
                  placeholder="127.0.0.1"
                  className="font-mono text-xs"
                />
              </label>
              <label className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">{t("previews.port")}</span>
                <Input
                  autoFocus
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (guardImeFormEnter(e)) return
                  }}
                  placeholder={t("previews.portPlaceholder")}
                  inputMode="numeric"
                  className="font-mono text-xs"
                />
              </label>
            </div>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                {t("previews.titlePlaceholder")}
              </span>
              <Input
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                placeholder="Web App"
                className="text-xs"
              />
            </label>
            {!privateOnly && (
              <div className="inline-flex items-center gap-0.5 rounded-full bg-card p-1">
                <Button
                  type="button"
                  variant={visibility === "private" ? "secondary" : "ghost"}
                  size="xs"
                  onClick={() => setVisibility("private")}
                >
                  <LockIcon className="size-3" />
                  {t("previews.private")}
                </Button>
                <Button
                  type="button"
                  variant={visibility === "public" ? "secondary" : "ghost"}
                  size="xs"
                  onClick={() => setVisibility("public")}
                >
                  <GlobeIcon className="size-3" />
                  {t("previews.public")}
                </Button>
              </div>
            )}
          </form>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAddOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              form="manual-preview-form"
              size="sm"
              disabled={submitting || !portInput.trim()}
            >
              {submitting ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" />
              ) : (
                <PlusIcon className="size-3.5" />
              )}
              {t("previews.open")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Port Scan Range Settings Dialog */}
      <Dialog open={rangeOpen} onOpenChange={setRangeOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("previews.portRangeLabel")}</DialogTitle>
          </DialogHeader>
          <form
            id="port-range-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              const ok = applyPortRange(
                Number.parseInt(minPortDraft.trim(), 10),
                Number.parseInt(maxPortDraft.trim(), 10)
              )
              if (ok) setRangeOpen(false)
            }}
          >
            <div className="flex items-center gap-2">
              <Input
                value={minPortDraft}
                onChange={(e) => setMinPortDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                inputMode="numeric"
                aria-label={t("previews.portRangeMin")}
                className="font-mono text-xs tabular-nums"
              />
              <span className="text-xs text-muted-foreground">–</span>
              <Input
                value={maxPortDraft}
                onChange={(e) => setMaxPortDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                inputMode="numeric"
                aria-label={t("previews.portRangeMax")}
                className="font-mono text-xs tabular-nums"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {PORT_RANGE_PRESETS.map((preset) => {
                const selected =
                  Number.parseInt(minPortDraft.trim(), 10) === preset.min &&
                  Number.parseInt(maxPortDraft.trim(), 10) === preset.max
                return (
                  <Button
                    key={preset.id}
                    type="button"
                    variant={selected ? "secondary" : "outline"}
                    size="xs"
                    onClick={() => {
                      setMinPortDraft(String(preset.min))
                      setMaxPortDraft(String(preset.max))
                    }}
                  >
                    {preset.id === "dev" ? t("previews.portRangeDev") : t("previews.portRangeAll")}
                  </Button>
                )
              })}
            </div>
          </form>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setRangeOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="port-range-form" size="sm">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
