"use client"

// Full-viewport AA v2-style editorial onboarding adapted cleanly for AA v3:
//   Page 0 — Welcome ("欢迎来到 Agents Anywhere / 您的跨设备 Agent 工作台。")
//   Page 1 — Step 1: Configure this computer & enable needed Agents (live v3 <DeviceAgents />)
//   Page 2 — Step 2: Sign in to your account (live v3 <SignInFlowBody /> or signed-in summary)
//   Page 3 — Complete ("You are all set.")
import "@/components/onboarding/onboarding.css"

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  LaptopIcon,
  PlusIcon,
  UserCheckIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { BrandWordmark } from "@/components/brand-wordmark"
import { useI18n } from "@/components/i18n-provider"
import { SlideFrame } from "@/components/onboarding/slide-frame"
import { SignInFlowBody, useSignInController } from "@/components/sign-in/sign-in-flow"
import { Button } from "@/components/ui/button"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import type { MessageKey } from "@/lib/i18n"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { agentLabel } from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

export const ONBOARDING_STORAGE_KEY = "aa.onboarding.v3.seen"

export const ONBOARDING_AGENTS = ["Claude Code", "Codex", "Antigravity", "DSH", "Pi"] as const

export interface OnboardingStepMeta {
  id: "welcome" | "device" | "account" | "complete"
  labelKey: MessageKey
}

export const ONBOARDING_STEPS: readonly OnboardingStepMeta[] = [
  { id: "welcome", labelKey: "onboarding.step.welcome" },
  { id: "device", labelKey: "onboarding.step.device" },
  { id: "account", labelKey: "onboarding.step.account" },
  { id: "complete", labelKey: "onboarding.step.complete" },
] as const

export function hasSeenOnboarding(): boolean {
  if (typeof window === "undefined") return true
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

export function markOnboardingSeen(): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1")
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function OnboardingDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  signedIn?: boolean
  onRequestSignIn?: () => void
}) {
  if (!open) return null
  return <OnboardingFlow onClose={() => onOpenChange(false)} />
}

