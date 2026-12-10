"use client"

// Full-viewport AA v2-style editorial onboarding adapted cleanly for AA v3:
//   Page 0 — Welcome ("欢迎来到 Agents Anywhere / 您的跨设备 Agent 工作台。")
//   Page 1 — Step 1: Name this computer & choose its signature color (persisted on device + cloud)
//   Page 2 — Step 2: Enable needed Agents on this computer (live v3 <DeviceAgents />)
//   Page 3 — Step 3: Sign in to your account (live v3 <SignInFlowBody /> or signed-in summary)
//   Page 4 — Complete ("You are all set.")
import "@/components/onboarding/onboarding.css"

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { BrandWordmark } from "@/components/brand-wordmark"
import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { SlideFrame } from "@/components/onboarding/slide-frame"
import { SignInFlowBody, useSignInController } from "@/components/sign-in/sign-in-flow"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceColorSwatchGroup, resolveDeviceColor } from "@/components/workbench/device-status"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import type { MessageKey } from "@/lib/i18n"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { isPlaceholderDeviceName, resolveSuggestedDeviceName } from "@/lib/workbench/device-name"
import { agentLabel } from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

export const ONBOARDING_STORAGE_KEY = "aa.onboarding.v3.seen"

export const ONBOARDING_AGENTS = ["Claude Code", "Codex", "Antigravity", "DSH", "Pi"] as const

export interface OnboardingStepMeta {
  id: "welcome" | "identity" | "device" | "account" | "complete"
  labelKey: MessageKey
}

