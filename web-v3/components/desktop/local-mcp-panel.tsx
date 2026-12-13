"use client"

// Reusable local MCP control & external client connection card (SSoT for Device Settings › External Control
// on Desktop). Supports offline mode, standard protection, and loopback-only encrypted mode.

import { useCallback, useEffect, useMemo, useState } from "react"
import { ChevronDownIcon, EyeIcon, EyeOffIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Row } from "@/components/workbench/settings-parts"
import { buildExternalMcpJsonSnippets } from "@/lib/assistant/local-mcp"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import type { DesktopBridge, LocalAdminLocalMcpConfig } from "@/lib/platform/desktop"
import { cn } from "@/lib/utils"

export function LocalMcpRows({
  bridge,
  allowMcp,
  disabled = false,
  defaultDetailsOpen = false,
  label,
  hint,
  onToggle,
}: {
  bridge: DesktopBridge
  allowMcp: boolean
  disabled?: boolean
  defaultDetailsOpen?: boolean
  label?: string
  hint?: string
  onToggle: (allow: boolean) => Promise<void>
}) {
  const { t } = useI18n()
  const rowLabel = label ?? t("devices.allowLocalMcp")
  const rowHint = hint ?? t("devices.allowLocalMcpDesc")
  const [toggling, setToggling] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(defaultDetailsOpen)
  const [config, setConfig] = useState<LocalAdminLocalMcpConfig | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rotating, setRotating] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [snippetKind, setSnippetKind] = useState<"stdio" | "http">("stdio")

  const loadConfig = useCallback(
    async (force = false) => {
      if (!bridge.auth.getLocalMcp || (!force && !allowMcp)) {
        return
      }
      setLoading(true)
      setLoadError(null)
      try {
        const next = await bridge.auth.getLocalMcp()
        setConfig(next)
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [allowMcp, bridge]
  )

  useEffect(() => {
    if (!allowMcp || !detailsOpen || !bridge.auth.getLocalMcp) return
    let cancelled = false
    void bridge.auth
      .getLocalMcp()
      .then((next) => {
        if (!cancelled) {
          setConfig(next)
          setLoadError(null)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [allowMcp, bridge, detailsOpen])

  const visibleConfig = allowMcp ? config : null
  const visibleLoadError = allowMcp ? loadError : null

  const snippets = useMemo(
    () => (visibleConfig && visibleConfig.allow_mcp ? buildExternalMcpJsonSnippets(visibleConfig) : null),
    [visibleConfig]
  )

  const handleToggle = async (next: boolean) => {
    setToggling(true)
    try {
      await onToggle(next)
      resetMcpSessions()
      if (!next) {
        setConfig(null)
        setLoadError(null)
        setShowToken(false)
      } else if (detailsOpen) {
        await loadConfig(true)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setToggling(false)
    }
  }

  const handleRotate = async () => {
    if (!bridge.auth.rotateLocalMcpToken) return
    setRotating(true)
    try {
      const next = await bridge.auth.rotateLocalMcpToken()
      setConfig(next)
      resetMcpSessions()
      toast.success(t("devices.localMcpRotated"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRotating(false)
    }
  }

  const activeSnippet = snippets ? (snippetKind === "stdio" ? snippets.stdioJson : snippets.httpJson) : ""

  return (
    <>
      <Row label={rowLabel} hint={rowHint}>
        <Switch
          checked={allowMcp}
          disabled={disabled || toggling}
          aria-label={rowLabel}
          onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
        />
      </Row>

      {allowMcp && bridge.auth.getLocalMcp && (
        <div className="py-3">
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 text-left text-sm text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          >
            <span>{t("devices.localMcpShowDetails")}</span>
            <ChevronDownIcon
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                detailsOpen && "rotate-180"
              )}
            />
          </button>

          {detailsOpen && (
            <div className="mt-3 space-y-3">
              {(loading || (!visibleConfig && !visibleLoadError)) ? (
                <p className="text-xs text-muted-foreground">{t("common.loading")}</p>
              ) : visibleLoadError ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                  <span className="min-w-0 break-words">{visibleLoadError}</span>
                  <Button type="button" variant="outline" size="xs" onClick={() => void loadConfig(true)}>
                    {t("common.refresh")}
                  </Button>
                </div>
              ) : visibleConfig?.url ? (
                <>
                  {/* Streamable HTTP endpoint */}
                  <div className="rounded-xl bg-background px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">{t("devices.localMcpEndpoint")}</span>
                      <CopyButton value={visibleConfig.url} size="icon-xs" copyFailedLabel={t("common.copyFailed")} />
                    </div>
                    <code className="mt-0.5 block break-all font-mono text-xs text-foreground">{visibleConfig.url}</code>
                  </div>

                  {/* Bearer token */}
                  {visibleConfig.token && (
                    <div className="rounded-xl bg-background px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">{t("devices.localMcpToken")}</span>
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={showToken ? t("common.hidePassword") : t("common.showPassword")}
                            onClick={() => setShowToken((v) => !v)}
                          >
                            {showToken ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                          </Button>
                          <CopyButton value={visibleConfig.token} size="icon-xs" copyFailedLabel={t("common.copyFailed")} />
                          {bridge.auth.rotateLocalMcpToken && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={rotating}
                              onClick={() => void handleRotate()}
                              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <RefreshCwIcon className={cn("size-3", rotating && "animate-spin")} />
                              {t("devices.localMcpRotateToken")}
                            </Button>
                          )}
                        </div>
                      </div>
                      <code className="mt-0.5 block break-all font-mono text-xs text-foreground">
                        {showToken ? visibleConfig.token : "••••••••••••••••••••••••••••"}
                      </code>
                    </div>
                  )}

                  {/* Copyable Claude Desktop / Cursor / Codex JSON snippet */}
                  {snippets && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div
                          className="inline-flex rounded-full bg-background p-0.5 ring-1 ring-border/70"
                          role="tablist"
                          aria-label={t("devices.localMcpClientConfig")}
                        >
                          {(["stdio", "http"] as const).map((kind) => (
                            <button
                              key={kind}
                              type="button"
                              role="tab"
                              aria-selected={snippetKind === kind}
                              onClick={() => setSnippetKind(kind)}
                              className={cn(
                                "rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                                snippetKind === kind
                                  ? "bg-foreground text-background"
                                  : "text-muted-foreground hover:text-foreground"
                              )}
                            >
                              {kind === "stdio" ? "stdio" : "HTTP"}
                            </button>
                          ))}
                        </div>
                        <CopyButton
                          value={activeSnippet}
                          label={t("devices.localMcpCopyConfig")}
                          variant="outline"
                          size="xs"
                          copyFailedLabel={t("common.copyFailed")}
                        />
                      </div>
                      <pre className="max-h-44 overflow-auto rounded-xl bg-background p-3 font-mono text-[11px] leading-relaxed text-foreground">
                        {activeSnippet}
                      </pre>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}
        </div>
      )}
    </>
  )
}
