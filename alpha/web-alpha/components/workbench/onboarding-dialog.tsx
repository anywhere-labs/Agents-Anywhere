"use client"

// System Setup-style 5-step onboarding for AA v3:
//   Page 0 — Welcome ("欢迎来到 Agents Anywhere", Mac showcase visual, 0ms background pre-scan)
//   Page 1 — Prepare Local Agents (borderless curated rows, live install progress, in-page full <DeviceAgents /> modal)
//   Page 2 — Sign In to Your Account (single "Sign in" button launching global <SignInDialog />, or "Not now")
//   Page 3 — Set Up This Device (Device Name + 16-color indicator swatch)
//   Page 4 — Complete (bilingual i18n, symmetric back navigation)
import "@/components/onboarding/onboarding.css"

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  InfoIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { BrandWordmark } from "@/components/brand-wordmark"
import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { SlideFrame } from "@/components/onboarding/slide-frame"
import { TerminalsPanel } from "@/components/terminal/terminals-panel"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceColorSwatchGroup, resolveDeviceColor } from "@/components/workbench/device-status"
import {
  InstallProgressBar,
  formatInstallElapsed,
  installStageLabelKey,
} from "@/components/workbench/install-progress-bar"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { MessageKey } from "@/lib/i18n"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AgentInstallJob } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { isInstalled, isInstalling, type ListedAgent } from "@/lib/workbench/agents"
import {
  getTrackedAgentInstall,
  markAgentInstallFinished,
  markAgentInstallStarted,
  useAnyTrackedAgentInstall,
  useInstallElapsedSeconds,
  useTrackedAgentInstall,
} from "@/lib/workbench/agent-install-tracker"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { isPlaceholderDeviceName, resolveSuggestedDeviceName } from "@/lib/workbench/device-name"
import { openExternalUrl, resolveDshDownloadUrl } from "@/lib/workbench/dsh-download"
import { agentLabel } from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

export const ONBOARDING_STORAGE_KEY = "aa.onboarding.v3.seen"

export interface OnboardingStepMeta {
  id: "welcome" | "agents" | "account" | "identity" | "complete"
  labelKey: MessageKey
}

export const ONBOARDING_STEPS: readonly OnboardingStepMeta[] = [
  { id: "welcome", labelKey: "onboarding.step.welcome" },
  { id: "agents", labelKey: "onboarding.step.device" },
  { id: "account", labelKey: "onboarding.step.account" },
  { id: "identity", labelKey: "onboarding.step.identity" },
  { id: "complete", labelKey: "onboarding.step.complete" },
] as const

export const CURATED_ONBOARDING_AGENTS = ["claude", "codex", "dsh", "antigravity"] as const
type CuratedAgentId = (typeof CURATED_ONBOARDING_AGENTS)[number]

const CURATED_FALLBACK_NAMES: Record<CuratedAgentId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
}

const DSH_RECHECK_COOLDOWN_MS = 1_500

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

function isNetworkFailureText(text: string): boolean {
  return /(timed?\s*out|econnrefused|econnreset|enotfound|could not resolve|failed to connect|network|curl:\s*\((?:6|7|28|35|56)\)|fetch failed|proxy|unreachable|ssl)/iu.test(
    text
  )
}

export function OnboardingDialog({
  open,
  onOpenChange,
  onRequestSignIn,
  onIdentityConfigured,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  signedIn?: boolean
  onRequestSignIn?: () => void
  onIdentityConfigured?: () => void
}) {
  if (!open) return null
  return (
    <OnboardingFlow
      onClose={() => onOpenChange(false)}
      onRequestSignIn={onRequestSignIn}
      onIdentityConfigured={onIdentityConfigured}
    />
  )
}

