"use client"

// Unified Device Port Forwarding & Previews Panel (`aa.v3.Previews`: `list_ports`, `list`, `open`, `update`, `close`, `watch`).
// Shows real running local TCP ports (with editable port range + 1-click FRP forward), manual port forwarding,
// and active FRP preview tunnels with automatic private auth-code exchange.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LockIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import type {
  DeviceTunnelManager,
  ListeningPortInfo,
  PreviewInfo,
} from "@/lib/mesh/device-tunnel"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { isNativeMobileBridgeActive, nativeOpenPreview } from "@/lib/mobile-embed/native-ui"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { guardImeFormEnter } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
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
  const { activeAccount, desktopState, getFreshAccessToken, isLocalDevice } = useWorkbench()
  const isLocal = Boolean(device && isLocalDevice(device.id))
  const offlineDesktop =
    (isDesktopApp() && !activeAccount) || (isLocal && isDesktopApp() && !desktopState?.status?.online)
  const frpAvailable = Boolean(device && online && !offlineDesktop)

  // ── Real Listening Ports State ──
  const [portRange, setPortRange] = useState<PortRange>(() => readSavedPortRange())
  const [minPortDraft, setMinPortDraft] = useState(() => String(readSavedPortRange().min))
  const [maxPortDraft, setMaxPortDraft] = useState(() => String(readSavedPortRange().max))
  const [listeningPorts, setListeningPorts] = useState<ListeningPortInfo[]>([])
  const [portsLoading, setPortsLoading] = useState(false)
  const [portsError, setPortsError] = useState<string | null>(null)
  const [portsUnsupported, setPortsUnsupported] = useState(false)
  const [forwardingPort, setForwardingPort] = useState<number | null>(null)

  // ── FRP Previews State ──
  const [previews, setPreviews] = useState<PreviewInfo[]>([])
  const [loading, setLoading] = useState(frpAvailable)
  const [submitting, setSubmitting] = useState(false)
  const [visitingId, setVisitingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [portInput, setPortInput] = useState("")
  const [hostInput, setHostInput] = useState("127.0.0.1")
  const [titleInput, setTitleInput] = useState("")
  const [visibility, setVisibility] = useState<"private" | "public">("private")

  const previewByPort = useMemo(() => {
    const map = new Map<number, PreviewInfo>()
    for (const p of previews) {
      if (p.status !== "closed" && !map.has(p.local_port)) {
        map.set(p.local_port, p)
      }
    }
    return map
  }, [previews])

  const loadListeningPorts = useCallback(
    async (range: PortRange = portRange) => {
      if (!tunnelManager || !device || !online) {
        setListeningPorts([])
        setPortsError(null)
        setPortsUnsupported(false)
        return
      }
      setPortsLoading(true)
      setPortsError(null)
      setPortsUnsupported(false)
      try {
        const res = await tunnelManager.listListeningPorts(device, {
          min_port: range.min,
          max_port: range.max,
        })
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
    [device, online, portRange, tunnelManager]
  )

  useEffect(() => {
    void loadListeningPorts(portRange)
  }, [loadListeningPorts, portRange])

  const reload = useCallback(async () => {
    if (!tunnelManager || !device || !frpAvailable) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listPreviews(device)
      setPreviews(res.previews)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, frpAvailable, tunnelManager])

  useEffect(() => {
    if (!tunnelManager || !device || !frpAvailable) {
      setPreviews([])
      setLoading(false)
      setError(null)
      return
    }
    const abort = new AbortController()
    setLoading(true)
    setError(null)
    ;(async () => {
      try {
        for await (const ev of tunnelManager.watchPreviews(device, abort.signal)) {
          if (abort.signal.aborted) break
          if (ev.type === "snapshot" && ev.previews) {
            setPreviews(ev.previews)
            setLoading(false)
            setError(null)
          } else if ((ev.type === "opened" || ev.type === "updated") && ev.preview) {
            setPreviews((prev) => {
              const idx = prev.findIndex((p) => p.preview_id === ev.preview!.preview_id)
              if (idx < 0) return [ev.preview!, ...prev]
              const next = prev.slice()
              next[idx] = ev.preview!
              return next
            })
          } else if (ev.type === "closed" && ev.preview_id) {
            setPreviews((prev) => prev.filter((p) => p.preview_id !== ev.preview_id))
          } else if (ev.type === "error") {
            const msg = ev.error || "Preview tunnel error"
            if (ev.preview_id) {
              setPreviews((prev) =>
                prev.map((p) =>
                  p.preview_id === ev.preview_id ? { ...p, status: "error", error: msg } : p
                )
              )
            }
            setError(msg)
            toast.error(msg)
          }
        }
      } catch {
        if (!abort.signal.aborted) void reload()
      }
    })()
    return () => abort.abort()
  }, [device, frpAvailable, reload, tunnelManager])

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
        serverUrl: activeAccount?.serverUrl,
        getFreshAccessToken,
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

  const applyPortRange = (nextMin: number, nextMax: number) => {
    const valid = validatePortRange(nextMin, nextMax)
    if (!valid) {
      toast.error(t("previews.portRangeInvalid"))
      setMinPortDraft(String(portRange.min))
      setMaxPortDraft(String(portRange.max))
      return
    }
    setPortRange(valid)
    setMinPortDraft(String(valid.min))
    setMaxPortDraft(String(valid.max))
    writeSavedPortRange(valid)
  }

  const handleQuickForward = async (p: ListeningPortInfo) => {
    if (!tunnelManager || !device || !frpAvailable) return
    setForwardingPort(p.port)
    try {
      const created = await tunnelManager.openPreview(device, {
        local_port: p.port,
        local_host: p.host || "127.0.0.1",
        visibility: "private",
        ...(p.process_name ? { title: `${p.process_name} :${p.port}` } : {}),
      })
      setPreviews((prev) => [created, ...prev.filter((item) => item.preview_id !== created.preview_id)])
      toast.success(t("previews.opened"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setForwardingPort(null)
    }
  }

  const handleOpen = async () => {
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
      setPreviews((prev) => [created, ...prev.filter((p) => p.preview_id !== created.preview_id)])
      setPortInput("")
      setTitleInput("")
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
      setPreviews((prev) => prev.map((x) => (x.preview_id === updated.preview_id ? updated : x)))
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClose = async (previewId: string) => {
    if (!tunnelManager || !device) return
    try {
      await tunnelManager.closePreview(device, previewId)
      setPreviews((prev) => prev.filter((p) => p.preview_id !== previewId))
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const previewCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!online) return []
    const list: StatusCapsuleItem[] = []
    if (error && previews.length > 0) {
      list.push({
        id: "device-previews-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.previewsLoadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading,
          onClick: () => void reload(),
        },
      })
    }
    if (portsError && !portsUnsupported) {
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
  }, [error, loadListeningPorts, loading, online, portRange, portsError, portsLoading, portsUnsupported, previews.length, reload, t])

  const hasStatusScope = useStatusCapsuleNotice("device-previews", previewCapsuleItems, 60)

  if (!online) {
    return (
      <div className="py-16 text-center text-sm text-muted-foreground">
        {t("newConv.offline")}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {encrypted && (
        <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
          <LockIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>{t("previews.encryptedNotice")}</span>
        </div>
      )}

      {/* Section 1: Real Running Local Ports */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {t("previews.runningPortsTitle")}
            </h2>
            {!portsLoading && !portsError && !portsUnsupported && (
              <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {listeningPorts.length}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <form
              className="flex items-center gap-1.5 rounded-full bg-card px-2.5 py-1"
              onSubmit={(e) => {
                e.preventDefault()
                applyPortRange(
                  Number.parseInt(minPortDraft.trim(), 10),
                  Number.parseInt(maxPortDraft.trim(), 10)
                )
              }}
            >
              <span className="text-xs text-muted-foreground">{t("previews.portRangeLabel")}</span>
              <input
                value={minPortDraft}
                onChange={(e) => setMinPortDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                onBlur={() => {
                  const min = Number.parseInt(minPortDraft.trim(), 10)
                  const max = Number.parseInt(maxPortDraft.trim(), 10)
                  if (min !== portRange.min || max !== portRange.max) applyPortRange(min, max)
                }}
                inputMode="numeric"
                aria-label={t("previews.portRangeMin")}
                className="h-6 w-16 rounded-md bg-background px-2 font-mono text-xs tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              />
              <span className="text-xs text-muted-foreground">–</span>
              <input
                value={maxPortDraft}
                onChange={(e) => setMaxPortDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                onBlur={() => {
                  const min = Number.parseInt(minPortDraft.trim(), 10)
                  const max = Number.parseInt(maxPortDraft.trim(), 10)
                  if (min !== portRange.min || max !== portRange.max) applyPortRange(min, max)
                }}
                inputMode="numeric"
                aria-label={t("previews.portRangeMax")}
                className="h-6 w-16 rounded-md bg-background px-2 font-mono text-xs tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </form>
            {PORT_RANGE_PRESETS.map((preset) => {
              const selected = portRange.min === preset.min && portRange.max === preset.max
              return (
                <Button
                  key={preset.id}
                  type="button"
                  variant={selected ? "secondary" : "ghost"}
                  size="xs"
                  onClick={() => applyPortRange(preset.min, preset.max)}
                >
                  {preset.id === "dev" ? t("previews.portRangeDev") : t("previews.portRangeAll")}
                </Button>
              )
            })}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("common.refresh")}
              disabled={portsLoading}
              onClick={() => void loadListeningPorts(portRange)}
            >
              <RefreshCwIcon className={cn("size-3.5", portsLoading && "animate-spin")} />
            </Button>
          </div>
        </div>

        {portsLoading && listeningPorts.length === 0 ? (
          <div className="flex items-center gap-2 rounded-card bg-card px-4 py-5 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            <span>{t("common.loading")}</span>
          </div>
        ) : portsUnsupported ? (
          <div className="rounded-card bg-card px-4 py-4 text-xs leading-relaxed text-muted-foreground">
            {t("previews.runningPortsUnsupported")}
          </div>
        ) : portsError && !hasStatusScope ? (
          <div className="flex items-center justify-between gap-3 rounded-card bg-card px-4 py-3.5 text-xs text-destructive">
            <span className="min-w-0 truncate">
              {t("previews.runningPortsLoadFailed", { error: portsError })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void loadListeningPorts(portRange)}
            >
              {t("panel.browserRetry")}
            </Button>
          </div>
        ) : listeningPorts.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-card bg-card px-4 py-5 text-xs text-muted-foreground">
            <span>
              {t("previews.runningPortsEmpty", { min: portRange.min, max: portRange.max })}
            </span>
            {portRange.min === DEFAULT_PORT_RANGE.min &&
              portRange.max === DEFAULT_PORT_RANGE.max && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => applyPortRange(1024, 49151)}
                >
                  {t("previews.portRangeAll")}
                </Button>
              )}
          </div>
        ) : (
          <div className="divide-y divide-border/60 rounded-card bg-card">
            {listeningPorts.map((p) => {
              const matched = previewByPort.get(p.port)
              return (
                <div
                  key={p.port}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden />
                    <span className="shrink-0 font-mono text-sm font-medium tabular-nums text-foreground">
                      :{p.port}
                    </span>
                    {p.process_name && (
                      <Badge variant="secondary" className="max-w-44 truncate font-normal">
                        {p.process_name}
                      </Badge>
                    )}
                    <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                      {p.host}
                    </span>
                    {matched && (
                      <Badge variant="outline" className="gap-1">
                        <RadioIcon className="size-3 text-success" />
                        {t("previews.forwardedBadge")}
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isLocal && isDesktopApp() && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => openExternal(`http://${p.host}:${p.port}`)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        {t("previews.openLocal")}
                      </Button>
                    )}
                    {matched ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={visitingId === matched.preview_id}
                        onClick={() => void visitPreview(matched)}
                      >
                        {visitingId === matched.preview_id ? (
                          <LoaderCircleIcon className="size-3 animate-spin" />
                        ) : (
                          <ExternalLinkIcon className="size-3" />
                        )}
                        {t("previews.visit")}
                      </Button>
                    ) : (
                      frpAvailable && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          disabled={forwardingPort === p.port}
                          onClick={() => void handleQuickForward(p)}
                        >
                          {forwardingPort === p.port ? (
                            <LoaderCircleIcon className="size-3 animate-spin" />
                          ) : (
                            <RadioIcon className="size-3" />
                          )}
                          {t("previews.forwardPort")}
                        </Button>
                      )
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Section 2 & 3: FRP Port Forwarding Controls & Active Tunnels */}
      {offlineDesktop ? (
        <div className="flex items-start gap-3 rounded-card bg-card px-4 py-4 text-xs leading-relaxed text-muted-foreground">
          <GlobeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <p>{t("previews.offlineDesktopHint")}</p>
        </div>
      ) : (
        <>
          <section className="space-y-3">
            <h2 className="px-0.5 text-sm font-medium text-foreground">
              {t("previews.manualTitle")}
            </h2>
            <form
              className="flex flex-wrap items-center gap-2 rounded-card bg-card p-4"
              onSubmit={(e) => {
                e.preventDefault()
                void handleOpen()
              }}
            >
              <Input
                value={hostInput}
                onChange={(e) => setHostInput(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                placeholder="127.0.0.1"
                aria-label={t("previews.host")}
                className="h-9 w-36 font-mono text-xs"
              />
              <Input
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                placeholder={t("previews.portPlaceholder")}
                aria-label={t("previews.port")}
                inputMode="numeric"
                className="h-9 w-28 font-mono text-xs"
              />
              <Input
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (guardImeFormEnter(e)) return
                }}
                placeholder={t("previews.titlePlaceholder")}
                aria-label={t("previews.titlePlaceholder")}
                className="h-9 min-w-36 flex-1 text-xs"
              />
              {privateOnly ? (
                <Badge variant="outline" className="h-9 gap-1.5 rounded-xl px-3">
                  <LockIcon className="size-3" />
                  {t("previews.private")}
                </Badge>
              ) : (
                <div className="flex items-center gap-1 rounded-xl bg-background p-1">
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
              <Button type="submit" size="sm" disabled={submitting || !portInput.trim()}>
                {submitting ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : (
                  <PlusIcon className="size-3.5" />
                )}
                {t("previews.open")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("common.refresh")}
                onClick={() => void reload()}
              >
                <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
              </Button>
            </form>
            {privateOnly && (
              <p className="mt-2 px-1 text-xs text-muted-foreground">
                {t("sharing.previewsPrivateOnlyHint")}
              </p>
            )}
          </section>

          {!hasStatusScope && error && previews.length > 0 && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-destructive">
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <Button type="button" variant="outline" size="xs" disabled={loading} onClick={() => void reload()}>
                <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
                {t("wb.retry")}
              </Button>
            </div>
          )}

          <section className="space-y-3">
            <div className="flex items-center gap-2 px-0.5">
              <h2 className="text-sm font-medium text-foreground">
                {t("previews.activeFrpTitle")}
              </h2>
              <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {previews.length}
              </span>
            </div>

            {loading && previews.length === 0 ? (
              <div className="flex items-center justify-center gap-2 rounded-card bg-card py-12 text-sm text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            ) : error && previews.length === 0 ? (
              <div role="alert" className="flex flex-col items-center justify-center rounded-card bg-card py-12 text-center">
                <CircleAlertIcon className="size-7 stroke-[1.5] text-destructive" />
                <p className="mt-3 text-sm font-medium text-foreground">{t("devices.previewsLoadFailed")}</p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">{error}</p>
                <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => void reload()}>
                  <RefreshCwIcon className="size-3.5" />
                  {t("wb.retry")}
                </Button>
              </div>
            ) : previews.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-card bg-card py-12 text-center">
                <GlobeIcon className="size-7 stroke-[1.5] text-muted-foreground" />
                <p className="mt-3 text-sm text-muted-foreground">{t("previews.empty")}</p>
              </div>
            ) : (
              <div className="space-y-2">
                {previews.map((p) => (
                  <div
                    key={p.preview_id}
                    onContextMenu={(e) =>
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
                          onSelect: () =>
                            void navigator.clipboard
                              ?.writeText(p.url)
                              .then(() => toast.success(t("common.copied")))
                              .catch(() => toast.error(t("common.copyFailed"))),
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
                    }
                    className="flex flex-wrap items-center gap-3 rounded-card bg-card px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {p.title || `${p.local_host}:${p.local_port}`}
                        </span>
                        <Badge variant="secondary" className="font-mono text-xs tabular-nums">
                          {p.local_host}:{p.local_port}
                        </Badge>
                        <Badge
                          variant={p.visibility === "public" ? "destructive" : "outline"}
                          className="gap-1"
                        >
                          {p.visibility === "public" ? (
                            <GlobeIcon className="size-3" />
                          ) : (
                            <LockIcon className="size-3" />
                          )}
                          {p.visibility === "public" ? t("previews.public") : t("previews.private")}
                        </Badge>
                        {p.status && p.status !== "active" && (
                          <Badge variant={p.status === "error" ? "destructive" : "warning"}>
                            {p.status}
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="truncate font-mono">{p.url}</span>
                        {p.expires_at && (
                          <span className="shrink-0 tabular-nums">
                            {t("previews.expiresAt", {
                              time: new Date(p.expires_at).toLocaleTimeString(
                                locale === "zh-CN" ? "zh-CN" : "en-US",
                                {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                }
                              ),
                            })}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {!privateOnly && (
                        <Button variant="outline" size="xs" onClick={() => void toggleVisibility(p)}>
                          {p.visibility === "private"
                            ? t("previews.makePublic")
                            : t("previews.makePrivate")}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("common.copy")}
                        onClick={() =>
                          void navigator.clipboard
                            ?.writeText(p.url)
                            .then(() => toast.success(t("common.copied")))
                            .catch(() => toast.error(t("common.copyFailed")))
                        }
                      >
                        <CopyIcon className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("previews.visit")}
                        disabled={visitingId === p.preview_id}
                        onClick={() => void visitPreview(p)}
                      >
                        {visitingId === p.preview_id ? (
                          <LoaderCircleIcon className="size-3.5 animate-spin" />
                        ) : (
                          <ExternalLinkIcon className="size-3.5" />
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="text-destructive hover:text-destructive"
                        aria-label={t("previews.close")}
                        onClick={() => void handleClose(p.preview_id)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
