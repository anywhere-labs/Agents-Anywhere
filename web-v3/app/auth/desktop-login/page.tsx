"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  LaptopIcon,
  LoaderCircleIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { AuthHeaderActions, ResultCard, SignInShell } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner } from "@/components/spinner"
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
  const { desktopState, refreshDesktopState } = useWorkbench()
  const bridge = getDesktopBridge()

  const parsed = useMemo(() => parseDesktopLoginParams(searchParams), [searchParams])
  const [phase, setPhase] = useState<HandoffPhase>(() => {
    if (!bridge) return "not_desktop"
    if (!parsed) return "invalid"
    return "booting"
  })
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [officialControlUrl, setOfficialControlUrl] = useState<string>(APP_CONFIG.cloudServerUrl)
  const startedKeyRef = useRef<string | null>(null)
  const upgradingSameAccountRef = useRef(false)
  const finalizedRef = useRef(false)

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

  if (phase === "booting" || phase === "starting") {
    return <FullPageSpinner label={t("devices.addDesktopStarting")} />
  }

  if (phase === "waiting") {
    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <div
          data-desktop-handoff-waiting=""
          className="flex flex-col items-center gap-4 rounded-2xl border border-border bg-card p-6 text-center"
        >
          <div className="flex size-12 items-center justify-center rounded-full bg-background ring-1 ring-border">
            <LoaderCircleIcon className="size-6 animate-spin text-foreground" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-lg font-semibold text-foreground">
              {t("desktopHandoff.waitingTitle")}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {targetAccountLabel
                ? t("desktopHandoff.waitingDesc", { target: targetAccountLabel })
                : t("desktopHandoff.waitingDescAnonymous")}
            </p>
          </div>
          <Button type="button" variant="outline" className="w-full" onClick={() => void handleCancel()}>
            {t("common.cancel")}
          </Button>
        </div>
      </SignInShell>
    )
  }

  if (phase === "same_account") {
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

  if ((phase === "confirm_login" || phase === "confirm_switch") && parsed) {
    const isSwitch = phase === "confirm_switch"
    const heading = isSwitch
      ? isOfficialTarget
        ? t("desktopHandoff.switchTitle")
        : t("desktopHandoff.switchUnofficialTitle")
      : isOfficialTarget
        ? t("desktopHandoff.confirmTitle")
        : t("desktopHandoff.confirmUnofficialTitle")
    const summary = isSwitch
      ? t("desktopHandoff.switchDesc", {
          current: currentAccountLabel,
          target: targetAccountLabel,
        })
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

    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <div
          data-desktop-handoff-confirm-card={phase}
          data-desktop-handoff-official={isOfficialTarget ? "true" : "false"}
          className={cn(
            "flex w-full max-w-md flex-col items-center gap-5 rounded-2xl border bg-card p-6 text-center shadow-xs",
            isOfficialTarget ? "border-border" : "border-amber-500/35"
          )}
        >
          <div className="flex flex-col items-center gap-2.5">
            <div
              className={cn(
                "flex size-12 items-center justify-center rounded-full ring-1",
                isOfficialTarget
                  ? "bg-background text-foreground ring-border"
                  : "bg-amber-500/12 text-amber-600 ring-amber-500/30 dark:text-amber-400"
              )}
            >
              {isOfficialTarget ? (
                <LaptopIcon className="size-5" aria-hidden />
              ) : (
                <ShieldAlertIcon className="size-5" aria-hidden />
              )}
            </div>
            {!isOfficialTarget && (
              <span
                data-desktop-handoff-unofficial-badge=""
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
              >
                {t("desktopHandoff.unofficialBadge")}
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <h1 className="text-lg font-semibold tracking-tight text-balance text-foreground">
              {heading}
            </h1>
            <p className="text-sm leading-relaxed text-balance text-muted-foreground">{summary}</p>
          </div>

          <div className="w-full divide-y divide-border/60 rounded-xl border border-border/70 bg-background/80 text-left text-xs">
            {isSwitch && currentAccountLabel && (
              <div className="flex flex-col gap-0.5 px-3.5 py-2.5">
                <span className="text-muted-foreground">
                  {t("desktopHandoff.currentAccountField")}
                </span>
                <span className="font-medium break-words text-foreground">
                  {currentAccountLabel}
                </span>
              </div>
            )}
            {isSwitch && currentServerUrl && (
              <div className="flex flex-col gap-0.5 px-3.5 py-2.5">
                <span className="text-muted-foreground">
                  {t("desktopHandoff.currentServerField")}
                </span>
                <span className="font-mono break-all text-muted-foreground">
                  {currentServerUrl}
                </span>
              </div>
            )}
            {targetAccountLabel && (
              <div className="flex flex-col gap-0.5 px-3.5 py-2.5">
                <span className="text-muted-foreground">{t("desktopHandoff.accountField")}</span>
                <span className="font-medium break-words text-foreground">
                  {targetAccountLabel}
                </span>
              </div>
            )}
            <div className="flex flex-col gap-1 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{t("desktopHandoff.serverField")}</span>
                <span
                  className={cn(
                    "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
                    isOfficialTarget
                      ? "bg-muted text-muted-foreground"
                      : "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                  )}
                >
                  {isOfficialTarget
                    ? t("desktopHandoff.officialBadge")
                    : t("desktopHandoff.unofficialBadge")}
                </span>
              </div>
              <span
                data-desktop-handoff-server=""
                className="font-mono text-[12px] leading-snug break-all text-foreground"
              >
                {parsed.serverUrl}
              </span>
            </div>
          </div>

          {!isOfficialTarget && (
            <div
              role="note"
              data-desktop-handoff-unofficial-notice=""
              className="w-full rounded-xl border border-amber-500/25 bg-amber-500/8 px-3.5 py-2.5 text-left text-xs leading-relaxed text-amber-800 dark:text-amber-200"
            >
              {t("desktopHandoff.unofficialNotice")}
            </div>
          )}

          <div className="flex w-full flex-col gap-2">
            <Button
              size="lg"
              className="w-full"
              data-desktop-handoff-confirm=""
              disabled={confirmBusy}
              onClick={() => void (isSwitch ? handleSwitchAndSignIn() : handleConfirmLogin())}
            >
              {confirmBusy && <LoaderCircleIcon className="size-4 animate-spin" />}
              {primaryLabel}
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="w-full"
              data-desktop-handoff-cancel=""
              disabled={confirmBusy}
              onClick={() => router.replace("/")}
            >
              {secondaryLabel}
            </Button>
          </div>
        </div>
      </SignInShell>
    )
  }

  if (phase === "approved") {
    return <FullPageSpinner label={t("desktopHandoff.approvedToast")} />
  }

  const title =
    phase === "not_desktop"
      ? t("desktopHandoff.onlyInDesktopTitle")
      : phase === "invalid"
        ? t("desktopHandoff.invalidTitle")
        : phase === "denied"
          ? t("desktopHandoff.deniedTitle")
          : phase === "expired"
            ? t("desktopHandoff.expiredTitle")
            : t("desktopHandoff.failedTitle")

  const description =
    phase === "not_desktop"
      ? t("desktopHandoff.onlyInDesktopDesc")
      : phase === "invalid"
        ? t("desktopHandoff.invalidDesc")
        : phase === "denied"
          ? t("desktopHandoff.deniedDesc")
          : phase === "expired"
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
