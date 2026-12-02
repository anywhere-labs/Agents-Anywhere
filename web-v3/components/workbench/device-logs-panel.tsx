"use client"

// Unified Connector Diagnostic Logs Panel (`aa.v3.Logs`: `list` + live `watch`, spec §1.5 & §4.4).
// Works identically on local Desktop Connector and remote normal/encrypted devices.

import { useCallback, useEffect, useRef, useState } from "react"
import { LoaderCircleIcon, PauseIcon, PlayIcon, RefreshCwIcon, ScrollTextIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DeviceTunnelManager, LogEntry } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]
const MAX_BUFFER = 500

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
  const [sourceFilter, setSourceFilter] = useState("")
  const [following, setFollowing] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  const loadHistory = useCallback(async () => {
    if (!tunnelManager || !device || !online) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listLogs(device, {
        limit: 200,
        min_level: minLevel,
        ...(sourceFilter.trim() ? { source: sourceFilter.trim() } : {}),
      })
      setEntries(res.entries)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, minLevel, online, sourceFilter, tunnelManager])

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
      try {
        for await (const entry of tunnelManager.watchLogs(
          device,
          {
            tail: 150,
            min_level: minLevel,
            ...(sourceFilter.trim() ? { source: sourceFilter.trim() } : {}),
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
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!abort.signal.aborted) setLoading(false)
      }
    })()

    return () => abort.abort()
  }, [device, following, loadHistory, minLevel, nonce, online, sourceFilter, tunnelManager])

  useEffect(() => {
    if (following && bottomRef.current) {
      bottomRef.current.scrollIntoView({ block: "end" })
    }
  }, [entries.length, following])

  if (!online) {
    return (
      <div className="rounded-card bg-card p-8 text-center text-sm text-muted-foreground">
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
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          placeholder={t("logs.sourcePlaceholder")}
          aria-label={t("logs.sourcePlaceholder")}
          className="h-8 max-w-xs flex-1 text-xs"
        />
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setFollowing((v) => !v)}
          >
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

      {error && (
        <p className="rounded-2xl bg-card px-4 py-3 text-xs text-destructive">{error}</p>
      )}

      <div className="max-h-[60vh] min-h-64 overflow-y-auto rounded-card bg-card p-3 font-mono text-xs">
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
            {entries.map((entry) => (
              <div
                key={entry.seq}
                className="flex items-baseline gap-2 rounded-lg px-2 py-1 hover:bg-surface-hover"
              >
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {new Date(entry.ts).toLocaleTimeString()}
                </span>
                <Badge
                  variant="outline"
                  className={cn("h-4 shrink-0 px-1.5 text-[10px] uppercase", LEVEL_STYLE[entry.level])}
                >
                  {entry.level}
                </Badge>
                <span className="shrink-0 text-muted-foreground">[{entry.source}]</span>
                <span className="min-w-0 flex-1 break-words text-foreground">{entry.message}</span>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        )}
      </div>
    </div>
  )
}
