"use client"

// Unified Connector Diagnostic Logs Panel (`aa.v3.Logs`: `list` with `before_seq` pagination + live `watch`).
// Works identically on local Desktop Connector and remote normal/encrypted devices.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"

import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager, LogEntry } from "@/lib/mesh/device-tunnel"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]
const MAX_BUFFER = 1000

const LEVEL_TEXT_STYLE: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-foreground",
  warn: "text-warning",
  error: "text-destructive",
}

const LEVEL_BADGE_STYLE: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-foreground",
  warn: "border-warning/30 bg-warning/10 text-warning",
  error: "border-destructive/30 bg-destructive/10 text-destructive",
}

function formatLevelThreshold(level: LogLevel): string {
  return level === "error" ? "ERROR" : `${level.toUpperCase()}+`
}

function formatLogTime(ts: string | number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return "--:--:--"
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

export function DeviceLogsPanel({
  tunnelManager,
  device,
  online,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
}) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [minLevel, setMinLevel] = useState<LogLevel>("info")
  const [sourceInput, setSourceInput] = useState("")
  const [sourceFilter, setSourceFilter] = useState("")
  const [following, setFollowing] = useState(true)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [hasOlder, setHasOlder] = useState(false)
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({})
  const [error, setError] = useState<string | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectAttempt, setReconnectAttempt] = useState(0)
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  const [nonce, setNonce] = useState(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const programmaticScrollRef = useRef(false)
  const lastScrollTopRef = useRef(0)

  const levelOptions = useMemo(
    () =>
      LEVELS.map((lvl) => ({
        value: lvl,
        label: (
          <span className={cn("font-mono text-xs uppercase", LEVEL_TEXT_STYLE[lvl])}>
            {formatLevelThreshold(lvl)}
          </span>
        ),
      })),
    []
  )

  const toggleExpanded = useCallback((seq: number) => {
    setExpandedSeqs((prev) => ({ ...prev, [seq]: !prev[seq] }))
  }, [])

  // Debounce source filter so typing doesn't tear down and reopen log streams on every keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => setSourceFilter(sourceInput.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [sourceInput])

  const loadHistory = useCallback(async () => {
    if (!tunnelManager || !device || !online) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listLogs(device, {
        limit: 200,
        min_level: minLevel,
        ...(sourceFilter ? { source: sourceFilter } : {}),
      })
      setEntries(res.entries)
      setHasOlder(res.has_more)
    } catch (err) {
      setError(inspectRpcError(err).message)
    } finally {
      setLoading(false)
    }
  }, [device, minLevel, online, sourceFilter, tunnelManager])

  const loadOlder = useCallback(async () => {
    if (!tunnelManager || !device || !online || loadingOlder || entries.length === 0) return
    setFollowing(false)
    setLoadingOlder(true)
    setError(null)
    try {
      const oldestSeq = entries[0].seq
      const res = await tunnelManager.listLogs(device, {
        limit: 200,
        before_seq: oldestSeq,
        min_level: minLevel,
        ...(sourceFilter ? { source: sourceFilter } : {}),
      })
      setHasOlder(res.has_more)
      if (res.entries.length > 0) {
        setEntries((prev) => {
          const seen = new Set(prev.map((e) => e.seq))
          const older = res.entries.filter((e) => !seen.has(e.seq))
          return [...older, ...prev]
        })
      }
    } catch (err) {
      setError(inspectRpcError(err).message)
    } finally {
      setLoadingOlder(false)
    }
  }, [device, entries, loadingOlder, minLevel, online, sourceFilter, tunnelManager])

  useEffect(() => {
    if (!tunnelManager || !device || !online) return
    const abort = new AbortController()
    if (!following) {
      queueMicrotask(() => {
        if (!abort.signal.aborted) {
          setReconnecting(false)
          setReconnectAttempt(0)
          void loadHistory()
        }
      })
      return () => abort.abort()
    }

    let recoveredTimer: number | null = null
    ;(async () => {
      setLoading(true)
      setError(null)
      setReconnecting(false)
      setReconnectAttempt(0)
      setEntries([])
      setHasOlder(false)
      let afterSeq: number | undefined
      let seeded = false
      let hadInterruption = false
      let attempt = 0

      while (!abort.signal.aborted) {
        const startedAt = Date.now()
        try {
          if (!seeded) {
            const seed = await tunnelManager.listLogs(device, {
              limit: 150,
              min_level: minLevel,
              ...(sourceFilter ? { source: sourceFilter } : {}),
            })
            if (abort.signal.aborted) return
            setEntries(seed.entries)
            setHasOlder(seed.has_more)
            setLoading(false)
            afterSeq = seed.entries.at(-1)?.seq
            seeded = true
          }
          for await (const entry of tunnelManager.watchLogs(
            device,
            {
              ...(afterSeq !== undefined ? { after_seq: afterSeq } : { tail: 0 }),
              min_level: minLevel,
              ...(sourceFilter ? { source: sourceFilter } : {}),
            },
            abort.signal
          )) {
            if (abort.signal.aborted) break
            if (Date.now() - startedAt >= 10_000) attempt = 0
            afterSeq = entry.seq
            setLoading(false)
            setError(null)
            setReconnecting(false)
            setReconnectAttempt(0)
            if (hadInterruption) {
              hadInterruption = false
              setReconnectedFlash(true)
              if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
              recoveredTimer = window.setTimeout(() => setReconnectedFlash(false), 1_600)
            }
            setEntries((prev) => {
              if (prev.length > 0 && prev[prev.length - 1].seq === entry.seq) return prev
              const next = [...prev, entry]
              return next.length > MAX_BUFFER ? next.slice(next.length - MAX_BUFFER) : next
            })
          }
          if (abort.signal.aborted) return
          hadInterruption = true
          attempt += 1
          setReconnecting(true)
          setReconnectAttempt(attempt)
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        } catch (err) {
          if (abort.signal.aborted) return
          const msg = inspectRpcError(err).message
          setLoading(false)
          if (isTerminalStreamError(err)) {
            setReconnecting(false)
            setReconnectAttempt(0)
            setError(msg)
            return
          }
          hadInterruption = true
          if (Date.now() - startedAt >= 10_000) attempt = 0
          attempt += 1
          setError(msg)
          setReconnecting(true)
          setReconnectAttempt(attempt)
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      }
    })()

    return () => {
      abort.abort()
      if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
    }
  }, [device, following, loadHistory, minLevel, nonce, online, sourceFilter, tunnelManager])

  const logCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (reconnecting) {
      return [
        {
          id: "device-logs-reconnecting",
          tone: "info",
          icon: "reconnecting",
          label: t("statusCapsule.logsReconnecting"),
          detail:
            reconnectAttempt > 0
              ? t("statusCapsule.reconnectingAttempt", { attempt: reconnectAttempt })
              : undefined,
          technicalDetail: error ?? undefined,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setNonce((n) => n + 1),
          },
        },
      ]
    }
    if (error && entries.length > 0) {
      return [
        {
          id: "device-logs-error",
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.logsStreamError"),
          technicalDetail: error,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setNonce((n) => n + 1),
          },
        },
      ]
    }
    if (reconnectedFlash) {
      return [
        {
          id: "device-logs-reconnected",
          tone: "success",
          icon: "reconnected",
          label: t("statusCapsule.reconnected"),
        },
      ]
    }
    return []
  }, [entries.length, error, reconnectAttempt, reconnectedFlash, reconnecting, t])

  const hasStatusScope = useStatusCapsuleNotice("device-logs", logCapsuleItems, 65)

  useEffect(() => {
    const el = scrollRef.current
    if (following && el) {
      programmaticScrollRef.current = true
      el.scrollTop = el.scrollHeight
      lastScrollTopRef.current = el.scrollTop
      const raf = window.requestAnimationFrame(() => {
        programmaticScrollRef.current = false
      })
      return () => window.cancelAnimationFrame(raf)
    }
  }, [entries.length, following])

  const handleLogScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const currentTop = el.scrollTop
    const prevTop = lastScrollTopRef.current
    lastScrollTopRef.current = currentTop
    if (programmaticScrollRef.current || !following) return
    // Horizontal panning changes `scrollLeft` without scrolling up; only pause
    // live follow when the user explicitly scrolls upward away from the bottom.
    if (currentTop >= prevTop) return
    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight
    if (distanceFromBottom > 40) {
      setFollowing(false)
    }
  }

  if (!online) {
    return (
      <div className="py-16 text-center text-sm text-muted-foreground">
        {t("newConv.offline")}
      </div>
    )
  }

  return (
    <div className="@container/logs-panel flex flex-col gap-3">
      <div className="flex flex-col gap-2 @2xl/logs-panel:flex-row @2xl/logs-panel:items-center">
        <div className="flex items-center justify-between gap-2 @2xl/logs-panel:contents">
          {/* Narrow containers: compact level threshold dropdown (Option A) */}
          <div className="@2xl/logs-panel:hidden">
            <DropdownSelect
              value={minLevel}
              onChange={setMinLevel}
              label={t("logs.levelLabel")}
              size="sm"
              variant="outline"
              options={levelOptions}
              className="font-mono uppercase"
              itemClassName="font-mono text-xs uppercase"
            >
              <span className={cn("font-mono text-xs uppercase", LEVEL_TEXT_STYLE[minLevel])}>
                {formatLevelThreshold(minLevel)}
              </span>
            </DropdownSelect>
          </div>

          {/* Wide containers: segmented pill group */}
          <div
            role="group"
            aria-label={t("logs.levelLabel")}
            className="hidden items-center gap-0.5 rounded-full bg-card p-1 @2xl/logs-panel:flex"
          >
            {LEVELS.map((lvl) => (
              <Button
                key={lvl}
                variant={minLevel === lvl ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={minLevel === lvl}
                onClick={() => setMinLevel(lvl)}
                className={cn(
                  "font-mono uppercase",
                  minLevel === lvl ? LEVEL_TEXT_STYLE[lvl] : "text-muted-foreground"
                )}
              >
                {lvl}
              </Button>
            ))}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 @2xl/logs-panel:order-3 @2xl/logs-panel:ml-auto">
            <Button
              variant={following ? "secondary" : "outline"}
              size="sm"
              aria-pressed={following}
              onClick={() => setFollowing((v) => !v)}
              className="text-xs"
            >
              {following ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
              {following ? t("logs.pause") : t("logs.follow")}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.refresh")}
              onClick={() => setNonce((n) => n + 1)}
            >
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
          </div>
        </div>

        <div className="relative min-w-0 flex-1 @2xl/logs-panel:order-2 @2xl/logs-panel:max-w-xs">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={sourceInput}
            onChange={(e) => setSourceInput(e.target.value)}
            placeholder={t("logs.sourcePlaceholder")}
            aria-label={t("logs.sourcePlaceholder")}
            className={cn(
              "pl-9 @2xl/logs-panel:h-8 @2xl/logs-panel:text-xs",
              sourceInput && "pr-9"
            )}
          />
          {sourceInput && (
            <button
              type="button"
              aria-label={t("logs.clearSource")}
              onClick={() => setSourceInput("")}
              className="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {!hasStatusScope && error && entries.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => setNonce((n) => n + 1)}>
            <RefreshCwIcon className="size-3" />
            {t("wb.retry")}
          </Button>
        </div>
      )}

      <div className="@container/logs overflow-hidden rounded-card bg-card py-2.5 @md/logs:py-3">
        <div
          ref={scrollRef}
          role="region"
          aria-label={t("device.tabLogs")}
          tabIndex={0}
          onScroll={handleLogScroll}
          className="max-h-[calc(100dvh-21rem)] min-h-64 overflow-auto overscroll-contain px-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 @md/logs:px-3 @2xl/logs-panel:max-h-[calc(100dvh-18rem)]"
        >
          {entries.length > 0 && hasOlder && (
            <div className="sticky left-0 mb-2 flex w-[calc(100cqi-1rem)] max-w-full justify-center @md/logs:w-[calc(100cqi-1.5rem)]">
              <Button
                variant="ghost"
                size="xs"
                disabled={loadingOlder}
                onClick={() => void loadOlder()}
                className="font-sans text-muted-foreground"
              >
                {loadingOlder && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("logs.loadOlder")}
              </Button>
            </div>
          )}
          {loading && entries.length === 0 ? (
            <div className="flex items-center gap-2 p-4 text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </div>
          ) : error && entries.length === 0 ? (
            <div role="alert" className="flex flex-col items-center gap-2 py-10 text-center font-sans">
              <CircleAlertIcon className="size-6 stroke-[1.5] text-destructive" />
              <span className="text-sm font-medium text-foreground">{t("devices.logsLoadFailed")}</span>
              <span className="max-w-md text-xs text-muted-foreground">{error}</span>
              <Button type="button" variant="outline" size="xs" className="mt-1" onClick={() => setNonce((n) => n + 1)}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
            </div>
          ) : entries.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-10 text-center font-sans text-muted-foreground">
              <ScrollTextIcon className="size-6 stroke-[1.5]" />
              <span>{t("logs.empty")}</span>
            </div>
          ) : (
            <div className="w-max min-w-full space-y-0.5">
              {entries.map((entry) => {
                const hasFields = Boolean(entry.fields && Object.keys(entry.fields).length > 0)
                const expanded = Boolean(expandedSeqs[entry.seq])
                return (
                  <div
                    key={entry.seq}
                    className={cn(
                      "rounded-lg transition-colors hover:bg-surface-hover",
                      expanded && "bg-surface-hover/50"
                    )}
                  >
                    <div
                      onClick={
                        hasFields
                          ? (e) => {
                              if ((e.target as HTMLElement).closest("button")) return
                              if (window.getSelection()?.toString()) return
                              toggleExpanded(entry.seq)
                            }
                          : undefined
                      }
                      className={cn(
                        "flex items-start gap-2 py-1 pr-4 pl-2 whitespace-nowrap",
                        hasFields && "cursor-pointer"
                      )}
                    >
                      <span className="inline-flex h-5 w-4 shrink-0 items-center justify-center">
                        {hasFields ? (
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={t("logs.details")}
                            onClick={() => toggleExpanded(entry.seq)}
                            className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            {expanded ? (
                              <ChevronDownIcon className="size-3.5" />
                            ) : (
                              <ChevronRightIcon className="size-3.5" />
                            )}
                          </button>
                        ) : null}
                      </span>
                      <span className="shrink-0 leading-5 text-muted-foreground tabular-nums">
                        {formatLogTime(entry.ts)}
                      </span>
                      <Badge
                        variant="outline"
                        className={cn(
                          "mt-0.5 h-4 min-w-[3.4rem] shrink-0 justify-center px-1.5 text-xs uppercase",
                          LEVEL_BADGE_STYLE[entry.level]
                        )}
                      >
                        {entry.level}
                      </Badge>
                      <span className="shrink-0 leading-5 text-muted-foreground">
                        [{entry.source}]
                      </span>
                      <span className="leading-5 whitespace-pre text-foreground">
                        {entry.message}
                      </span>
                      {hasFields && (
                        <span className="ml-1 shrink-0 font-sans leading-5 text-xs text-muted-foreground/75">
                          {t("logs.details")}
                        </span>
                      )}
                    </div>
                    {hasFields && expanded && (
                      <div className="sticky left-0 w-[calc(100cqi-1rem)] max-w-full px-2 pb-2 @md/logs:w-[calc(100cqi-1.5rem)]">
                        <pre className="overflow-x-auto rounded-xl bg-background px-3 py-2 text-xs text-muted-foreground">
                          {JSON.stringify(entry.fields, null, 2)}
                        </pre>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
