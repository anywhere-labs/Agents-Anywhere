"use client"

// Top-level static Device Flow authorization claim page (`/claim`, spec §4.3).
// Supports `?code=XXXX-XXXX` prefill and manual 8-char Crockford Base32 input.
// Clearly distinguishes `device` (business-only) vs `full` (Desktop full user) privilege tiers.

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useState } from "react"
import {
  CheckCircle2Icon,
  KeyRoundIcon,
  LoaderCircleIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react"
import { toast } from "sonner"

import { BrandWordmark } from "@/components/brand-wordmark"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  claimDeviceAuthorization,
  previewDeviceAuthorization,
} from "@/lib/api/control-http"
import { formatCrockfordCode8, normalizeCrockfordCode8 } from "@/lib/mesh/pairing"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceAuthPreview } from "@/lib/types/v3"

function ClaimPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { ready, activeAccount, getFreshAccessToken } = useWorkbench()

  const initialCode = searchParams.get("code") ?? ""
  const [codeInput, setCodeInput] = useState(
    formatCrockfordCode8(initialCode) ?? initialCode.toUpperCase()
  )
  const [preview, setPreview] = useState<DeviceAuthPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [claimed, setClaimed] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const normalized = normalizeCrockfordCode8(codeInput)
  const formatted = normalized ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : null

  useEffect(() => {
    if (ready && !activeAccount) {
      const next = formatted ? `/claim?code=${encodeURIComponent(formatted)}` : "/claim"
      router.replace(`/sign-in?next=${encodeURIComponent(next)}`)
    }
  }, [activeAccount, formatted, ready, router])

  const loadPreview = useCallback(
    async (userCode: string) => {
      if (!activeAccount) return
      setLoadingPreview(true)
      setError(null)
      setPreview(null)
      try {
        const token = await getFreshAccessToken()
        const res = await previewDeviceAuthorization(activeAccount.serverUrl, token, userCode)
        setPreview(res)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingPreview(false)
      }
    },
    [activeAccount, getFreshAccessToken]
  )

  useEffect(() => {
    if (!ready || !activeAccount || !initialCode || !formatted || preview || loadingPreview || error) {
      return
    }
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPreview(formatted)
    })
    return () => {
      alive = false
    }
    // Only auto-preview once when arriving with `?code=XXXX-XXXX`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, activeAccount])

  const handleClaim = async () => {
    if (!activeAccount || !preview || !formatted) return
    setClaiming(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      await claimDeviceAuthorization(activeAccount.serverUrl, token, formatted)
      setClaimed(true)
      toast.success(t("claim.success"))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg)
    } finally {
      setClaiming(false)
    }
  }

  if (!ready || !activeAccount) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-md space-y-6 rounded-card bg-card p-6">
        <div className="space-y-2 text-center">
          <div className="flex justify-center">
            <BrandWordmark size="sm" />
          </div>
          <h1 className="font-heading text-xl font-semibold tracking-tight text-foreground">
            {t("claim.title")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("claim.desc")}</p>
        </div>

        {claimed ? (
          <div className="space-y-4 rounded-2xl bg-background p-5 text-center">
            <CheckCircle2Icon className="mx-auto size-8 text-success" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t("claim.successTitle")}</p>
              <p className="text-xs text-muted-foreground">{t("claim.successDesc")}</p>
            </div>
            <Button variant="outline" size="sm" render={<Link href="/" />} nativeButton={false}>
              {t("claim.backHome")}
            </Button>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (preview && formatted) void handleClaim()
              else if (formatted) void loadPreview(formatted)
            }}
          >
            <Field label={t("claim.codeLabel")} htmlFor="claim-code" error={error ?? undefined}>
              <Input
                id="claim-code"
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="XXXX-XXXX"
                className="text-center font-mono text-lg tracking-widest"
                value={codeInput}
                onChange={(e) => {
                  setCodeInput(e.target.value.toUpperCase())
                  setPreview(null)
                  setError(null)
                }}
                onBlur={() => {
                  if (formatted) setCodeInput(formatted)
                }}
              />
            </Field>

            {preview && (
              <div className="space-y-3 rounded-2xl bg-background p-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t("claim.accessLevel")}</span>
                  <Badge variant={preview.access_level === "full" ? "destructive" : "secondary"}>
                    {preview.access_level === "full"
                      ? t("claim.levelFull")
                      : t("claim.levelDevice")}
                  </Badge>
                </div>
                {preview.client_label && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">{t("claim.sourceLabel")}</span>
                    <span className="truncate font-medium text-foreground">{preview.client_label}</span>
                  </div>
                )}
                <div className="flex items-start gap-2 border-t border-border pt-2.5 text-muted-foreground">
                  {preview.access_level === "full" ? (
                    <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                  ) : (
                    <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
                  )}
                  <span>
                    {preview.access_level === "full"
                      ? t("claim.levelFullWarn")
                      : t("claim.levelDeviceHint")}
                  </span>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button variant="ghost" size="sm" render={<Link href="/" />} nativeButton={false}>
                {t("common.cancel")}
              </Button>
              {!preview ? (
                <Button type="submit" disabled={!formatted || loadingPreview}>
                  {loadingPreview ? (
                    <LoaderCircleIcon className="size-4 animate-spin" />
                  ) : (
                    <KeyRoundIcon className="size-4" />
                  )}
                  {t("claim.continue")}
                </Button>
              ) : (
                <Button type="submit" disabled={claiming}>
                  {claiming && <LoaderCircleIcon className="size-4 animate-spin" />}
                  {t("claim.approve")}
                </Button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

export default function ClaimPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <ClaimPageInner />
    </Suspense>
  )
}
