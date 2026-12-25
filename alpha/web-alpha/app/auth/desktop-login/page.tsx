"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  LaptopIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { AuthHeaderActions, ResultCard, SignInShell } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner, Spinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  classifyDesktopLoginHandoff,
  isOfficialControlServer,
  normalizeServerUrlForCompare,
  parseDesktopLoginParams,
} from "@/lib/auth/desktop-handoff"
import { APP_CONFIG } from "@/lib/config"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

type HandoffPhase =
  | "booting"
  | "not_desktop"
  | "invalid"
  | "same_account"
  | "confirm_login"
  | "confirm_switch"
  | "starting"
  | "waiting"
  | "approved"
  | "denied"
  | "expired"
  | "error"

const POLL_MS = 1200

function DesktopLoginInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { ready, desktopState, refreshDesktopState } = useWorkbench()
  const bridge = ready ? getDesktopBridge() : null

  const parsed = useMemo(() => parseDesktopLoginParams(searchParams), [searchParams])
  const [phase, setPhase] = useState<HandoffPhase>("booting")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [officialControlUrl, setOfficialControlUrl] = useState<string>(APP_CONFIG.cloudServerUrl)
  const startedKeyRef = useRef<string | null>(null)
  const upgradingSameAccountRef = useRef(false)
  const finalizedRef = useRef(false)

  const effectivePhase: HandoffPhase = !ready
    ? "booting"
    : !bridge
      ? "not_desktop"
      : !parsed
        ? "invalid"
        : phase

  const completeApproved = useCallback(async () => {
    if (finalizedRef.current) return
    finalizedRef.current = true
    upgradingSameAccountRef.current = false
    setPhase("approved")
    if (bridge && parsed) {
      try {
        const currentSettings = await bridge.settings.get().catch(() => null)
        if (
          currentSettings &&
          normalizeServerUrlForCompare(currentSettings.controlUrl) !==
            normalizeServerUrlForCompare(parsed.serverUrl)
        ) {
          await bridge.settings.setControlUrl(parsed.serverUrl).catch(() => undefined)
        }
      } catch {
        // Non-fatal: Connector already stored the profile server URL.
      }
    }
    await refreshDesktopState().catch(() => undefined)
    toast.success(t("desktopHandoff.approvedToast"))
    router.replace("/")
  }, [bridge, parsed, refreshDesktopState, router, t])

  const beginHandoff = useCallback(async () => {
    if (!bridge || !parsed) return
    if (!bridge.auth.loginHandoffStart) {
      setErrorMessage(t("desktopHandoff.invalidDesc"))
      setPhase("error")
      return
    }
    setPhase("starting")
    setErrorMessage(null)
    try {
      await bridge.network?.allowRemoteOrigin(parsed.serverUrl).catch(() => undefined)
      const started = await bridge.auth.loginHandoffStart({
        serverUrl: parsed.serverUrl,
        userId: parsed.userId,
        loginToken: parsed.loginToken,
        watch: true,
      })
      if (started.status === "approved") {
        await completeApproved()
        return
      }
      if (started.status === "rejected") {
        setPhase("denied")
        return
      }
      if (started.status === "expired") {
        setPhase("expired")
        return
      }
      setPhase("waiting")
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setPhase("error")
    }
  }, [bridge, completeApproved, parsed, t])

  // Decide initial action once Connector status is known.
  // Security invariant: NEVER call `allowRemoteOrigin`, `loginHandoffStart`, or `setControlUrl`
  // before the user explicitly confirms in Desktop — except when already signed in to the exact
  // same `userId` + `serverUrl` upgrading a CLI `device`-tier session to `full`.
  useEffect(() => {
    if (!bridge || !parsed) return
    const status = desktopState?.status
    if (!status) return
    const key = `${parsed.serverUrl}::${parsed.userId}::${parsed.loginToken}`
    if (startedKeyRef.current === key) return
    startedKeyRef.current = key

    let cancelled = false
    void (async () => {
      const desktopSettings = await bridge.settings.get().catch(() => null)
      if (cancelled) return
      if (desktopSettings && desktopSettings.defaultControlUrl !== undefined) {
        setOfficialControlUrl(desktopSettings.defaultControlUrl)
      } else {
        setOfficialControlUrl(APP_CONFIG.cloudServerUrl)
      }

      const preliminary = classifyDesktopLoginHandoff({ parsed, status })
      if (preliminary === "upgrade_same_account") {
        const authStatus = await bridge.auth.status().catch(() => null)
        if (cancelled) return
        const decision = classifyDesktopLoginHandoff({
          parsed,
          status,
          authAccessLevel: authStatus?.access_level ?? null,
        })
        if (decision === "same_account" || authStatus?.access_level === "full") {
          setPhase("same_account")
          return
        }
        // Existing local session is device-tier (e.g. from CLI `anywhere-cli login`) on the exact
        // same account and server. Upgrade in place to a full-access user session.
        upgradingSameAccountRef.current = true
        await beginHandoff()
        return
      }

      upgradingSameAccountRef.current = false
      if (!cancelled) {
        setPhase(preliminary === "confirm_switch" ? "confirm_switch" : "confirm_login")
      }
    })()
    return () => {
      cancelled = true
    }
  }, [beginHandoff, bridge, desktopState?.status, parsed])

  // Observe live Desktop status updates in case ConnectorSupervisor's login_watch completes first.
  useEffect(() => {
    if (phase !== "waiting" && phase !== "starting") return
    if (!bridge || !parsed) return
    const status = desktopState?.status
    if (!status?.logged_in) return
    if (
      status.user?.id === parsed.userId &&
      normalizeServerUrlForCompare(status.server_url) ===
        normalizeServerUrlForCompare(parsed.serverUrl)
    ) {
      let cancelled = false
      void (async () => {
        if (upgradingSameAccountRef.current) {
          const authStatus = await bridge.auth.status().catch(() => null)
          if (cancelled || authStatus?.access_level !== "full") return
        }
        if (!cancelled) await completeApproved()
      })()
      return () => {
        cancelled = true
      }
    }
  }, [bridge, completeApproved, desktopState?.status, parsed, phase])

  // Poll `bridge.auth.loginPoll()` while waiting for the browser tab to approve/decline.
  useEffect(() => {
    if (phase !== "waiting" || !bridge || !parsed) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (cancelled) return
      try {
        const res = await bridge.auth.loginPoll()
        if (cancelled) return
        if (res.status === "approved") {
          await completeApproved()
          return
        }
        if (res.status === "denied") {
          setPhase("denied")
          return
        }
        if (res.status === "expired") {
          setPhase("expired")
          return
        }
        if (res.status === "none") {
          if (
            res.auth?.logged_in &&
            res.auth.access_level === "full" &&
            res.auth.user?.id === parsed.userId &&
            normalizeServerUrlForCompare(res.auth.server_url) ===
              normalizeServerUrlForCompare(parsed.serverUrl)
          ) {
            await completeApproved()
            return
          }
        }
      } catch (err) {
        if (cancelled) return
        setErrorMessage(err instanceof Error ? err.message : String(err))
        setPhase("error")
        return
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, POLL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, POLL_MS)

    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [bridge, completeApproved, parsed, phase])

  const handleCancel = async () => {
    await bridge?.auth.loginCancel?.().catch(() => undefined)
    router.replace("/")
  }

  const handleConfirmLogin = async () => {
    if (!bridge || confirmBusy) return
    setConfirmBusy(true)
    try {
      await beginHandoff()
    } finally {
      setConfirmBusy(false)
    }
  }

  const handleSwitchAndSignIn = async () => {
    if (!bridge || confirmBusy) return
    setConfirmBusy(true)
    try {
      await bridge.auth.logout({ unbind: false })
      await beginHandoff()
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setPhase("error")
    } finally {
      setConfirmBusy(false)
    }
  }

  const currentAccountLabel =
    desktopState?.status?.user?.email ||
    desktopState?.status?.user?.name ||
    desktopState?.status?.user?.id ||
    ""
  const currentServerUrl = desktopState?.status?.server_url?.trim() || ""
  const targetAccountLabel = parsed?.userLabel || parsed?.userId || ""
  const isOfficialTarget = parsed
    ? isOfficialControlServer(parsed.serverUrl, officialControlUrl)
    : false

  if (effectivePhase === "booting" || effectivePhase === "starting") {
    return <FullPageSpinner label={t("devices.addDesktopStarting")} />
  }

  if (effectivePhase === "waiting") {
    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <div
          data-desktop-handoff-waiting=""
          className="flex w-full max-w-sm flex-col items-center text-center"
        >
          <Spinner className="size-8 stroke-[1.5] text-muted-foreground" />
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-balance text-foreground">
            {t("desktopHandoff.waitingTitle")}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-balance text-muted-foreground">
            {targetAccountLabel
              ? t("desktopHandoff.waitingDesc", { target: targetAccountLabel })
              : t("desktopHandoff.waitingDescAnonymous")}
          </p>
          <div className="mt-8 flex w-full flex-col gap-2">
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="w-full"
              onClick={() => void handleCancel()}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      </SignInShell>
    )
  }

  if (effectivePhase === "same_account") {
    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <ResultCard
          icon={CheckCircle2Icon}
          tone="success"
          title={t("desktopHandoff.alreadySignedInTitle")}
          description={t("desktopHandoff.alreadySignedInDesc", {
            account: currentAccountLabel || targetAccountLabel,
          })}
        >
          <Button size="lg" className="w-full" onClick={() => router.replace("/")}>
            {t("desktopHandoff.backHome")}
          </Button>
        </ResultCard>
      </SignInShell>
    )
  }

  if ((effectivePhase === "confirm_login" || effectivePhase === "confirm_switch") && parsed) {
    const isSwitch = effectivePhase === "confirm_switch"
    const heading = isSwitch
      ? isOfficialTarget
        ? t("desktopHandoff.switchTitle")
        : t("desktopHandoff.switchUnofficialTitle")
      : isOfficialTarget
        ? t("desktopHandoff.confirmTitle")
        : t("desktopHandoff.confirmUnofficialTitle")
    const summary = isSwitch
      ? t("desktopHandoff.switchDesc")
      : isOfficialTarget
        ? t("desktopHandoff.confirmDesc")
        : t("desktopHandoff.confirmUnofficialDesc")
    const primaryLabel = isSwitch
      ? isOfficialTarget
        ? t("desktopHandoff.switchConfirm")
        : t("desktopHandoff.switchUnofficialConfirm")
      : isOfficialTarget
        ? t("desktopHandoff.confirmContinue")
        : t("desktopHandoff.confirmUnofficialContinue")
    const secondaryLabel = isSwitch ? t("desktopHandoff.keepCurrent") : t("common.cancel")
    const hasCurrentDetails = isSwitch && Boolean(currentAccountLabel || currentServerUrl)

    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <div
          data-desktop-handoff-confirm-card={effectivePhase}
          data-desktop-handoff-official={isOfficialTarget ? "true" : "false"}
          className="flex w-full max-w-md flex-col items-center text-center"
        >
          {isOfficialTarget ? (
            <LaptopIcon className="size-8 stroke-[1.5] text-muted-foreground" aria-hidden />
          ) : (
            <ShieldAlertIcon className="size-8 stroke-[1.5] text-warning" aria-hidden />
          )}

          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-balance text-foreground">
            {heading}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-balance text-muted-foreground">
            {summary}
          </p>

          <div className="mt-7 w-full rounded-card bg-card px-5 py-4 text-left">
            <dl className="divide-y divide-border">
              {hasCurrentDetails && (
                <div className="pb-3.5">
                  <dt className="text-xs text-muted-foreground">
                    {currentAccountLabel
                      ? t("desktopHandoff.currentAccountField")
                      : t("desktopHandoff.currentServerField")}
                  </dt>
                  {currentAccountLabel && (
                    <dd className="mt-1 text-sm font-medium break-words text-muted-foreground">
                      {currentAccountLabel}
                    </dd>
                  )}
                  {currentServerUrl && (
                    <dd className="mt-0.5 font-mono text-xs leading-snug break-all text-muted-foreground">
                      {currentServerUrl}
                    </dd>
                  )}
                </div>
              )}

              {targetAccountLabel && (
                <div className={cn("py-3.5", !hasCurrentDetails && "pt-0")}>
                  <dt className="text-xs text-muted-foreground">
                    {t("desktopHandoff.accountField")}
                  </dt>
                  <dd className="mt-1 text-sm font-medium break-words text-foreground">
                    {targetAccountLabel}
                  </dd>
                </div>
              )}

              <div className={cn("pt-3.5", !hasCurrentDetails && !targetAccountLabel && "pt-0")}>
                <dt className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                  <span>{t("desktopHandoff.serverField")}</span>
                  {isOfficialTarget ? (
                    <Badge variant="secondary">{t("desktopHandoff.officialBadge")}</Badge>
                  ) : (
                    <Badge variant="warning" data-desktop-handoff-unofficial-badge="">
                      {t("desktopHandoff.unofficialBadge")}
                    </Badge>
                  )}
                </dt>
                <dd
                  data-desktop-handoff-server=""
                  className="mt-1.5 font-mono text-sm leading-snug break-all text-foreground"
                >
                  {parsed.serverUrl}
                </dd>
              </div>
            </dl>
          </div>

          {!isOfficialTarget && (
            <div
              role="note"
              data-desktop-handoff-unofficial-notice=""
              className="mt-3 w-full rounded-card bg-warning/10 px-5 py-3.5 text-left text-sm leading-relaxed text-warning"
            >
              {t("desktopHandoff.unofficialNotice")}
            </div>
          )}

          <Button
            type="button"
            size="lg"
            className="mt-7 w-full"
            data-desktop-handoff-confirm=""
            disabled={confirmBusy}
            onClick={() => void (isSwitch ? handleSwitchAndSignIn() : handleConfirmLogin())}
          >
            {confirmBusy && <Spinner className="size-4 text-primary-foreground" />}
            {primaryLabel}
          </Button>
          <Button
            type="button"
            size="lg"
            variant="ghost"
            className="mt-2 w-full"
            data-desktop-handoff-cancel=""
            disabled={confirmBusy}
            onClick={() => router.replace("/")}
          >
            {secondaryLabel}
          </Button>
        </div>
      </SignInShell>
    )
  }

  if (effectivePhase === "approved") {
    return <FullPageSpinner label={t("desktopHandoff.approvedToast")} />
  }

  const title =
    effectivePhase === "not_desktop"
      ? t("desktopHandoff.onlyInDesktopTitle")
      : effectivePhase === "invalid"
        ? t("desktopHandoff.invalidTitle")
        : effectivePhase === "denied"
          ? t("desktopHandoff.deniedTitle")
          : effectivePhase === "expired"
            ? t("desktopHandoff.expiredTitle")
            : t("desktopHandoff.failedTitle")

  const description =
    effectivePhase === "not_desktop"
      ? t("desktopHandoff.onlyInDesktopDesc")
      : effectivePhase === "invalid"
        ? t("desktopHandoff.invalidDesc")
        : effectivePhase === "denied"
          ? t("desktopHandoff.deniedDesc")
          : effectivePhase === "expired"
            ? t("desktopHandoff.expiredDesc")
            : (errorMessage ?? t("desktopHandoff.invalidDesc"))

  return (
    <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
      <ResultCard icon={CircleAlertIcon} tone="destructive" title={title} description={description}>
        <Button size="lg" className="w-full" onClick={() => router.replace("/")}>
          {t("desktopHandoff.backHome")}
        </Button>
      </ResultCard>
    </SignInShell>
  )
}

export default function DesktopLoginPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <DesktopLoginInner />
    </Suspense>
  )
}