function CuratedInstallProgress({
  deviceId,
  agentId,
  job,
}: {
  deviceId: string
  agentId: string
  job: AgentInstallJob | undefined
}) {
  const { t } = useI18n()
  const tracked = useTrackedAgentInstall(deviceId, agentId)
  const startedAtMs = job?.started_at ? Date.parse(job.started_at) : tracked?.startedAtMs ?? null
  const elapsedSeconds = useInstallElapsedSeconds(true, startedAtMs)
  const progress =
    typeof job?.progress === "number" && Number.isFinite(job.progress) ? job.progress : null
  const stageLabel = t(installStageLabelKey(job?.stage))

  return (
    <div data-slot="onboarding-install-progress" className="space-y-1.5 pt-0.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span role="status" aria-live="polite" className="truncate">
          {stageLabel}
        </span>
        <span className="shrink-0 tabular-nums">
          {progress !== null ? `${Math.round(progress)}%` : formatInstallElapsed(t, elapsedSeconds)}
        </span>
      </div>
      <InstallProgressBar value={progress} size="sm" ariaLabel={stageLabel} />
    </div>
  )
}

function OnboardingFlow({
  onClose,
  onRequestSignIn,
  onIdentityConfigured,
}: {
  onClose: () => void
  onRequestSignIn?: () => void
  onIdentityConfigured?: () => void
}) {
  const { t } = useI18n()
  const { openRegisterDevice } = useWorkbenchUi()
  const { activeAccount, devices, preferences, sessions, tunnelManager, updateDeviceAppearance } = useWorkbench()
  const identityNameId = useId()
  const identityHintId = useId()

  const signedIn = Boolean(activeAccount)
  const [page, setPage] = useState(0)
  const [direction, setDirection] = useState(1)
  const [transitioning, setTransitioning] = useState(false)
  const [enteredIdentityStep, setEnteredIdentityStep] = useState(false)
  const [moreAgentsOpen, setMoreAgentsOpen] = useState(false)
  const [installingIds, setInstallingIds] = useState<Record<string, boolean>>({})
  const [installErrorById, setInstallErrorById] = useState<Record<string, { message: string; isNetwork?: boolean }>>({})
  const [dshOpenedDownload, setDshOpenedDownload] = useState(false)
  const [terminalOpen, setTerminalOpen] = useState(false)

  const pageRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const navLockRef = useRef(false)
  const hasNavigatedRef = useRef(false)
  const prevSignedInRef = useRef(signedIn)
  const autoEnabledOnScanRef = useRef(false)
  const lastDshRecheckRef = useRef(0)

  // Target device: prefer local Desktop device, then first online device, then first device.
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

  // 0ms background pre-scan: load device info and local agents immediately on Page 0 mount.
  const { info: deviceInfo } = useDevice(targetId || undefined)
  useEffect(() => {
    if (!tunnelManager || !tunnelDevice || !deviceOnline) return
    void deviceInfoCache.load(tunnelManager, tunnelDevice)
  }, [deviceOnline, tunnelDevice, tunnelManager])

  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: tunnelDevice,
    deviceId: targetId,
    shown: Boolean(tunnelDevice),
    onNews: ({ kind, entry }) =>
      kind === "installed"
        ? toast.success(t("install.done", { agent: entry.name }))
        : toast.error(t("install.failedToast", { agent: entry.name })),
  })

  // Auto-enable installed curated agents if the device starts with 0 enabled agents (installed defaults ON).
  const autoEnableDefaultInstalled = useCallback(
    async (opts?: { notify?: boolean }) => {
      if (!tunnelManager || !tunnelDevice || !deviceOnline || !deviceAgents.managed || !deviceAgents.entries) return
      const entries = deviceAgents.entries
      if (entries.some((e) => e.enabled && isInstalled(e))) return
      const installedCurated = CURATED_ONBOARDING_AGENTS.map((id) =>
        entries.find((e) => e.id === id && isInstalled(e))
      ).filter((e): e is NonNullable<typeof e> => Boolean(e))
      const targets =
        installedCurated.length > 0
          ? installedCurated
          : entries.filter((e) => !e.custom && isInstalled(e)).slice(0, 1)
      if (targets.length === 0) return

      const enabledNames: string[] = []
      await Promise.all(
        targets.map(async (entry) => {
          try {
            const updated = await tunnelManager.updateAgent(tunnelDevice, { id: entry.id, enabled: true })
            deviceAgents.put(updated)
            enabledNames.push(entry.name)
          } catch {
            // Best-effort safeguard.
          }
        })
      )
      if (enabledNames.length > 0) {
        void deviceInfoCache.load(tunnelManager, tunnelDevice, true)
        if (opts?.notify) {
          toast.success(t("onboarding.autoEnabledToast", { agents: enabledNames.join(" / ") }))
        }
      }
    },
    [deviceAgents, deviceOnline, t, tunnelDevice, tunnelManager]
  )

  useEffect(() => {
    if (autoEnabledOnScanRef.current) return
    if (!deviceOnline || !deviceAgents.managed || !deviceAgents.entries?.length) return
    autoEnabledOnScanRef.current = true
    void autoEnableDefaultInstalled({ notify: false })
  }, [autoEnableDefaultInstalled, deviceAgents.entries, deviceAgents.managed, deviceOnline])

  const finish = useCallback(
    (opts?: { skipSafeguard?: boolean }) => {
      if (!opts?.skipSafeguard) {
        void autoEnableDefaultInstalled({ notify: true })
      }
      markOnboardingSeen()
      onClose()
    },
    [autoEnableDefaultInstalled, onClose]
  )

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

  // Auto-advance from Step 3 (Sign in) to Step 4 (Set up this device) as soon as <SignInDialog /> succeeds.
  useEffect(() => {
    const wasSignedIn = prevSignedInRef.current
    prevSignedInRef.current = signedIn
    if (!wasSignedIn && signedIn && page === 2) {
      queueMicrotask(() => {
        setEnteredIdentityStep(true)
        void navigate(3)
      })
    }
  }, [navigate, page, signedIn])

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
      // Do not intercept keys when a child dialog (e.g. More Agents / SignInDialog / SettingsDialog) is active.
      if (moreAgentsOpen || document.querySelector('[data-slot="dialog-content"]')) return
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
        const backPage = page === 4 ? (enteredIdentityStep ? 3 : 2) : page - 1
        void navigate(backPage)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enteredIdentityStep, finish, moreAgentsOpen, navigate, page, transitioning])

  // Auto-recheck DSH plugin installation when user returns to window after downloading DSH.
  const dshEntry = deviceAgents.entries?.find((e) => e.id === "dsh") ?? null
  const dshInstalled = dshEntry ? isInstalled(dshEntry) : false
  useEffect(() => {
    if (page !== 1 || !dshOpenedDownload || dshInstalled || !deviceOnline) return
    const triggerRecheck = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      const now = Date.now()
      if (now - lastDshRecheckRef.current < DSH_RECHECK_COOLDOWN_MS) return
      lastDshRecheckRef.current = now
      void deviceAgents.search()
    }
    window.addEventListener("focus", triggerRecheck)
    document.addEventListener("visibilitychange", triggerRecheck)
    return () => {
      window.removeEventListener("focus", triggerRecheck)
      document.removeEventListener("visibilitychange", triggerRecheck)
    }
  }, [deviceAgents, deviceOnline, dshInstalled, dshOpenedDownload, page])

  // Device identity state (Step 4 — shown whether signed in or continuing offline/LAN).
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

  const handleIdentitySaveAndContinue = useCallback(
    async (e?: FormEvent<HTMLFormElement>) => {
      e?.preventDefault()
      if (savingIdentity) return
      await commitIdentity({ forceName: true, forceColor: true })
      onIdentityConfigured?.()
      void navigate(4)
    },
    [commitIdentity, navigate, onIdentityConfigured, savingIdentity]
  )

  const sessionCountByAgent = useMemo(() => {
    const counts = new Map<string, number>()
    if (!targetId) return counts
    for (const s of sessions) {
      if (s.device_id === targetId) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
    }
    return counts
  }, [sessions, targetId])

  const allListedAgents = useMemo((): ListedAgent[] => {
    if (deviceAgents.entries && deviceAgents.managed) {
      return deviceAgents.entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        entry,
        installed: isInstalled(entry),
        enabled: entry.enabled,
        running: entry.running > 0,
        count: sessionCountByAgent.get(entry.id) ?? 0,
      }))
    }
    return (deviceInfo.status?.runtimes ?? []).map((r) => ({
      id: r.id,
      name: agentLabel(r.id, deviceInfo.status?.runtimes),
      entry: null,
      installed: true,
      enabled: true,
      running: false,
      count: sessionCountByAgent.get(r.id) ?? 0,
    }))
  }, [deviceAgents.entries, deviceAgents.managed, deviceInfo.status?.runtimes, sessionCountByAgent])

  const extraEnabledCount = useMemo(() => {
    const curatedSet = new Set<string>(CURATED_ONBOARDING_AGENTS)
    return allListedAgents.filter((a) => !curatedSet.has(a.id) && a.installed && a.enabled).length
  }, [allListedAgents])

  const curatedItems = useMemo<Array<{ id: CuratedAgentId; agent: ListedAgent }>>(() => {
    const entriesById = new Map((deviceAgents.entries ?? []).map((e) => [e.id, e]))
    const runtimeIds = new Set((deviceInfo.status?.runtimes ?? []).map((r) => r.id))
    return CURATED_ONBOARDING_AGENTS.map((id) => {
      const entry = entriesById.get(id) ?? null
      const installed = entry ? isInstalled(entry) : runtimeIds.has(id)
      const enabled = entry ? entry.enabled : runtimeIds.has(id)
      const name = entry?.name ?? (runtimeIds.has(id) ? agentLabel(id, deviceInfo.status?.runtimes) : CURATED_FALLBACK_NAMES[id])
      return {
        id,
        agent: {
          id,
          name,
          entry,
          installed,
          enabled,
          running: (entry?.running ?? 0) > 0,
          count: sessionCountByAgent.get(id) ?? 0,
        },
      }
    })
  }, [deviceAgents.entries, deviceInfo.status?.runtimes, sessionCountByAgent])

  const anyTrackedInstallOnDevice = useAnyTrackedAgentInstall(targetId)
  const anyAgentInstalling = useMemo(
    () =>
      anyTrackedInstallOnDevice ||
      Object.values(installingIds).some(Boolean) ||
      (deviceAgents.entries?.some((e) => isInstalling(e.install?.job)) ?? false),
    [anyTrackedInstallOnDevice, deviceAgents.entries, installingIds]
  )

  const refreshAgents = useCallback(() => {
    if (!tunnelManager || !tunnelDevice || !deviceOnline) return
    void deviceAgents.search()
    void deviceInfoCache.load(tunnelManager, tunnelDevice, true)
  }, [deviceAgents, deviceOnline, tunnelDevice, tunnelManager])

  const toggleCuratedAgent = useCallback(
    async (id: CuratedAgentId, enabled: boolean) => {
      if (!tunnelManager || !tunnelDevice) return
      const before = deviceAgents.entryOf(id)
      if (before) {
        deviceAgents.put({
          ...before,
          enabled,
          status: enabled ? "starting" : "disabled",
          sleeping: false,
          restart_required: false,
          last_error: null,
        })
      }
      try {
        deviceAgents.put(await tunnelManager.updateAgent(tunnelDevice, { id, enabled }))
        void deviceInfoCache.load(tunnelManager, tunnelDevice, true)
      } catch (err) {
        if (before) deviceAgents.put(before)
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [deviceAgents, tunnelDevice, tunnelManager]
  )

  const quickInstallCurated = useCallback(
    async (id: CuratedAgentId) => {
      if (id === "dsh") {
        setDshOpenedDownload(true)
        const url = resolveDshDownloadUrl(deviceInfo.status?.platform)
        await openExternalUrl(url).catch((err) => toast.error(inspectRpcError(err).message))
        return
      }
      if (!tunnelManager || !tunnelDevice || installingIds[id]) return
      const methodId = id === "claude" || id === "codex" ? "npm" : "script"
      setInstallingIds((prev) => ({ ...prev, [id]: true }))
      markAgentInstallStarted(tunnelDevice.id, id, methodId)
      setInstallErrorById((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      try {
        const { result, entry: updated } = await tunnelManager.installAgent(tunnelDevice, id, methodId)
        if (updated) deviceAgents.put(updated)
        if (result.state === "failed" || !result.installed) {
          const rawErr = result.error || result.output || t("install.failed", { code: result.exit_code ?? "?" })
          const isNet = id === "antigravity" && isNetworkFailureText(rawErr)
          setInstallErrorById((prev) => ({
            ...prev,
            [id]: {
              message: isNet ? t("onboarding.curatedAgyProxyHint") : rawErr.slice(0, 180),
              isNetwork: isNet,
            },
          }))
          toast.error(
            isNet
              ? t("onboarding.curatedAgyProxyHint")
              : result.error
                ? t("install.failedBecause", { error: result.error })
                : t("install.failed", { code: result.exit_code ?? "?" })
          )
          return
        }
        // Automatically enable freshly installed agent so the user can start using it immediately.
        try {
          const enabledEntry = await tunnelManager.updateAgent(tunnelDevice, { id, enabled: true })
          deviceAgents.put(enabledEntry)
        } catch {
          // Best-effort enable after install.
        }
        void deviceInfoCache.load(tunnelManager, tunnelDevice, true)
        toast.success(t("install.done", { agent: CURATED_FALLBACK_NAMES[id] }))
      } catch (err) {
        const info = inspectRpcError(err)
        const isNet = id === "antigravity" && isNetworkFailureText(info.message)
        setInstallErrorById((prev) => ({
          ...prev,
          [id]: { message: isNet ? t("onboarding.curatedAgyProxyHint") : info.message, isNetwork: isNet },
        }))
        toast.error(isNet ? t("onboarding.curatedAgyProxyHint") : info.message)
      } finally {
        markAgentInstallFinished(tunnelDevice.id, id)
        setInstallingIds((prev) => {
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    },
    [deviceAgents, deviceInfo.status?.platform, installingIds, t, tunnelDevice, tunnelManager]
  )

  const openMoreAgentsModal = useCallback(() => {
    if (!targetDevice) return
    setMoreAgentsOpen(true)
  }, [targetDevice])
  const renderBackButton = (targetPage: number, disabled = false) => (
    <button
      type="button"
      disabled={disabled || transitioning}
      onClick={() => void navigate(targetPage)}
      className="inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
    >
      <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
      <span>{t("onboarding.back")}</span>
    </button>
  )

  const completeBackTarget = enteredIdentityStep ? 3 : 2

  return (
    <div
      ref={viewportRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("onboarding.welcomeTitle")}
      className="onboarding-viewport"
    >
      <div className="onboarding-shell">
        <header className="desktop-drag desktop-mac-sidebar-header desktop-win-header-end flex h-14 shrink-0 flex-col justify-center px-2 py-0">
          <div className="flex h-9 items-center justify-between gap-2 pl-3 pr-1">
            {page > 0 ? <BrandWordmark size="sm" className="text-foreground" /> : <span aria-hidden="true" />}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.close")}
              onClick={() => finish()}
              className="desktop-no-drag text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-4" />
            </Button>
          </div>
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
              {/* Slide 0 — Welcome */}
              {page === 0 && (
                <SlideFrame
                  id="welcome"
                  title={t("onboarding.welcomeHeading")}
                  titleBrand={<BrandWordmark className="onboarding-welcome-wordmark text-foreground" />}
                  description={t("onboarding.welcomeDesc")}
                  sideContent={
                    <figure className="onboarding-welcome-media">
                      <div className="onboarding-welcome-stage">
                        <img
                          src="/onboarding/mac-preview.webp"
                          alt={t("onboarding.welcomePreviewAlt")}
                          width={1600}
                          height={966}
                          fetchPriority="high"
                          decoding="async"
                          draggable={false}
                          className="onboarding-welcome-mac"
                        />
                        <img
                          src="/onboarding/duo-preview.webp"
                          alt={t("onboarding.welcomeDuoPreviewAlt")}
                          width={1500}
                          height={1090}
                          decoding="async"
                          draggable={false}
                          className="onboarding-welcome-duo"
                        />
                      </div>
                    </figure>
                  }
                  actions={
                    <>
                      <Button size="lg" onClick={() => void navigate(1)}>
                        {t("onboarding.startSetup")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                      <Button variant="ghost" size="lg" onClick={() => finish()}>
                        {t("onboarding.skip")}
                      </Button>
                    </>
                  }
                />
              )}

              {/* Slide 1 — Prepare Local Agents (Borderless Curated Rows + In-Page Full Management Modal) */}
              {page === 1 && (
                <SlideFrame
                  id="agents"
                  backAction={renderBackButton(0)}
                  title={t("onboarding.step1Title")}
                  titleSuffix={deviceOnline ? <CheckIcon className="completion-check" strokeWidth={2.1} /> : undefined}
                  description={
                    targetDevice && deviceOnline
                      ? t("onboarding.step1DescConnected")
                      : t("onboarding.step1DescNoDevice")
                  }
                  sideContent={
                    <div className="onboarding-panel-plain flex flex-col">
                      {targetDevice ? (
                        <>
                          <ul className="divide-y divide-border/45">
                            {curatedItems.map(({ id, agent }) => {
                              const busy =
                                Boolean(installingIds[id]) ||
                                isInstalling(agent.entry?.install?.job) ||
                                (anyTrackedInstallOnDevice && getTrackedAgentInstall(targetId, id) !== null)
                              const err = installErrorById[id]
                              const subtitle = agent.installed
                                ? agent.count > 0
                                  ? t("onboarding.foundConversations", { count: agent.count })
                                  : t("onboarding.agentReady")
                                : id === "claude" || id === "codex"
                                  ? t("onboarding.curatedNpmDesc")
                                  : id === "dsh"
                                    ? t("onboarding.curatedDshDesc")
                                    : t("onboarding.curatedAgyDesc")

                              return (
                                <li key={id} className="flex flex-col gap-2 py-4 first:pt-1">
                                  <div className="flex items-center gap-3.5">
                                    <AgentIcon agent={id} name={agent.name} className="size-5.5 shrink-0 text-foreground" />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-2">
                                        <span className="truncate text-[15px] font-medium text-foreground">
                                          {agent.name}
                                        </span>
                                        {agent.installed && (
                                          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-success">
                                            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                                            {t("onboarding.installedBadge")}
                                          </span>
                                        )}
                                      </div>
                                      <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>
                                    </div>

                                    {agent.installed ? (
                                      <Switch
                                        checked={agent.enabled}
                                        disabled={!deviceOnline || !agent.entry}
                                        onCheckedChange={(v) => void toggleCuratedAgent(id, Boolean(v))}
                                        aria-label={`${t("agent.enabled")} · ${agent.name}`}
                                        className="shrink-0"
                                      />
                                    ) : (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="xs"
                                        disabled={busy || (id !== "dsh" && !deviceOnline)}
                                        onClick={() => void quickInstallCurated(id)}
                                        className="h-7.5 shrink-0 gap-1 rounded-full px-3 text-xs"
                                      >
                                        {busy && <LoaderCircleIcon className="size-3 animate-spin" />}
                                        <span>
                                          {busy
                                            ? t("install.inProgress")
                                            : id === "claude" || id === "codex"
                                              ? t("onboarding.curatedNpmAction")
                                              : id === "dsh"
                                                ? t("onboarding.curatedDshAction")
                                                : t("onboarding.curatedAgyAction")}
                                        </span>
                                        {!busy && id === "dsh" && (
                                          <ArrowUpRightIcon className="size-3 opacity-70" aria-hidden="true" />
                                        )}
                                      </Button>
                                    )}
                                  </div>

                                  {busy && !agent.installed && targetId && (
                                    <CuratedInstallProgress
                                      deviceId={targetId}
                                      agentId={id}
                                      job={agent.entry?.install?.job}
                                    />
                                  )}

                                  {id === "dsh" && dshOpenedDownload && !agent.installed && (
                                    <p className="pl-9 text-xs leading-relaxed text-muted-foreground">
                                      {t("onboarding.curatedDshOpenedHint")}
                                    </p>
                                  )}
                                  {err && !agent.installed && (
                                    <p
                                      role="status"
                                      className={cn(
                                        "pl-9 text-xs leading-relaxed",
                                        err.isNetwork ? "text-warning" : "text-destructive"
                                      )}
                                    >
                                      {err.message}
                                    </p>
                                  )}
                                </li>
                              )
                            })}
                          </ul>

                          {anyAgentInstalling && (
                            <p
                              data-slot="onboarding-install-background-hint"
                              className="mt-2 flex items-start gap-1.5 rounded-xl bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
                            >
                              <InfoIcon className="mt-0.5 size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                              <span>{t("install.onboardingBackgroundSafeHint")}</span>
                            </p>
                          )}

                          <div className="mt-1 flex items-center justify-between gap-3 border-t border-border/45 pt-4">
                            <button
                              type="button"
                              data-slot="onboarding-manage-all-agents"
                              disabled={!deviceOnline}
                              onClick={openMoreAgentsModal}
                              className="group inline-flex items-center gap-2 rounded-md py-1 text-sm font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-45"
                            >
                              <Settings2Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                              <span>{t("onboarding.manageAllAgents")}</span>
                              {extraEnabledCount > 0 && (
                                <span className="text-xs font-normal text-muted-foreground">
                                  {t("onboarding.extraEnabledCount", { count: extraEnabledCount })}
                                </span>
                              )}
                              <ArrowRightIcon
                                className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                                aria-hidden="true"
                              />
                            </button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={!deviceOnline || deviceInfo.loading}
                              onClick={refreshAgents}
                              className="h-7 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <RefreshCwIcon className={cn("size-3", deviceInfo.loading && "animate-spin")} />
                              {t("common.refresh")}
                            </Button>
                          </div>
                        </>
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
                                finish({ skipSafeguard: true })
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
                    <Button size="lg" onClick={() => void navigate(2)}>
                      {t("onboarding.next")}
                      <ArrowRightIcon className="size-4" />
                    </Button>
                  }
                />
              )}

              {/* Slide 2 — Sign In to Your Account (single button launching <SignInDialog />) */}
              {page === 2 && (
                <SlideFrame
                  id="account"
                  backAction={renderBackButton(1)}
                  title={signedIn ? t("onboarding.step2TitleSignedIn") : t("onboarding.step2Title")}
                  titleSuffix={signedIn ? <CheckIcon className="completion-check" strokeWidth={2.1} /> : undefined}
                  description={
                    signedIn && activeAccount
                      ? t("onboarding.step2DescSignedIn", {
                          email: activeAccount.user.email ?? activeAccount.user.display_name ?? activeAccount.user.id,
                        })
                      : t("onboarding.step2Desc")
                  }
                  details={
                    signedIn && activeAccount ? (
                      <div className="inline-flex max-w-md items-center gap-3 rounded-2xl bg-card px-4 py-3 ring-1 ring-border/60">
                        <UserAvatar user={activeAccount.user} className="size-9 shrink-0 text-sm" />
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-foreground">
                            {activeAccount.user.display_name || activeAccount.user.email}
                          </div>
                          {activeAccount.user.email && (
                            <div className="truncate text-xs text-muted-foreground">{activeAccount.user.email}</div>
                          )}
                        </div>
                        <CheckIcon
                          data-slot="onboarding-signed-in-check"
                          className="ml-2 size-4 shrink-0 text-success"
                          strokeWidth={2.25}
                          aria-hidden="true"
                        />
                      </div>
                    ) : (
                      <ul className="max-w-xl space-y-3 text-sm leading-relaxed">
                        {(
                          [
                            ["onboarding.step2Benefit1Title", "onboarding.step2Benefit1Desc"],
                            ["onboarding.step2Benefit2Title", "onboarding.step2Benefit2Desc"],
                            ["onboarding.step2Benefit3Title", "onboarding.step2Benefit3Desc"],
                          ] as const
                        ).map(([titleKey, descKey]) => (
                          <li key={titleKey} className="flex items-start gap-2.5">
                            <CheckIcon
                              className="mt-1 size-4 shrink-0 text-success"
                              strokeWidth={2.25}
                              aria-hidden="true"
                            />
                            <span className="text-muted-foreground">
                              <strong className="font-medium text-foreground">{t(titleKey)}</strong>
                              {" — "}
                              {t(descKey)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  }
                  actions={
                    signedIn ? (
                      <Button
                        size="lg"
                        onClick={() => {
                          setEnteredIdentityStep(true)
                          void navigate(3)
                        }}
                      >
                        {t("onboarding.next")}
                        <ArrowRightIcon className="size-4" />
                      </Button>
                    ) : (
                      <>
                        <Button size="lg" onClick={() => onRequestSignIn?.()}>
                          {t("onboarding.signInAction")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="lg"
                          onClick={() => {
                            setEnteredIdentityStep(true)
                            void navigate(3)
                          }}
                        >
                          {t("onboarding.continueOffline")}
                        </Button>
                      </>
                    )
                  }
                />
              )}

              {/* Slide 3 — Set Up This Device (shown both after sign-in and when continuing offline/LAN) */}
              {page === 3 && (
                <SlideFrame
                  id="identity"
                  backAction={renderBackButton(2, savingIdentity)}
                  title={t("onboarding.identityTitle")}
                  description={t("onboarding.identityDesc")}
                  sideContent={
                    <div className="onboarding-panel-plain">
                      {targetDevice ? (
                        <form
                          id="onboarding-identity-form"
                          onSubmit={(e) => void handleIdentitySaveAndContinue(e)}
                          className="flex flex-col gap-5"
                        >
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
                                  void handleIdentitySaveAndContinue()
                                }
                              }}
                            />
                          </div>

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
                    <Button
                      size="lg"
                      disabled={savingIdentity}
                      onClick={() => void handleIdentitySaveAndContinue()}
                    >
                      {savingIdentity && <LoaderCircleIcon className="size-4 animate-spin" />}
                      {t("onboarding.saveAndContinue")}
                      <ArrowRightIcon className="size-4" />
                    </Button>
                  }
                />
              )}

              {/* Slide 4 — Complete (bilingual i18n, symmetric back) */}
              {page === 4 && (
                <SlideFrame
                  id="complete"
                  backAction={renderBackButton(completeBackTarget)}
                  title={t("onboarding.completeTitle")}
                  titleSuffix={<CheckIcon className="completion-check" strokeWidth={2.1} />}
                  description={t("onboarding.completeDesc")}
                  actions={
                    <Button size="lg" onClick={() => finish()}>
                      {t("onboarding.experienceNow")}
                      <ArrowRightIcon className="size-4" />
                    </Button>
                  }
                />
              )}
            </div>
          </main>
        </div>
      </div>

      {/* Secondary in-page modal for browsing/enabling/installing/configuring all device agents without leaving Onboarding */}
      <Dialog open={moreAgentsOpen} onOpenChange={setMoreAgentsOpen}>
        <DialogContent
          data-onboarding-more-agents=""
          className="flex max-h-[min(82dvh,760px)] flex-col gap-0 p-0 sm:max-w-2xl"
        >
          <DialogHeader className="flex-row items-start justify-between gap-3 border-b border-border px-6 py-4 pr-12 text-left">
            <div className="min-w-0 space-y-1">
              <DialogTitle>{t("onboarding.allAgentsDialogTitle")}</DialogTitle>
              <DialogDescription>{t("onboarding.allAgentsDialogDesc")}</DialogDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!deviceOnline || deviceInfo.loading}
              onClick={refreshAgents}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <RefreshCwIcon className={cn("size-3.5", deviceInfo.loading && "animate-spin")} />
              {t("common.refresh")}
            </Button>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
            {moreAgentsOpen && targetDevice && (
              <DeviceAgents
                tunnelManager={tunnelManager}
                device={tunnelDevice}
                online={deviceOnline}
                state={deviceAgents}
                agents={allListedAgents}
                loading={!deviceInfo.status && !deviceAgents.entries && !deviceAgents.error}
                error={deviceAgents.error ?? deviceInfo.error?.message ?? null}
                refreshing={deviceInfo.loading}
                defaultUnfolded
                hideSectionHeader
                onRefresh={refreshAgents}
                onOpenTerminal={() => setTerminalOpen(true)}
              />
            )}
          </div>
          <DialogFooter className="border-t border-border px-6 py-3.5">
            <Button type="button" onClick={() => setMoreAgentsOpen(false)}>
              {t("onboarding.moreAgentsDone")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* In-page terminal modal for manual Agent installation commands triggered from AgentInstallDialog */}
      <Dialog open={terminalOpen} onOpenChange={setTerminalOpen}>
        <DialogContent className="flex h-[min(76dvh,640px)] flex-col gap-4 sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t("onboarding.terminalDialogTitle")}</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden">
            {terminalOpen && (
              <TerminalsPanel
                tunnelManager={tunnelManager}
                device={tunnelDevice}
                openNew={terminalOpen}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
