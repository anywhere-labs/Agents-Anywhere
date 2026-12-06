"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowLeftIcon, CheckIcon, CopyIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react"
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
  launchTokensAuthorize,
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
 * Two-step modal for connecting Tokens Anywhere via RFC 8628 Device Flow:
 *   Step 1: Choose site — Global (`tokens-anywhere.com`, emphasized primary button), China (`tokens-anywhere.cn`),
 *           or an optional collapsible custom URL.
 *   Step 2: In-modal verification code + countdown while waiting for browser approval; auto-closes once connected.
 */
export function TokensConnectDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const {
    tokensStatus,
    tokensDeviceFlow,
    startTokensDeviceConnect,
    cancelTokensDeviceConnect,
  } = useAssistant()

  const [showCustom, setShowCustom] = useState(false)
  const [customUrl, setCustomUrl] = useState("")
  const [copied, setCopied] = useState(false)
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
    }
    onOpenChange(next)
  }

  const handleStart = (tokensUrl: string) => {
    const trimmed = tokensUrl.trim()
    if (!trimmed) return
    void startTokensDeviceConnect({ tokensUrl: trimmed })
  }

  const handleCopy = async () => {
    if (!tokensDeviceFlow?.userCode) return
    try {
      await navigator.clipboard.writeText(tokensDeviceFlow.userCode)
      setCopied(true)
      toast.success(t("assistant.tokensDeviceCopied"))
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // ignore clipboard errors
    }
  }

  const activeHost = tokensDeviceFlow ? tokensHostLabel(tokensDeviceFlow.tokensUrl) : ""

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
              <Button
                type="button"
                variant="default"
                className="h-12 w-full justify-between rounded-xl px-4"
                onClick={() => handleStart(TOKENS_SITES.com)}
              >
                <span className="font-medium">{t("assistant.tokensSiteComTitle")}</span>
                <span className="font-mono text-xs opacity-75">tokens-anywhere.com</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-12 w-full justify-between rounded-xl px-4"
                onClick={() => handleStart(TOKENS_SITES.cn)}
              >
                <span className="font-medium">{t("assistant.tokensSiteCnTitle")}</span>
                <span className="font-mono text-xs text-muted-foreground">tokens-anywhere.cn</span>
              </Button>
            </div>

            {!showCustom ? (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  onClick={() => setShowCustom(true)}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  {t("assistant.tokensCustomToggle")}
                </button>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  handleStart(customUrl)
                }}
                className="flex items-center gap-2 pt-1"
              >
                <Input
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder={t("assistant.tokensSiteCustomPlaceholder")}
                  className="h-9 flex-1 font-mono text-xs"
                  autoFocus
                />
                <Button type="submit" size="sm" disabled={!customUrl.trim()}>
                  {t("common.connect")}
                </Button>
              </form>
            )}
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
                    <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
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
                <Loader2Icon className="size-5 animate-spin text-foreground" />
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
