"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowLeftIcon, CheckIcon, CopyIcon, ExternalLinkIcon, LoaderCircleIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  detectTokensRegion,
  launchTokensAuthorize,
  resolveAvailableTokensSites,
  startTokensConnect,
  TOKENS_SITES,
  tokensHostLabel,
} from "@/lib/assistant/tokens"
import { useAssistant } from "@/lib/state/assistant-context"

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

/**
 * Unified modal for connecting Tokens Anywhere:
 *   - Desktop (RFC 8628 Device Flow): choose Global (`.com`), China (`.cn`), or custom URL, then wait for approval.
 *   - Web (OAuth 2.0 PKCE): choose from the control-plane configured sites (e.g. Global `.com` / China `.cn`)
 *     and redirect straight to the selected site's authorize page.
 */
export function TokensConnectDialog({
  open,
  onOpenChange,
  returnTo = "/orches?settings=orches",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  returnTo?: string
}) {
  const { t } = useI18n()
  const {
    tokensStatus,
    tokensDeviceFlow,
    canUseDeviceFlow,
    startTokensDeviceConnect,
    cancelTokensDeviceConnect,
  } = useAssistant()

  const [showCustom, setShowCustom] = useState(false)
  const [customUrl, setCustomUrl] = useState("")
  const [copied, setCopied] = useState(false)
  const [redirectingSite, setRedirectingSite] = useState<string | null>(null)
  const wasConnectedRef = useRef(Boolean(tokensStatus?.connected))

  // Auto-close the dialog as soon as device authorization finishes and connects.
  useEffect(() => {
    const connected = Boolean(tokensStatus?.connected)
    if (open && connected && !wasConnectedRef.current) {
      onOpenChange(false)
    }
    wasConnectedRef.current = connected
  }, [onOpenChange, open, tokensStatus?.connected])

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      cancelTokensDeviceConnect()
      setShowCustom(false)
      setCopied(false)
      setRedirectingSite(null)
    }
    onOpenChange(next)
  }

  const handleStart = async (tokensUrl: string) => {
    const trimmed = tokensUrl.trim()
    if (!trimmed) return
    if (canUseDeviceFlow) {
      void startTokensDeviceConnect({ tokensUrl: trimmed })
      return
    }
    if (!tokensStatus?.client_id) {
      toast.error(t("assistant.tokensNotConfigured"))
      return
    }
    if (redirectingSite) return
    setRedirectingSite(trimmed)
    try {
      const url = await startTokensConnect({
        tokensUrl: trimmed,
        clientId: tokensStatus.client_id,
        returnTo,
      })
      await launchTokensAuthorize(url)
    } catch (err) {
      setRedirectingSite(null)
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCopy = async () => {
    if (!tokensDeviceFlow?.userCode) return
    try {
      await navigator.clipboard.writeText(tokensDeviceFlow.userCode)
      setCopied(true)
      toast.success(t("assistant.tokensDeviceCopied"))
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error(t("common.copyFailed"))
    }
  }

  const activeHost = tokensDeviceFlow ? tokensHostLabel(tokensDeviceFlow.tokensUrl) : ""
  const webSites = canUseDeviceFlow ? [] : resolveAvailableTokensSites(tokensStatus)

  const siteLabel = (site: string) => {
    const region = detectTokensRegion(site)
    if (region === "com") return t("assistant.tokensSiteComTitle")
    if (region === "cn") return t("assistant.tokensSiteCnTitle")
    return tokensHostLabel(site)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("assistant.connectTokens")}</DialogTitle>
          <DialogDescription>
            {tokensDeviceFlow ? activeHost : t("assistant.tokensDialogDesc")}
          </DialogDescription>
        </DialogHeader>

        {!tokensDeviceFlow ? (
          <div className="space-y-3 pt-1">
            <div className="space-y-2.5">
              {canUseDeviceFlow ? (
                <>
                  <Button
                    type="button"
                    variant="default"
                    className="h-12 w-full justify-between rounded-xl px-4"
                    onClick={() => void handleStart(TOKENS_SITES.com)}
                  >
                    <span className="font-medium">{t("assistant.tokensSiteComTitle")}</span>
                    <span className="font-mono text-xs opacity-75">tokens-anywhere.com</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-12 w-full justify-between rounded-xl px-4"
                    onClick={() => void handleStart(TOKENS_SITES.cn)}
                  >
                    <span className="font-medium">{t("assistant.tokensSiteCnTitle")}</span>
                    <span className="font-mono text-xs text-muted-foreground">tokens-anywhere.cn</span>
                  </Button>
                </>
              ) : (
                webSites.map((site, idx) => {
                  const isBusy = redirectingSite === site
                  const isPrimary = idx === 0
                  return (
                    <Button
                      key={site}
                      type="button"
                      variant={isPrimary ? "default" : "outline"}
                      disabled={redirectingSite !== null}
                      className="h-12 w-full justify-between rounded-xl px-4"
                      onClick={() => void handleStart(site)}
                    >
                      <span className="flex items-center gap-2 font-medium">
                        {isBusy && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                        {siteLabel(site)}
                      </span>
                      <span
                        className={
                          isPrimary
                            ? "font-mono text-xs opacity-75"
                            : "font-mono text-xs text-muted-foreground"
                        }
                      >
                        {tokensHostLabel(site)}
                      </span>
                    </Button>
                  )
                })
              )}
            </div>

            {canUseDeviceFlow &&
              (!showCustom ? (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => setShowCustom(true)}
                    className="rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                  >
                    {t("assistant.tokensCustomToggle")}
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    const trimmed = customUrl.trim()
                    if (!/^https?:\/\/\S+$/i.test(trimmed)) {
                      toast.error(t("assistant.tokensInvalidUrl"))
                      return
                    }
                    void handleStart(trimmed)
                  }}
                  className="flex items-center gap-2 pt-1"
                >
                  <Input
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                    placeholder={t("assistant.tokensSiteCustomPlaceholder")}
                    className="h-9 flex-1 font-mono text-sm"
                    autoFocus
                  />
                  <Button type="submit" size="sm" disabled={!customUrl.trim()}>
                    {t("common.connect")}
                  </Button>
                </form>
              ))}
          </div>
        ) : (
          <div className="space-y-4 pt-1">
            {tokensDeviceFlow.status === "waiting" && tokensDeviceFlow.userCode ? (
              <>
                <div className="flex flex-col items-center gap-2 rounded-2xl bg-muted/45 px-4 py-5 text-center">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-2xl font-semibold tracking-[0.2em] text-foreground tabular-nums">
                      {tokensDeviceFlow.userCode}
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
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
                    <span>{t("assistant.tokensDeviceWaiting")}</span>
                    <CountdownBadge key={tokensDeviceFlow.userCode} expiresAt={tokensDeviceFlow.expiresAt} />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={cancelTokensDeviceConnect}
                  >
                    <ArrowLeftIcon className="size-3.5" />
                    {t("assistant.tokensBackToSites")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void launchTokensAuthorize(tokensDeviceFlow.verificationUriComplete)}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    {t("assistant.tokensDeviceOpenBrowser")}
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex flex-col items-center gap-3 py-6 text-center">
                <LoaderCircleIcon className="size-5 animate-spin text-foreground" />
                <p className="text-sm text-muted-foreground">
                  {tokensDeviceFlow.status === "exchanging"
                    ? t("assistant.tokensDeviceExchanging")
                    : t("assistant.tokensDeviceStarting")}
                </p>
                <Button type="button" variant="ghost" size="xs" onClick={cancelTokensDeviceConnect}>
                  {t("common.cancel")}
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