export const ONBOARDING_STEPS: readonly OnboardingStepMeta[] = [
  { id: "welcome", labelKey: "onboarding.step.welcome" },
  { id: "identity", labelKey: "onboarding.step.identity" },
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
  const { activeAccount, devices, preferences, sessions, tunnelManager, updateDeviceAppearance } = useWorkbench()
  const identityNameId = useId()
  const identityHintId = useId()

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

  // Target device for Steps 1 & 2: prefer local Desktop device, then first online device, then first device.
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
    if ((page !== 1 && page !== 2) || !tunnelManager || !tunnelDevice || !deviceOnline) return
    void deviceInfoCache.load(tunnelManager, tunnelDevice)
  }, [deviceOnline, page, tunnelDevice, tunnelManager])

  // Step 1 (Device identity: name & indicator color) local draft state synchronized when target device changes.
  // Read the real OS device name once (ignoring generic placeholders like "This Computer") as the input default,
  // and explicitly persist it to the device when saving this step.
  const suggestedDeviceName = useMemo(
    () =>
      resolveSuggestedDeviceName({
        persistedName: deviceInfo.settings?.device_name,
        statusDeviceName: deviceInfo.status?.device_name,
        hostname: deviceInfo.status?.hostname,
        fallbackDeviceName: targetDevice?.name,
      }),
    [deviceInfo.settings?.device_name, deviceInfo.status?.device_name, deviceInfo.status?.hostname, targetDevice?.name]
  )
  const resolvedTargetColor = useMemo(
    () =>
      resolveDeviceColor(
        targetId || "local",
        targetDevice?.color ?? deviceInfo.settings?.device_color ?? (targetId ? preferences.deviceColors?.[targetId] : null)
      ),
    [deviceInfo.settings?.device_color, preferences.deviceColors, targetDevice?.color, targetId]
  )
  const [identityTrackedId, setIdentityTrackedId] = useState(targetId)
  const [draftName, setDraftName] = useState(suggestedDeviceName)
  const [draftColorId, setDraftColorId] = useState(resolvedTargetColor.id)
  const [nameDirty, setNameDirty] = useState(false)
  const [colorDirty, setColorDirty] = useState(false)
  const [savingIdentity, setSavingIdentity] = useState(false)
  if (targetId !== identityTrackedId) {
    setIdentityTrackedId(targetId)
    setDraftName(suggestedDeviceName)
    setDraftColorId(resolvedTargetColor.id)
    setNameDirty(false)
    setColorDirty(false)
  } else if (!nameDirty && suggestedDeviceName && draftName !== suggestedDeviceName) {
    setDraftName(suggestedDeviceName)
  } else if (!colorDirty && draftColorId !== resolvedTargetColor.id) {
    setDraftColorId(resolvedTargetColor.id)
  }
  const previewColor = resolveDeviceColor(targetId || "local", draftColorId)
  const previewName = draftName.trim() || suggestedDeviceName || t("desktop.thisComputer")

  const commitIdentity = useCallback(
    async (opts?: { forceName?: boolean; forceColor?: boolean }) => {
      if (!targetDevice) return
      const trimmedName = draftName.trim()
      const persistedName = deviceInfo.settings?.device_name ?? null
      const shouldSaveName = Boolean(
        trimmedName &&
          !isPlaceholderDeviceName(trimmedName) &&
          (opts?.forceName ||
            !persistedName ||
            isPlaceholderDeviceName(persistedName) ||
            trimmedName !== persistedName)
      )
      const persistedColor = targetDevice.color ?? deviceInfo.settings?.device_color ?? null
      const shouldSaveColor = Boolean(colorDirty || opts?.forceColor || !persistedColor || draftColorId !== persistedColor)
      if (!shouldSaveName && !shouldSaveColor) return
      setSavingIdentity(true)
      try {
        await updateDeviceAppearance(targetDevice.id, {
          ...(shouldSaveName ? { name: trimmedName } : {}),
          ...(shouldSaveColor ? { color: draftColorId } : {}),
        })
        setNameDirty(false)
        setColorDirty(false)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setSavingIdentity(false)
      }
    },
    [
      colorDirty,
      deviceInfo.settings?.device_color,
      deviceInfo.settings?.device_name,
      draftColorId,
      draftName,
      targetDevice,
      updateDeviceAppearance,
    ]
  )

  const handleIdentityNext = useCallback(
    async (e?: FormEvent<HTMLFormElement>) => {
      e?.preventDefault()
      if (savingIdentity) return
      await commitIdentity({ forceName: true, forceColor: true })
      void navigate(2)
    },
    [commitIdentity, navigate, savingIdentity]
  )

  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: tunnelDevice,
    deviceId: targetId,
    shown: page === 2 && Boolean(tunnelDevice),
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

  // Live v3 Sign-in controller for Step 3.
  const handleSignInSuccess = useCallback(() => {
    void navigate(4)
  }, [navigate])

  const signInController = useSignInController({
    isAddingAccount: false,
    returnTo: "/",
    active: page === 3 && !signedIn,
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
                  id="identity"
                  kicker={t("onboarding.identityKicker")}
                  title={t("onboarding.identityTitle")}
                  description={t("onboarding.identityDesc")}
                  sideContent={
                    <div className="onboarding-panel-card">
                      {targetDevice ? (
                        <form id="onboarding-identity-form" onSubmit={(e) => void handleIdentityNext(e)} className="flex flex-col gap-5">
                          {/* Live sidebar preview card */}
                          <div className="space-y-2 rounded-2xl bg-background/80 p-4 ring-1 ring-border/70">
                            <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
                              {t("onboarding.identityPreviewLabel")}
                            </div>
                            <div className="flex items-center gap-2.5 rounded-xl bg-sidebar px-3 py-2.5 ring-1 ring-border/60">
                              <span
                                className={cn("size-2.5 shrink-0 rounded-full transition-colors", previewColor.dotClass)}
                                aria-hidden="true"
                              />
                              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                                {previewName}
                              </span>
                              <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
                                {t(previewColor.labelKey)}
                              </span>
                            </div>
                          </div>

                          {/* Device name */}
                          <div className="space-y-2">
                            <label htmlFor={identityNameId} className="block text-sm font-medium text-foreground">
                              {t("onboarding.identityNameLabel")}
                            </label>
                            <Input
                              id={identityNameId}
                              name="device_name"
                              value={draftName}
                              maxLength={128}
                              placeholder={t("onboarding.identityNamePlaceholder")}
                              enterKeyHint="next"
                              autoComplete="off"
                              aria-describedby={identityHintId}
                              onChange={(e) => {
                                setDraftName(e.target.value)
                                setNameDirty(true)
                              }}
                              onKeyDown={(e) => {
                                if (isImeComposing(e)) return
                                if (e.key === "Enter") {
                                  e.preventDefault()
                                  void handleIdentityNext()
                                }
                              }}
                            />
                          </div>

                          {/* Device indicator color */}
                          <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                            <div className="flex items-center justify-between gap-2">
                              <legend className="text-sm font-medium text-foreground">
                                {t("onboarding.identityColorLabel")}
                              </legend>
                              <span className="text-xs text-muted-foreground">{t(previewColor.labelKey)}</span>
                            </div>
                            <DeviceColorSwatchGroup
                              value={previewColor.id}
                              size="lg"
                              ariaLabel={t("onboarding.identityColorLabel")}
                              className="py-1"
                              onChange={(colorId) => {
                                setDraftColorId(colorId)
                                setColorDirty(true)
                                if (targetDevice) {
                                  void updateDeviceAppearance(targetDevice.id, { color: colorId }).catch(() => undefined)
                                }
                              }}
                            />
                          </fieldset>

                          <p id={identityHintId} className="text-xs leading-relaxed text-muted-foreground">
                            {t("onboarding.identitySavedHint")}
                          </p>
                        </form>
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
                        </div>
                      )}
                    </div>
                  }
                  actions={
                    <>
                      <Button
                        size="lg"
                        disabled={savingIdentity}
                        onClick={() => void handleIdentityNext()}
                      >
                        {savingIdentity && <LoaderCircleIcon className="size-4 animate-spin" />}
                        {t("onboarding.next")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <Button variant="ghost" size="lg" disabled={savingIdentity} onClick={() => void navigate(0)}>
                        <ArrowLeftIcon className="size-4" />
                        {t("onboarding.back")}
                      </Button>
                    </>
                  }
                />
              )}

              {page === 2 && (
                <SlideFrame
                  id="device"
                  kicker={t("onboarding.step1Kicker")}
                  title={t("onboarding.step1Title")}
                  titleSuffix={deviceOnline ? <CheckIcon className="completion-check" strokeWidth={2.1} /> : undefined}
                  description={
                    targetDevice && deviceOnline
                      ? t("onboarding.step1DescConnected", { name: previewName })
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
                      <Button size="lg" onClick={() => void navigate(3)}>
                        {t("onboarding.next")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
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
                        <div className="flex items-center justify-between gap-4">
                          <div className="flex min-w-0 items-center gap-3">
                            <UserAvatar user={activeAccount.user} className="size-10 shrink-0 text-sm" />
                            <div className="min-w-0">
                              <div className="truncate text-base font-medium text-foreground">
                                {activeAccount.user.display_name || activeAccount.user.email}
                              </div>
                              {activeAccount.user.email && (
                                <div className="truncate text-sm text-muted-foreground">
                                  {activeAccount.user.email}
                                </div>
                              )}
                            </div>
                          </div>
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-success/10 px-2.5 py-1 text-xs font-medium text-success">
                            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                            {t("onboarding.step2Connected")}
                          </span>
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
                        <Button size="lg" onClick={() => void navigate(4)}>
                          {t("onboarding.next")}
                          <ArrowRightIcon className="size-4" />
                        </Button>
                      ) : (
                        <Button variant="outline" size="lg" onClick={() => void navigate(4)}>
                          {t("onboarding.continueOffline")}
                        </Button>
                      )}
                      <Button variant="ghost" size="lg" onClick={() => void navigate(2)}>
                        <ArrowLeftIcon className="size-4" />
                        {t("onboarding.back")}
                      </Button>
                    </>
                  }
                />
              )}

              {page === 4 && (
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
                      <Button variant="ghost" size="lg" onClick={() => void navigate(3)}>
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
