"use client"

// Reusable Apple-style outbound proxy configuration card shared by:
// - Desktop General Settings ("网络代理": Agents Anywhere service proxy, never Agents)
// - Agent Settings ("网络代理": per-agent outbound proxy, isolated from service proxy)

import { LoaderCircleIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, Row } from "@/components/workbench/settings-parts"
import { isImeComposing } from "@/lib/ui/ime"
import type { ProxyMode } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const PROXY_MODE_OPTIONS = [
  { id: "system", labelKey: "proxy.modeSystem" },
  { id: "custom", labelKey: "proxy.modeCustom" },
  { id: "direct", labelKey: "proxy.modeDirect" },
] as const

const SUPPORTED_PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:", "socks:"])

export function validateProxyUrlClient(raw: string): "required" | "invalid" | null {
  const trimmed = raw.trim()
  if (!trimmed) return "required"
  if (/[\r\n\t\s]/u.test(trimmed)) return "invalid"
  try {
    const parsed = new URL(trimmed)
    if (!SUPPORTED_PROXY_SCHEMES.has(parsed.protocol) || !parsed.hostname) return "invalid"
    if (parsed.port) {
      const p = Number(parsed.port)
      if (!Number.isInteger(p) || p < 1 || p > 65535) return "invalid"
    }
    return null
  } catch {
    return "invalid"
  }
}

export function ProxyConfigCard({
  idPrefix,
  mode,
  url,
  noProxy,
  disabled = false,
  saving = false,
  dirty = false,
  error = null,
  modeHint,
  directLabel,
  onModeChange,
  onUrlChange,
  onNoProxyChange,
  onSaveCustom,
}: {
  idPrefix: string
  mode: ProxyMode
  url: string
  noProxy: string
  disabled?: boolean
  saving?: boolean
  dirty?: boolean
  error?: string | null
  modeHint?: string
  directLabel?: string
  onModeChange: (mode: ProxyMode) => void
  onUrlChange: (url: string) => void
  onNoProxyChange: (noProxy: string) => void
  onSaveCustom: () => void
}) {
  const { t } = useI18n()

  const handleEnterSave = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return
    if (e.key === "Enter") {
      e.preventDefault()
      if (!disabled && !saving) onSaveCustom()
    }
  }

  return (
    <Card>
      <Row label={t("proxy.modeLabel")} hint={modeHint}>
        <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
          {PROXY_MODE_OPTIONS.map(({ id, labelKey }) => (
            <button
              key={id}
              type="button"
              disabled={disabled || saving}
              aria-pressed={mode === id}
              onClick={() => onModeChange(id)}
              className={cn(
                "flex h-7 items-center rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
                mode === id ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {id === "direct" && directLabel ? directLabel : t(labelKey)}
            </button>
          ))}
        </div>
      </Row>

      {mode === "custom" && (
        <div className="space-y-3 py-3">
          <div className="space-y-1.5">
            <label className="text-sm text-foreground" htmlFor={`${idPrefix}-proxy-url`}>
              {t("proxy.urlLabel")}
            </label>
            <Input
              id={`${idPrefix}-proxy-url`}
              value={url}
              disabled={disabled || saving}
              onChange={(e) => onUrlChange(e.target.value)}
              onKeyDown={handleEnterSave}
              placeholder={t("proxy.urlPlaceholder")}
              className="font-mono text-sm"
              spellCheck={false}
              autoComplete="off"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm text-foreground" htmlFor={`${idPrefix}-no-proxy`}>
              {t("proxy.noProxyLabel")}
            </label>
            <Input
              id={`${idPrefix}-no-proxy`}
              value={noProxy}
              disabled={disabled || saving}
              onChange={(e) => onNoProxyChange(e.target.value)}
              onKeyDown={handleEnterSave}
              placeholder={t("proxy.noProxyPlaceholder")}
              className="font-mono text-sm"
              spellCheck={false}
              autoComplete="off"
            />
            <p className="text-xs text-muted-foreground">{t("proxy.noProxyHint")}</p>
          </div>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-0.5">
            {dirty && <span className="mr-auto text-xs text-muted-foreground">{t("agent.unsaved")}</span>}
            <Button
              type="button"
              size="sm"
              disabled={disabled || saving || !dirty}
              onClick={onSaveCustom}
            >
              {saving && <LoaderCircleIcon className="size-3.5 animate-spin" />}
              {t("proxy.saveAction")}
            </Button>
          </div>
        </div>
      )}
    </Card>
  )
}
