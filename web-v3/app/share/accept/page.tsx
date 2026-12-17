"use client"

// Top-level Device Share invite acceptance page (`/share/accept`).
// Aligned with `/claim` (`SignInShell`, inline account switcher, direct OIDC login redirect, `ResultCard`):
//   - Accepts `?token=<share_token>` or `#token=<share_token>` (hash preferred when copied from share URLs).
//   - Previews the shared device name, platform, owner, protection mode, and collaborator scope before joining.
//   - Handles account switching when an invite is restricted to a specific email (`invite_email_mismatch`).

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useState } from "react"
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleAlertIcon,
  LaptopIcon,
  LockIcon,
  ShieldCheckIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react"

import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import {
  AuthHeaderActions,
  ResultCard,
  SignInShell,
} from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner, Spinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  acceptShareInvite,
  ControlApiError,
  previewShareInvite,
} from "@/lib/api/control-http"
import { tryDirectOidcRedirect } from "@/lib/auth/oidc"
import { APP_CONFIG } from "@/lib/config"
import type { MessageKey } from "@/lib/i18n"
import { buildSignInHref } from "@/lib/oauth/consent"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DevicePlatform, ShareInvitePreviewResponse } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceHref } from "@/lib/workbench/tree"

type ShareAcceptView =
  | { kind: "checking" }
  | { kind: "confirm"; token: string; preview: ShareInvitePreviewResponse }
  | { kind: "accepted"; deviceId: string; deviceName: string; requiresHostPairing: boolean }
  | { kind: "invalid"; message: string; allowAccountSwitch?: boolean }

function formatPlatform(platform: DevicePlatform | string): string {
  switch (platform) {
    case "macos":
    case "darwin":
      return "macOS"
    case "windows":
    case "win32":
      return "Windows"
    case "linux":
      return "Linux"
    default:
      return platform
  }
}

