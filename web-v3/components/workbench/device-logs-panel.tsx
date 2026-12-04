"use client"

// Unified Connector Diagnostic Logs Panel (`aa.v3.Logs`: `list` with `before_seq` pagination + live `watch`).
// Works identically on local Desktop Connector and remote normal/encrypted devices.

import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDownIcon, ChevronRightIcon, LoaderCircleIcon, PauseIcon, PlayIcon, RefreshCwIcon, ScrollTextIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager, LogEntry } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]
const MAX_BUFFER = 1000

const LEVEL_STYLE: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-foreground",
  warn: "text-warning",
  error: "text-destructive",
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
  const [nonce, setNonce] = useState(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)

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
        if (!abort.signal.aborted) void loadHistory()
      })
      return () => abort.abort()
    }

    ;(async () => {
      setLoading(true)
      setError(null)
      setEntries([])
      setHasOlder(false)
      let afterSeq: number | undefined
      try {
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
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(inspectRpcError(err).message)
          setLoading(false)
        }
        return
      }
      try {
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
          setLoading(false)
          setEntries((prev) => {
            if (prev.length > 0 && prev[prev.length - 1].seq === entry.seq) return prev
            const next = [...prev, entry]
            return next.length > MAX_BUFFER ? next.slice(next.length - MAX_BUFFER) : next
          })
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(inspectRpcError(err).message)
        }
      } finally {
        if (!abort.signal.aborted) setLoading(false)
      }
    })()

    return () => abort.abort()
  }, [device, following, loadHistory, minLevel, nonce, online, sourceFilter, tunnelManager])

  useEffect(() => {
    const el = scrollRef.current
    if (following && el) {
      el.scrollTop = el.scrollHeight
    }
  }, [entries.length, following])

  const handleLogScroll = () => {
    const el = scrollRef.current
    if (!el || !following) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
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
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 rounded-xl bg-card p-1">
          {LEVELS.map((lvl) => (
            <Button
              key={lvl}
              variant={minLevel === lvl ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setMinLevel(lvl)}
              className="uppercase"
            >
              {lvl}
            </Button>
          ))}
        </div>
        <Input
          value={sourceInput}
          onChange={(e) => setSourceInput(e.target.value)}
          placeholder={t("logs.sourcePlaceholder")}
          aria-label={t("logs.sourcePlaceholder")}
          className="h-8 max-w-xs flex-1 text-xs"
        />
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={() => setFollowing((v) => !v)}>
            {following ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
            {following ? t("logs.pause") : t("logs.follow")}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("common.refresh")}
            onClick={() => setNonce((n) => n + 1)}
          >
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {error && <p className="px-1 text-xs text-destructive">{error}</p>}

      <div
        ref={scrollRef}
        onScroll={handleLogScroll}
        className="max-h-[60dvh] min-h-64 overflow-y-auto rounded-card bg-card p-3 font-mono text-xs"
      >
        {entries.length > 0 && hasOlder && (
          <div className="mb-2 flex justify-center">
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
        ) : entries.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-center font-sans text-muted-foreground">
            <ScrollTextIcon className="size-6 stroke-[1.5]" />
            <span>{t("logs.empty")}</span>
          </div>
        ) : (
          <div className="space-y-1">
            {entries.map((entry) => {
              const hasFields = Boolean(entry.fields && Object.keys(entry.fields).length > 0)
              const expanded = Boolean(expandedSeqs[entry.seq])
              return (
                <div key={entry.seq} className="rounded-lg px-2 py-1 hover:bg-surface-hover">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {new Date(entry.ts).toLocaleTimeString()}
                    </span>
                    <Badge
                      variant="outline"
                      className={cn("h-4 shrink-0 px-1.5 text-xs uppercase", LEVEL_STYLE[entry.level])}
                    >
                      {entry.level}
                    </Badge>
                    <span className="shrink-0 text-muted-foreground">[{entry.source}]</span>
                    <span className="min-w-0 flex-1 break-words text-foreground">{entry.message}</span>
                    {hasFields && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedSeqs((prev) => ({ ...prev, [entry.seq]: !prev[entry.seq] }))
                        }
                        className="inline-flex shrink-0 items-center gap-0.5 font-sans text-xs text-muted-foreground hover:text-foreground"
                      >
                        {expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
                        {t("logs.details")}
                      </button>
                    )}
                  </div>
                  {hasFields && expanded && (
                    <pre className="mt-1.5 overflow-x-auto rounded-lg bg-background px-2.5 py-2 text-xs text-muted-foreground">
                      {JSON.stringify(entry.fields, null, 2)}
                    </pre>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
