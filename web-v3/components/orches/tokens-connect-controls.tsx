"use client"

import { useEffect, useState } from "react"
import { CheckIcon, CopyIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  detectTokensRegion,
  launchTokensAuthorize,
  TOKENS_SITES,
  tokensHostLabel,
  type TokensRegion,
} from "@/lib/assistant/tokens"
import type { TokensDeviceFlowState } from "@/lib/state/assistant-context"
import { cn } from "@/lib/utils"

export function resolveTokensUrl(region: TokensRegion, customUrl: string): string {
  if (region === "cn") return TOKENS_SITES.cn
  if (region === "com") return TOKENS_SITES.com
  return customUrl.trim()
}

export function formatTokensSiteBadge(
  tokensUrl: string | null | undefined,
  t: (key: "assistant.tokensSiteCn" | "assistant.tokensSiteCom") => string
): string {
  if (!tokensUrl) return ""
  const region = detectTokensRegion(tokensUrl)
  if (region === "cn") return `${t("assistant.tokensSiteCn")} · tokens-anywhere.cn`
  if (region === "com") return `${t("assistant.tokensSiteCom")} · tokens-anywhere.com`
  return tokensHostLabel(tokensUrl)
}

export function TokensSiteSelector({
  region,
  onRegionChange,
  customUrl,
  onCustomUrlChange,
  allowCustom = false,
  disabled = false,
  className,
}: {
  region: TokensRegion
  onRegionChange: (next: TokensRegion) => void
  customUrl?: string
  onCustomUrlChange?: (next: string) => void
  allowCustom?: boolean
  disabled?: boolean
  className?: string
}) {
  const { t } = useI18n()
  const items: readonly { id: TokensRegion; label: string; title: string }[] = allowCustom
    ? [
        { id: "cn", label: t("assistant.tokensSiteCn"), title: TOKENS_SITES.cn },
        { id: "com", label: t("assistant.tokensSiteCom"), title: TOKENS_SITES.com },
        { id: "custom", label: t("assistant.tokensSiteCustom"), title: t("assistant.tokensSiteCustomPlaceholder") },
      ]
    : [
        { id: "cn", label: t("assistant.tokensSiteCn"), title: TOKENS_SITES.cn },
        { id: "com", label: t("assistant.tokensSiteCom"), title: TOKENS_SITES.com },
      ]

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div
        role="radiogroup"
        aria-label={t("assistant.tokensSiteLabel")}
        className="inline-flex w-fit items-center rounded-full bg-muted/60 p-0.5"
      >
        {items.map((item) => {
          const active = region === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={active}
              title={item.title}
              disabled={disabled}
              onClick={() => onRegionChange(item.id)}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                active
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {item.label}
            </button>
          )
        })}
      </div>
      {allowCustom && region === "custom" && (
        <Input
          value={customUrl ?? ""}
          onChange={(e) => onCustomUrlChange?.(e.target.value)}
          placeholder={t("assistant.tokensSiteCustomPlaceholder")}
          disabled={disabled}
          className="h-8 text-xs font-mono"
        />
      )}
    </div>
  )
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${min}:${String(sec).padStart(2, "0")}`
}

function CountdownBadge({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return (
    <span className="font-mono text-xs text-muted-foreground tabular-nums">
      {formatCountdown(expiresAt - now)}
    </span>
  )
}

export function TokensDeviceFlowPanel({
  flow,
  onCancel,
  className,
}: {
  flow: TokensDeviceFlowState
  onCancel: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  const siteBadge = formatTokensSiteBadge(flow.tokensUrl, t)

  const handleCopy = async () => {
    if (!flow.userCode) return
    try {
      await navigator.clipboard.writeText(flow.userCode)
      setCopied(true)
      toast.success(t("assistant.tokensDeviceCopied"))
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Ignore clipboard permission denials
    }
  }

  return (
    <div className={cn("space-y-3", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-foreground" />
          <span className="truncate font-medium text-foreground">
            {flow.status === "starting"
              ? t("assistant.tokensDeviceStarting")
              : flow.status === "exchanging"
                ? t("assistant.tokensDeviceExchanging")
                : t("assistant.tokensDeviceWaiting")}
          </span>
        </div>
        {siteBadge && (
          <span className="shrink-0 rounded-full bg-muted/60 px-2.5 py-0.5 text-[11px] text-muted-foreground">
            {siteBadge}
          </span>
        )}
      </div>

      {flow.status === "waiting" && flow.userCode && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="font-mono text-lg font-semibold tracking-[0.18em] text-foreground tabular-nums">
              {flow.userCode}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("assistant.tokensDeviceCopyCode")}
              onClick={() => void handleCopy()}
            >
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <CountdownBadge key={flow.userCode} expiresAt={flow.expiresAt} />
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void launchTokensAuthorize(flow.verificationUriComplete)}
            >
              <ExternalLinkIcon className="size-3" />
              {t("assistant.tokensDeviceOpenBrowser")}
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}

      {flow.status !== "waiting" && (
        <div className="flex justify-end">
          <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
    </div>
  )
}
