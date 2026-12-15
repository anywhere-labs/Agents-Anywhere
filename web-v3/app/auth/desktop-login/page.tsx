"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  LaptopIcon,
  LoaderCircleIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { AuthHeaderActions, ResultCard, SignInShell } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  normalizeServerUrlForCompare,
  parseDesktopLoginParams,
} from "@/lib/auth/desktop-handoff"
import { APP_CONFIG } from "@/lib/config"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

type HandoffPhase =
  | "booting"
  | "not_desktop"
  | "invalid"
  | "same_account"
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
  const [switchBusy, setSwitchBusy] = useState(false)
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
  useEffect(() => {
    if (!bridge || !parsed) return
    const status = desktopState?.status
    if (!status) return
    const key = `${parsed.serverUrl}::${parsed.userId}::${parsed.loginToken}`
    if (startedKeyRef.current === key) return
    startedKeyRef.current = key

    let cancelled = false
    void (async () => {
      if (status.logged_in && status.user) {
        const sameUser = status.user.id === parsed.userId
        const sameServer =
          normalizeServerUrlForCompare(status.server_url) ===
          normalizeServerUrlForCompare(parsed.serverUrl)
        if (sameUser && sameServer) {
          const authStatus = await bridge.auth.status().catch(() => null)
          if (cancelled) return
          if (authStatus?.access_level === "full") {
            setPhase("same_account")
            return
          }
          // Existing local session is device-tier (e.g. from CLI `aa-connector login`).
          // Run Web-to-Desktop handoff to upgrade in place to a full-access user session.
          upgradingSameAccountRef.current = true
          await beginHandoff()
          return
        }
        if (!cancelled) setPhase("confirm_switch")
        return
      }
      upgradingSameAccountRef.current = false
      if (!cancelled) await beginHandoff()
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

  const handleSwitchAndSignIn = async () => {
    if (!bridge || switchBusy) return
    setSwitchBusy(true)
    try {
      await bridge.auth.logout({ unbind: false })
      await beginHandoff()
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setPhase("error")
    } finally {
      setSwitchBusy(false)
    }
  }

  const currentAccountLabel =
    desktopState?.status?.user?.email ||
    desktopState?.status?.user?.name ||
    desktopState?.status?.user?.id ||
    ""
  const targetAccountLabel = parsed?.userLabel || parsed?.userId || ""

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

  if (phase === "confirm_switch") {
    return (
      <SignInShell brandName={APP_CONFIG.brandName} homeHref="/" headerEnd={<AuthHeaderActions />}>
        <ResultCard
          icon={LaptopIcon}
          title={t("desktopHandoff.switchTitle")}
          description={t("desktopHandoff.switchDesc", {
            current: currentAccountLabel,
            target: targetAccountLabel,
          })}
        >
          <div className="flex w-full flex-col gap-2">
            <Button
              size="lg"
              className="w-full"
              disabled={switchBusy}
              onClick={() => void handleSwitchAndSignIn()}
            >
              {switchBusy && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("desktopHandoff.switchConfirm")}
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="w-full"
              disabled={switchBusy}
              onClick={() => router.replace("/")}
            >
              {t("desktopHandoff.keepCurrent")}
            </Button>
          </div>
        </ResultCard>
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
