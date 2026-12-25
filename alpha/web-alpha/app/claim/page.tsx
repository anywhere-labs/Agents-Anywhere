"use client"

// Top-level RFC 8628 Device Flow authorization page (`/claim`, spec §4.3).
// Aligned with Anywhere UI's `SignInShell`, `Tokens Anywhere /oauth/device`, and `Anywhere Account /oauth/consent`:
//   - Skips the single-button `/sign-in` interstitial on OIDC deployments via one-shot direct IdP redirect.
//   - Clean 3-state UX: Code Entry (when no `?code=`) -> Verify Code + Current Account + Permissions -> ResultCard.
//   - Never mixes the manual code input into the confirmation screen once a code is verified.

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useState } from "react"
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleAlertIcon,
  CircleXIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  UserPlusIcon,
} from "lucide-react"

import { UserAvatar } from "@/components/console/user-avatar"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import {
  AuthHeaderActions,
  ResultCard,
  SignInShell,
  StepHeading,
} from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner, Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  claimDeviceAuthorization,
  previewDeviceAuthorization,
} from "@/lib/api/control-http"
import { tryDirectOidcRedirect } from "@/lib/auth/oidc"
import { APP_CONFIG } from "@/lib/config"
import { formatCrockfordCode8, normalizeCrockfordCode8 } from "@/lib/mesh/pairing"
import { buildSignInHref } from "@/lib/oauth/consent"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceAuthPreview } from "@/lib/types/v3"

type ClaimView =
  | { kind: "entry"; error?: string }
  | { kind: "checking" }
  | { kind: "confirm"; code: string; preview: DeviceAuthPreview }
  | { kind: "approved" }
  | { kind: "cancelled" }
  | { kind: "invalid"; message: string }

function ClaimPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { ready, accounts, activeAccount, switchAccount, getFreshAccessToken } = useWorkbench()

  const initialRaw = searchParams.get("code") ?? ""
  const initialFormatted = formatCrockfordCode8(initialRaw)
  const [codeInput, setCodeInput] = useState(initialFormatted ?? initialRaw.toUpperCase())
  const [activeCode, setActiveCode] = useState<string | null>(initialFormatted)
  const [view, setView] = useState<ClaimView>(() =>
    initialFormatted ? { kind: "checking" } : { kind: "entry" }
  )
  const [claiming, setClaiming] = useState(false)

  const normalized = normalizeCrockfordCode8(codeInput)
  const formatted = normalized ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : null
  const effectiveCode = activeCode ?? formatted
  const returnTo = effectiveCode ? `/claim?code=${encodeURIComponent(effectiveCode)}` : "/claim"

  // Unauthenticated Web visits on OIDC skip the single-button `/sign-in` hop directly to unified login.
  useEffect(() => {
    if (!ready || activeAccount) return
    let alive = true
    void tryDirectOidcRedirect(returnTo).then((redirected) => {
      if (alive && !redirected) {
        router.replace(buildSignInHref(returnTo))
      }
    })
    return () => {
      alive = false
    }
  }, [activeAccount, ready, returnTo, router])

  const loadPreview = useCallback(
    async (userCode: string, fromQuery: boolean) => {
      if (!activeAccount) return
      setActiveCode(userCode)
      setView({ kind: "checking" })
      try {
        const token = await getFreshAccessToken()
        const preview = await previewDeviceAuthorization(activeAccount.serverUrl, token, userCode)
        setView({ kind: "confirm", code: userCode, preview })
      } catch (err) {
        const message = err instanceof Error && err.message ? err.message : t("claim.invalidDesc")
        if (fromQuery) {
          setView({ kind: "invalid", message })
        } else {
          setActiveCode(null)
          setView({ kind: "entry", error: message })
        }
      }
    },
    [activeAccount, getFreshAccessToken, t]
  )

  useEffect(() => {
    const codeToLoad = initialFormatted ?? activeCode
    if (!ready || !activeAccount || !codeToLoad) return
    if (view.kind === "approved" || view.kind === "cancelled") return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPreview(codeToLoad, true)
    })
    return () => {
      alive = false
    }
    // Re-verify automatically on initial query code or when switching accounts inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, activeAccount?.accountId, initialFormatted])

  const handleClaim = async (code: string) => {
    if (!activeAccount || claiming) return
    setClaiming(true)
    try {
      const token = await getFreshAccessToken()
      await claimDeviceAuthorization(activeAccount.serverUrl, token, code)
      setView({ kind: "approved" })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setView({ kind: "invalid", message: msg })
    } finally {
      setClaiming(false)
    }
  }

  const resetToEntry = () => {
    setActiveCode(null)
    setCodeInput("")
    setView({ kind: "entry" })
    if (searchParams.get("code")) {
      router.replace("/claim")
    }
  }

  if (!ready || !activeAccount) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  const switchAccountHref = buildSignInHref(returnTo, { addAccount: true })

  return (
    <SignInShell
      brandName={APP_CONFIG.brandName}
      homeHref="/"
      headerEnd={<AuthHeaderActions />}
    >
      {view.kind === "checking" && (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t("claim.checking")}</span>
        </div>
      )}

      {view.kind === "entry" && (
        <div className="w-full max-w-sm space-y-6">
          <StepHeading title={t("claim.entryTitle")} description={t("claim.desc")} />
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (formatted) void loadPreview(formatted, false)
            }}
          >
            <Field label={t("claim.codeLabel")} htmlFor="claim-code" error={view.error}>
              <Input
                id="claim-code"
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="XXXX-XXXX"
                className="h-11 text-center font-mono text-lg tracking-widest uppercase"
                value={codeInput}
                onChange={(e) => {
                  setCodeInput(e.target.value.toUpperCase())
                  if (view.error) setView({ kind: "entry" })
                }}
                onBlur={() => {
                  if (formatted) setCodeInput(formatted)
                }}
              />
            </Field>
            <div className="space-y-2 pt-2">
              <Button type="submit" size="lg" className="w-full" disabled={!formatted}>
                {t("claim.continue")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="lg"
                className="w-full"
                nativeButton={false}
                render={<Link href="/" />}
              >
                {t("claim.backHome")}
              </Button>
            </div>
          </form>
        </div>
      )}

      {view.kind === "confirm" && (() => {
        const isFull = view.preview.access_level === "full"
        const clientTitle =
          view.preview.client_label?.trim() ||
          (isFull ? "Agents Anywhere Desktop" : "Agents Anywhere Connector")
        const permissions = isFull
          ? [t("claim.fullPerm1"), t("claim.fullPerm2"), t("claim.fullPerm3")]
          : [t("claim.devicePerm1"), t("claim.devicePerm2"), t("claim.devicePerm3")]
        return (
          <div className="flex w-full max-w-md flex-col items-center text-center">
            <p className="text-sm text-muted-foreground">{t("claim.confirmIntro")}</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight break-words text-foreground">
              {clientTitle}
            </h1>

            {/* Verification code card (no redundant input box) */}
            <div className="mt-7 w-full rounded-card bg-card px-5 py-5">
              <p className="text-xs text-muted-foreground">{t("claim.matchCodeHint")}</p>
              <p className="mt-2 font-mono text-2xl font-semibold tracking-widest tabular-nums text-foreground">
                {view.code}
              </p>
              <button
                type="button"
                onClick={resetToEntry}
                disabled={claiming}
                className="mt-2 text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
              >
                {t("claim.changeCode")}
              </button>
            </div>

            {/* Active account card with inline switcher */}
            <div className="mt-3 flex w-full items-center gap-3 rounded-card bg-card p-4 text-left text-sm">
              <UserAvatar user={activeAccount.user} className="size-9 text-sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-foreground">
                  {activeAccount.user.display_name || activeAccount.user.email}
                </p>
                {activeAccount.user.email && (
                  <p className="truncate text-xs text-muted-foreground">
                    {activeAccount.user.email}
                  </p>
                )}
              </div>
              {accounts.length > 1 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" disabled={claiming} />
                    }
                  >
                    {t("claim.switchAccount")}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60">
                    {accounts.map((acct) => (
                      <DropdownMenuItem
                        key={acct.accountId}
                        onClick={() => void switchAccount(acct.accountId)}
                      >
                        <UserAvatar user={acct.user} className="size-6 text-xs" />
                        <div className="min-w-0 flex-1 leading-tight">
                          <div className="truncate text-sm">
                            {acct.user.display_name || acct.user.email}
                          </div>
                          {acct.user.email && (
                            <div className="truncate text-xs text-muted-foreground">
                              {acct.user.email}
                            </div>
                          )}
                        </div>
                        {acct.accountId === activeAccount.accountId && (
                          <CheckIcon className="size-4 shrink-0" />
                        )}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => router.push(switchAccountHref)}>
                      <UserPlusIcon />
                      <span>{t("claim.useAnotherAccount")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={claiming}
                  onClick={() => router.push(switchAccountHref)}
                >
                  {t("claim.switchAccount")}
                </Button>
              )}
            </div>

            {/* Calm permissions summary */}
            <div className="mt-3 w-full rounded-card bg-card p-5 text-left text-sm">
              <p className="flex items-center gap-2 font-medium text-foreground">
                {isFull ? (
                  <ShieldAlertIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ShieldCheckIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span>{t("claim.permissionsHeading")}</span>
              </p>
              <ul className="mt-3 flex list-disc flex-col gap-2 pl-5 text-xs leading-relaxed text-muted-foreground">
                {permissions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>

            {/* Full-width stacked actions matching Anywhere Auth & Tokens Anywhere */}
            <Button
              type="button"
              size="lg"
              className="mt-7 w-full"
              disabled={claiming}
              onClick={() => void handleClaim(view.code)}
            >
              {claiming ? (
                <>
                  <Spinner className="size-4 text-primary-foreground" />
                  <span>{t("claim.approving")}</span>
                </>
              ) : (
                t("claim.approve")
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="mt-2 w-full"
              disabled={claiming}
              onClick={() => setView({ kind: "cancelled" })}
            >
              {t("common.cancel")}
            </Button>
          </div>
        )
      })()}

      {view.kind === "approved" && (
        <ResultCard
          icon={CheckCircle2Icon}
          tone="success"
          title={t("claim.successTitle")}
          description={t("claim.successDesc")}
        >
          <Button
            variant="outline"
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("claim.openWorkbench")}
          </Button>
        </ResultCard>
      )}

      {view.kind === "cancelled" && (
        <ResultCard
          icon={CircleXIcon}
          title={t("claim.cancelledTitle")}
          description={t("claim.cancelledDesc")}
        >
          <Button
            variant="outline"
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("claim.backHome")}
          </Button>
        </ResultCard>
      )}

      {view.kind === "invalid" && (
        <ResultCard
          icon={CircleAlertIcon}
          tone="destructive"
          title={t("claim.invalidTitle")}
          description={view.message}
        >
          <Button size="lg" variant="outline" className="w-full" onClick={resetToEntry}>
            {t("claim.enterAnotherCode")}
          </Button>
          <Button
            size="lg"
            variant="ghost"
            className="w-full"
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("claim.backHome")}
          </Button>
        </ResultCard>
      )}
    </SignInShell>
  )
}

export default function ClaimPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <ClaimPageInner />
    </Suspense>
  )
}