function readTokenFromHash(): string {
  if (typeof window === "undefined") return ""
  const rawHash = window.location.hash.replace(/^#/, "")
  if (!rawHash) return ""
  const params = new URLSearchParams(rawHash)
  return (params.get("token") ?? "").trim()
}

function mapShareError(
  err: unknown,
  t: (key: MessageKey) => string
): { message: string; allowAccountSwitch: boolean } {
  if (err instanceof ControlApiError) {
    switch (err.code) {
      case "cannot_share_self":
        return { message: t("sharing.acceptErrorSelf"), allowAccountSwitch: true }
      case "invite_email_mismatch":
        return { message: t("sharing.acceptErrorEmailMismatch"), allowAccountSwitch: true }
      case "share_invite_revoked":
        return { message: t("sharing.acceptErrorRevoked"), allowAccountSwitch: false }
      case "share_invite_expired":
        return { message: t("sharing.acceptErrorExpired"), allowAccountSwitch: false }
      case "share_invite_exhausted":
        return { message: t("sharing.acceptErrorExhausted"), allowAccountSwitch: false }
      case "share_invite_not_found":
        return { message: t("sharing.acceptErrorNotFound"), allowAccountSwitch: false }
      default:
        break
    }
  }
  const msg = err instanceof Error && err.message ? err.message : t("sharing.acceptErrorNotFound")
  return { message: msg, allowAccountSwitch: false }
}

function ShareAcceptPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { ready, accounts, activeAccount, switchAccount, getFreshAccessToken, refreshDevices } = useWorkbench()

  const queryToken = (searchParams.get("token") ?? "").trim()
  const [hashToken, setHashToken] = useState("")
  const [hashChecked, setHashChecked] = useState(false)

  useEffect(() => {
    setHashToken(readTokenFromHash())
    setHashChecked(true)
  }, [])

  const inviteToken = queryToken || hashToken
  const returnTo = inviteToken
    ? `/share/accept?token=${encodeURIComponent(inviteToken)}`
    : "/share/accept"

  const [view, setView] = useState<ShareAcceptView>({ kind: "checking" })
  const [accepting, setAccepting] = useState(false)

  // Redirect unauthenticated web visitors directly to OIDC IdP or `/sign-in`, preserving the invite token.
  useEffect(() => {
    if (!ready || !hashChecked || activeAccount) return
    let alive = true
    void tryDirectOidcRedirect(returnTo).then((redirected) => {
      if (alive && !redirected) {
        router.replace(buildSignInHref(returnTo))
      }
    })
    return () => {
      alive = false
    }
  }, [activeAccount, hashChecked, ready, returnTo, router])

  const loadPreview = useCallback(
    async (token: string) => {
      if (!activeAccount) return
      setView({ kind: "checking" })
      try {
        const accessToken = await getFreshAccessToken()
        const preview = await previewShareInvite(activeAccount.serverUrl, accessToken, token)
        if (preview.already_accepted) {
          await refreshDevices().catch(() => undefined)
          setView({
            kind: "accepted",
            deviceId: preview.device_id,
            deviceName: preview.device_name,
            requiresHostPairing: preview.requires_host_pairing,
          })
          return
        }
        setView({ kind: "confirm", token, preview })
      } catch (err) {
        const mapped = mapShareError(err, t)
        setView({
          kind: "invalid",
          message: mapped.message,
          allowAccountSwitch: mapped.allowAccountSwitch,
        })
      }
    },
    [activeAccount, getFreshAccessToken, refreshDevices, t]
  )

  useEffect(() => {
    if (!ready || !hashChecked || !activeAccount) return
    if (view.kind === "accepted") return
    if (!inviteToken) {
      setView({ kind: "invalid", message: t("sharing.acceptMissingToken") })
      return
    }
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPreview(inviteToken)
    })
    return () => {
      alive = false
    }
    // Re-verify automatically when the user switches accounts inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, hashChecked, activeAccount?.accountId, inviteToken])

  const handleAccept = async (token: string) => {
    if (!activeAccount || accepting) return
    setAccepting(true)
    try {
      const accessToken = await getFreshAccessToken()
      const res = await acceptShareInvite(activeAccount.serverUrl, accessToken, token)
      await refreshDevices().catch(() => undefined)
      setView({
        kind: "accepted",
        deviceId: res.device.id,
        deviceName: res.device.name,
        requiresHostPairing: res.requires_host_pairing,
      })
    } catch (err) {
      const mapped = mapShareError(err, t)
      setView({
        kind: "invalid",
        message: mapped.message,
        allowAccountSwitch: mapped.allowAccountSwitch,
      })
    } finally {
      setAccepting(false)
    }
  }

  if (!ready || !hashChecked || !activeAccount) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  const switchAccountHref = buildSignInHref(returnTo, { addAccount: true })

  const renderAccountCard = (disabled: boolean) => (
    <div className="flex w-full items-center gap-3 rounded-card bg-card p-4 text-left text-sm">
      <UserAvatar user={activeAccount.user} className="size-9 text-sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-foreground">
          {activeAccount.user.display_name || activeAccount.user.email}
        </p>
        {activeAccount.user.email && (
          <p className="truncate text-xs text-muted-foreground">{activeAccount.user.email}</p>
        )}
      </div>
      {accounts.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button type="button" variant="ghost" size="sm" disabled={disabled} />}
          >
            {t("sharing.acceptSwitchAccount")}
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
          disabled={disabled}
          onClick={() => router.push(switchAccountHref)}
        >
          {t("sharing.acceptSwitchAccount")}
        </Button>
      )}
    </div>
  )

  return (
    <SignInShell
      brandName={APP_CONFIG.brandName}
      homeHref="/"
      headerEnd={<AuthHeaderActions />}
    >
      {view.kind === "checking" && (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t("sharing.acceptChecking")}</span>
        </div>
      )}

      {view.kind === "confirm" && (() => {
        const { preview } = view
        const encrypted = preview.device_mode_hint === "encrypted"
        const showGreenLock = encrypted && isDesktopApp()
        const permissions = [
          t("sharing.acceptPerm1"),
          t("sharing.acceptPerm2"),
          t("sharing.acceptPerm3"),
        ]
        return (
          <div className="flex w-full max-w-md flex-col items-center text-center">
            <Badge variant="secondary" className="mb-3">
              <UsersIcon className="size-3" />
              {t("sharing.acceptOwnerLine", { owner: preview.owner_display_name })}
            </Badge>
            <p className="text-sm text-muted-foreground">{t("sharing.acceptIntro")}</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight break-words text-foreground">
              {preview.device_name}
            </h1>

            {/* Device summary card */}
            <div className="mt-6 flex w-full items-center justify-between gap-3 rounded-card bg-card px-5 py-4 text-left text-sm">
              <div className="flex min-w-0 items-center gap-3">
                <LaptopIcon className="size-4.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">
                    {formatPlatform(preview.device_platform)}
                  </p>
                  <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        preview.device_presence === "online" ? "bg-success" : "bg-muted-foreground/50"
                      )}
                      aria-hidden="true"
                    />
                    {preview.device_presence === "online" ? t("devices.online") : t("devices.offline")}
                  </p>
                </div>
              </div>
              <Badge variant={showGreenLock ? "success" : "secondary"}>
                {encrypted ? <LockIcon className="size-3" /> : <ShieldCheckIcon className="size-3" />}
                {encrypted ? t("devices.modeEncrypted") : t("devices.modeNormal")}
              </Badge>
            </div>

            {/* Active account card */}
            <div className="mt-3 w-full">{renderAccountCard(accepting)}</div>

            {/* Collaborator permissions summary */}
            <div className="mt-3 w-full rounded-card bg-card p-5 text-left text-sm">
              <p className="flex items-center gap-2 font-medium text-foreground">
                <ShieldCheckIcon className="size-4 shrink-0 text-muted-foreground" />
                <span>{t("sharing.acceptAsAccount")}</span>
              </p>
              <ul className="mt-3 flex list-disc flex-col gap-2 pl-5 text-xs leading-relaxed text-muted-foreground">
                {permissions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {preview.requires_host_pairing && (
                <div className="mt-3 flex items-start gap-2 rounded-xl bg-background px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  <LockIcon
                    className={cn(
                      "mt-0.5 size-3.5 shrink-0",
                      showGreenLock ? "text-success" : "text-muted-foreground"
                    )}
                    aria-hidden="true"
                  />
                  <span>{t("sharing.acceptEncryptedNotice")}</span>
                </div>
              )}
            </div>

            <Button
              type="button"
              size="lg"
              className="mt-7 w-full"
              disabled={accepting}
              onClick={() => void handleAccept(view.token)}
            >
              {accepting ? (
                <>
                  <Spinner className="size-4 text-primary-foreground" />
                  <span>{t("sharing.accepting")}</span>
                </>
              ) : (
                t("sharing.acceptAction")
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="mt-2 w-full text-foreground-secondary hover:text-foreground"
              disabled={accepting}
              nativeButton={false}
              render={<Link href="/" />}
            >
              {t("sharing.acceptDecline")}
            </Button>
          </div>
        )
      })()}

      {view.kind === "accepted" && (
        <ResultCard
          icon={CheckCircle2Icon}
          tone="success"
          title={t("sharing.acceptSuccessTitle", { name: view.deviceName })}
          description={
            view.requiresHostPairing
              ? t("sharing.acceptSuccessEncryptedDesc")
              : t("sharing.acceptSuccessDesc")
          }
        >
          <Button
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href={deviceHref(view.deviceId)} />}
          >
            {t("sharing.acceptOpenDevice")}
          </Button>
          <Button
            variant="ghost"
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("sharing.acceptBackHome")}
          </Button>
        </ResultCard>
      )}

      {view.kind === "invalid" && (
        <div className="flex w-full max-w-md flex-col items-center gap-4">
          <ResultCard
            icon={CircleAlertIcon}
            tone="destructive"
            title={t("sharing.acceptInvalidTitle")}
            description={view.message}
          >
            <Button
              size="lg"
              variant="outline"
              className="w-full"
              nativeButton={false}
              render={<Link href="/" />}
            >
              {t("sharing.acceptBackHome")}
            </Button>
          </ResultCard>
          {view.allowAccountSwitch && renderAccountCard(false)}
        </div>
      )}
    </SignInShell>
  )
}

export default function ShareAcceptPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <ShareAcceptPageInner />
    </Suspense>
  )
}