function OnboardingFlow({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const router = useRouter()
  const { openRegisterDevice } = useWorkbenchUi()
  const { activeAccount, devices, sessions, tunnelManager } = useWorkbench()

  const signedIn = Boolean(activeAccount)
  const [page, setPage] = useState(0)
  const [direction, setDirection] = useState(1)
  const [transitioning, setTransitioning] = useState(false)
  const pageRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const navLockRef = useRef(false)
  const hasNavigatedRef = useRef(false)

  const finish = useCallback(() => {
    markOnboardingSeen()
    onClose()
  }, [onClose])

  const navigate = useCallback(
    async (next: number) => {
      if (navLockRef.current || next === page || next < 0 || next >= ONBOARDING_STEPS.length) return
      navLockRef.current = true
      hasNavigatedRef.current = true
      setTransitioning(true)
      const nextDirection = next > page ? 1 : -1
      if (!prefersReducedMotion() && pageRef.current && typeof pageRef.current.animate === "function") {
        const currentStyle = getComputedStyle(pageRef.current)
        const anim = pageRef.current.animate(
          [
            { opacity: currentStyle.opacity, transform: currentStyle.transform, filter: currentStyle.filter },
            { opacity: 0, transform: `translateX(${-nextDirection * 18}px)`, filter: "blur(4px)" },
          ],
          { duration: 220, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }
        )
        await anim.finished.catch(() => undefined)
      }
      setDirection(nextDirection)
      setPage(next)
      setTransitioning(false)
      navLockRef.current = false
    },
    [page]
  )

  useEffect(() => {
    if (!hasNavigatedRef.current) return
    viewportRef.current?.scrollTo({ top: 0, behavior: "instant" })
    pageRef.current?.querySelector("h1")?.focus({ preventScroll: true })
  }, [page])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || transitioning) {
        return
      }
      // Do not intercept keys when a child dialog (e.g. AgentInstallDialog / AgentSettingsDialog) is active.
      if (document.querySelector('[data-slot="dialog-content"]')) return
      if (event.key === "Escape") {
        event.preventDefault()
        finish()
        return
      }
      const target = event.target
      if (target instanceof HTMLElement && target.closest('input, textarea, select, button, a, [contenteditable="true"]')) {
        return
      }
      if (event.key === "ArrowLeft" && page > 0) {
        event.preventDefault()
        void navigate(page - 1)
      } else if (event.key === "ArrowRight" && page < ONBOARDING_STEPS.length - 1) {
        event.preventDefault()
        void navigate(page + 1)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [finish, navigate, page, transitioning])

  // Target device for Step 1: prefer local Desktop device, then first online device, then first device.
  const targetDevice = useMemo(
    () => devices.find((d) => d.is_local) ?? devices.find((d) => d.presence === "online") ?? devices[0] ?? null,
    [devices]
  )
  const targetId = targetDevice?.id ?? ""
  const targetMode = targetDevice?.mode_hint
  const targetPresence = targetDevice?.presence
  const tunnelDevice = useMemo(
    () => (targetId ? { id: targetId, mode_hint: targetMode, presence: targetPresence ?? "offline" } : null),
    [targetId, targetMode, targetPresence]
  )
  const deviceOnline = targetPresence === "online"

  const { info: deviceInfo } = useDevice(targetId || undefined)
  useEffect(() => {
    if (page !== 1 || !tunnelManager || !tunnelDevice || !deviceOnline) return
    void deviceInfoCache.load(tunnelManager, tunnelDevice)
  }, [deviceOnline, page, tunnelDevice, tunnelManager])

  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: tunnelDevice,
    deviceId: targetId,
    shown: page === 1 && Boolean(tunnelDevice),
    onNews: ({ kind, entry }) =>
      kind === "installed"
        ? toast.success(t("install.done", { agent: entry.name }))
        : toast.error(t("install.failedToast", { agent: entry.name })),
  })

  const listedAgents = useMemo<ListedAgent[]>(() => {
    if (!targetId) return []
    const counts = new Map<string, number>()
    for (const s of sessions) {
      if (s.device_id === targetId) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
    }
    if (deviceAgents.entries && deviceAgents.managed) {
      return deviceAgents.entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        entry,
        installed: isInstalled(entry),
        enabled: entry.enabled,
        running: entry.running > 0,
        count: counts.get(entry.id) ?? 0,
      }))
    }
    return (deviceInfo.status?.runtimes ?? []).map((r) => ({
      id: r.id,
      name: agentLabel(r.id, deviceInfo.status?.runtimes),
      entry: null,
      installed: true,
      enabled: true,
      running: false,
      count: counts.get(r.id) ?? 0,
    }))
  }, [deviceAgents.entries, deviceAgents.managed, deviceInfo.status?.runtimes, sessions, targetId])

  const refreshAgents = useCallback(() => {
    if (!tunnelManager || !tunnelDevice || !deviceOnline) return
    void deviceAgents.search()
    void deviceInfoCache.load(tunnelManager, tunnelDevice, true)
  }, [deviceAgents, deviceOnline, tunnelDevice, tunnelManager])

  // Live v3 Sign-in controller for Step 2.
  const handleSignInSuccess = useCallback(() => {
    void navigate(3)
  }, [navigate])

  const signInController = useSignInController({
    isAddingAccount: false,
    returnTo: "/",
    active: page === 2 && !signedIn,
    onSuccess: handleSignInSuccess,
  })

  return (
    <div
      ref={viewportRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("onboarding.welcomeTitle")}
      className="onboarding-viewport"
    >
      <div className="onboarding-shell">
        <header className="desktop-drag desktop-mac-standalone-header desktop-win-header-end flex min-h-16 shrink-0 items-center justify-between px-6 py-4 sm:px-10">
          <BrandWordmark size="default" className="text-foreground" />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("common.close")}
            onClick={finish}
            className="text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-4" />
          </Button>
        </header>

        <div className="onboarding-body">
          <main className="onboarding-main">
            <div
              key={page}
              ref={pageRef}
              className={page === 0 ? "slide-page slide-page-welcome" : "slide-page"}
              inert={transitioning}
              style={{ "--entry-x": `${direction * 22}px` } as CSSProperties}
            >
              {page === 0 && (
                <SlideFrame
                  id="welcome"
                  title={t("onboarding.welcomeTitle")}
                  description={t("onboarding.welcomeDesc")}
                  details={
                    <ul className="agent-list" aria-label={t("onboarding.supportedAgents")}>
                      {ONBOARDING_AGENTS.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  }
                  actions={
                    <>
                      <Button size="lg" onClick={() => void navigate(1)}>
                        {t("onboarding.startSetup")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <Button variant="ghost" size="lg" onClick={finish}>
                        {t("onboarding.skip")}
                      </Button>
                    </>
                  }
                />
              )}

              {page === 1 && (
                <SlideFrame
                  id="device"
                  kicker={t("onboarding.step1Kicker")}
                  title={t("onboarding.step1Title")}
                  titleSuffix={deviceOnline ? <CheckIcon className="completion-check" strokeWidth={2.1} /> : undefined}
                  description={
                    targetDevice && deviceOnline
                      ? t("onboarding.step1DescConnected", { name: targetDevice.name })
                      : t("onboarding.step1DescNoDevice")
                  }
                  sideContent={
                    <div className="onboarding-panel-card">
                      {targetDevice ? (
                        <DeviceAgents
                          tunnelManager={tunnelManager}
                          device={tunnelDevice}
                          online={deviceOnline}
                          state={deviceAgents}
                          agents={listedAgents}
                          loading={deviceOnline && !deviceInfo.status && !deviceAgents.entries && !deviceInfo.error}
                          refreshing={deviceInfo.loading}
                          onRefresh={refreshAgents}
                          onOpenTerminal={() => {
                            finish()
                            router.push(`/devices/${encodeURIComponent(targetDevice.id)}?tab=terminals`)
                          }}
                        />
                      ) : (
                        <div className="flex flex-col items-start gap-4 py-4">
                          <span className="flex size-10 items-center justify-center rounded-xl bg-secondary text-foreground">
                            <LaptopIcon className="size-5" />
                          </span>
                          <div className="space-y-1">
                            <div className="text-base font-medium text-foreground">
                              {t("onboarding.step1EmptyTitle")}
                            </div>
                            <p className="text-sm leading-relaxed text-muted-foreground">
                              {t("onboarding.step1EmptyDesc")}
                            </p>
                          </div>
                          {signedIn && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                finish()
                                openRegisterDevice()
                              }}
                            >
                              <PlusIcon className="size-4" />
                              {t("devices.addTitle")}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  }
                  actions={
                    <>
                      <Button size="lg" onClick={() => void navigate(2)}>
                        {t("onboarding.next")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <Button variant="ghost" size="lg" onClick={() => void navigate(0)}>
                        <ArrowLeftIcon className="size-4" />
                        {t("onboarding.back")}
                      </Button>
                    </>
                  }
                />
              )}

              {page === 2 && (
                <SlideFrame
                  id="account"
                  kicker={t("onboarding.step2Kicker")}
                  title={signedIn ? t("onboarding.step2TitleSignedIn") : t("onboarding.step2Title")}
                  titleSuffix={signedIn ? <CheckIcon className="completion-check" strokeWidth={2.1} /> : undefined}
                  description={
                    signedIn && activeAccount
                      ? t("onboarding.step2DescSignedIn", {
                          email: activeAccount.user.email ?? activeAccount.user.display_name ?? activeAccount.user.id,
                        })
                      : t("onboarding.step2Desc")
                  }
                  sideContent={
                    <div className="onboarding-panel-card">
                      {signedIn && activeAccount ? (
                        <div className="space-y-4">
                          <div className="flex items-center gap-3">
                            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground">
                              <UserCheckIcon className="size-5" />
                            </span>
                            <div className="min-w-0">
                              <div className="truncate text-base font-medium text-foreground">
                                {activeAccount.user.display_name || activeAccount.user.email}
                              </div>
                              <div className="truncate text-sm text-muted-foreground">
                                {activeAccount.user.email}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-3 rounded-xl bg-background px-3.5 py-2.5 text-sm">
                            <span className="truncate text-muted-foreground">{activeAccount.serverUrl}</span>
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-success">
                              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                              {t("onboarding.step2Connected")}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-4">
                          <div className="space-y-1">
                            <div className="text-base font-semibold tracking-tight text-foreground">
                              {signInController.title}
                            </div>
                            {signInController.description && (
                              <p className="text-sm text-muted-foreground">{signInController.description}</p>
                            )}
                          </div>
                          <SignInFlowBody controller={signInController} />
                        </div>
                      )}
                    </div>
                  }
                  actions={
                    <>
                      {signedIn ? (
                        <Button size="lg" onClick={() => void navigate(3)}>
                          {t("onboarding.next")}
                          <ArrowRightIcon className="size-4" />
                        </Button>
                      ) : (
                        <Button variant="outline" size="lg" onClick={() => void navigate(3)}>
                          {t("onboarding.continueOffline")}
                        </Button>
                      )}
                      <Button variant="ghost" size="lg" onClick={() => void navigate(1)}>
                        <ArrowLeftIcon className="size-4" />
                        {t("onboarding.back")}
                      </Button>
                    </>
                  }
                />
              )}

              {page === 3 && (
                <SlideFrame
                  id="complete"
                  title={"You are\nall set."}
                  englishTitle
                  titleSuffix={<CheckIcon className="completion-check" strokeWidth={2.1} />}
                  description={t("onboarding.completeDesc")}
                  actions={
                    <>
                      <Button size="lg" onClick={finish}>
                        {t("onboarding.experienceNow")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <Button variant="ghost" size="lg" onClick={() => void navigate(2)}>
                        <ArrowLeftIcon className="size-4" />
                        {t("onboarding.back")}
                      </Button>
                    </>
                  }
                />
              )}
            </div>
          </main>
        </div>
      </div>
    </div>
  )
}
