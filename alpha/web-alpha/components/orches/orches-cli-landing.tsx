"use client"

// Orches Guided Setup & Interactive Tutorial Page — plain-language introduction for everyday users:
// understand what Orches enables at a glance, finish installation in one click, and see realistic
// @ mention conversation examples (chat handoff, cross-device dispatch, multi-agent review, files).
//
// Headless / manual CLI commands stay tucked inside a collapsed FAQ item so regular users never
// have to stare at a terminal wall.

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import {
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  LoaderCircleIcon,
  MessageSquarePlusIcon,
  PlusIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted, resolveDeviceColor } from "@/components/workbench/device-status"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import {
  RemoteOrchesDevicesSection,
  useRemoteOrchesDevices,
} from "@/components/orches/remote-orches-devices"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { isLocalMcpAvailable } from "@/lib/mcp/local-mcp"
import { formatCliLoginCommand } from "@/lib/cli-commands"
import { APP_CONFIG } from "@/lib/config"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { ORCHES_SKILL_MD } from "@/lib/orches/skill-bundle"
import { getDesktopBridge, type DesktopCliStatus } from "@/lib/platform/desktop"
import { DESKTOP_DOWNLOAD_URL } from "@/lib/platform/download-url"
import { shallowEqual, useHostMirror } from "@/lib/kernel"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

type StageTabId = "handoff" | "dispatch" | "review" | "files"

/** Strict 5-tier editorial type scale (48px -> 30px -> 16px -> 14px -> 12px). */
const TYPE = {
  heroTitle:
    "font-heading text-4xl leading-[1.15] font-semibold tracking-tight text-foreground sm:text-5xl",
  sectionTitle:
    "font-heading text-2xl leading-[1.2] font-semibold tracking-tight text-foreground sm:text-3xl",
  subtitle: "text-base leading-relaxed text-muted-foreground",
  itemTitle: "text-base font-semibold tracking-tight text-foreground",
  body: "text-sm leading-relaxed text-muted-foreground",
  meta: "text-xs text-muted-foreground",
} as const

const FEATURED_AGENTS = [
  { id: "claude", label: "Claude Code", defaultPath: "~/.claude/skills/agents-anywhere" },
  { id: "codex", label: "Codex CLI", defaultPath: "~/.codex/skills/agents-anywhere" },
  { id: "workbuddy", label: "WorkBuddy", defaultPath: "~/.workbuddy/skills/agents-anywhere" },
  { id: "cursor", label: "Cursor", defaultPath: "~/.cursor/skills/agents-anywhere" },
  { id: "opencode", label: "OpenCode", defaultPath: "~/.config/opencode/skills/agents-anywhere" },
] as const

function shortenHomeDir(dir: string): string {
  return dir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
}

function DisplayLine({
  text,
  sheen = false,
}: {
  text: string
  sheen?: boolean
}) {
  return (
    <span className="block">
      <span className={sheen ? "orches-hero-sheen" : undefined}>{text}</span>
    </span>
  )
}

type DemoMentionKind = "session" | "device" | "project" | "file"

interface DemoMentionPillProps {
  kind: DemoMentionKind
  label: string
  agentId?: string
  deviceDotClass: string
}

/** Visual mirror of MentionEditor's inline @ mention pill using pure Anywhere UI semantic tokens. */
function DemoMentionPill({
  kind,
  label,
  agentId = "claude",
  deviceDotClass,
}: DemoMentionPillProps) {
  return (
    <span className="mx-1 inline-flex max-w-full items-center gap-1 rounded-md border border-border/75 bg-secondary/75 px-1.5 py-px align-[-0.125em] text-[0.92em] leading-[1.35] font-medium text-foreground select-none dark:border-border/60 dark:bg-secondary/65">
      <span
        aria-hidden="true"
        className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
      >
        {kind === "session" ? (
          <>
            <AgentIcon agent={agentId} className="size-3.5 shrink-0 text-foreground/85" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-secondary",
                deviceDotClass
              )}
            />
          </>
        ) : kind === "project" ? (
          <>
            <FolderIcon className="size-3.5 shrink-0 text-foreground/80" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-secondary",
                deviceDotClass
              )}
            />
          </>
        ) : kind === "device" ? (
          <span className={cn("size-2 rounded-full", deviceDotClass)} />
        ) : (
          <FileTextIcon className="size-3.5 shrink-0 text-foreground/80" />
        )}
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </span>
  )
}

interface TutorialStageSpec {
  id: StageTabId
  tabLabel: string
  caption: string
  copyPrompt: string
  promptParts: Array<
    | { kind: "text"; text: string }
    | { kind: "pill"; pillKind: DemoMentionKind; label: string; agentId?: string; dotClass: string }
  >
  autoSteps: [string, string]
  replyAgentId: string
  replyAgentName: string
  replyText: string
}

export function OrchesCliLanding({
  assistantDisabledNotice = false,
  embedMode = false,
  onTryNewSession,
  onOpenExternalUrl,
  onPairDevice,
}: {
  /** Shown when navigating directly to a legacy `/orches/<conversationId>` URL while assistant is disabled. */
  assistantDisabledNotice?: boolean
  /** True inside `aa.native/3` iOS/Android embedded WebViews. */
  embedMode?: boolean
  /** Mobile embed callback to jump straight to native New Session sheet/screen. */
  onTryNewSession?: () => void
  /** Mobile embed callback to open external links in SFSafariViewController / Custom Tabs. */
  onOpenExternalUrl?: (url: string) => void
  /** Mobile embed callback to trigger native SAS pairing flow for an unpaired encrypted device. */
  onPairDevice?: (deviceId: string) => void
}) {
  const { t } = useI18n()
  const { openSettings, openSignIn } = useWorkbenchUi()
  const { hasAccount, devices, pairedDeviceIds } = useHostMirror(
    (s) => ({
      hasAccount: s.accountId !== null,
      devices: s.devices,
      pairedDeviceIds: s.pairedDeviceIds,
    }),
    shallowEqual
  )
  const optionalWorkbench = useOptionalWorkbench()
  const desktopState = optionalWorkbench?.desktopState ?? null
  const deviceTrusts = optionalWorkbench?.deviceTrusts

  const desktopBridge = getDesktopBridge()
  const hasDesktopCli = Boolean(!embedMode && desktopBridge?.cli)
  const desktopStatus = desktopState?.status ?? null
  const isSignedIn = Boolean(hasAccount || desktopStatus?.logged_in)
  const localMcpReady = Boolean(
    !isSignedIn && desktopBridge && isLocalMcpAvailable(desktopStatus)
  )

  const remote = useRemoteOrchesDevices({
    excludeLocalDevice: hasDesktopCli,
    enabled: embedMode || isSignedIn || devices.length > 0,
  })

  const onlineNormalDevices = useMemo(
    () =>
      devices.filter(
        (d) =>
          d.presence === "online" &&
          !isDeviceEncrypted(d, deviceTrusts?.[d.id]) &&
          !pairedDeviceIds.has(d.id)
      ),
    [deviceTrusts, devices, pairedDeviceIds]
  )
  const primaryDevice = onlineNormalDevices[0] ?? null
  const sampleDevice = primaryDevice?.name?.trim()
    ? primaryDevice.name.trim().split(/\s+/)[0]
    : "MacBook"
  const primarySwatch = resolveDeviceColor(
    primaryDevice?.id ?? "sample-device",
    primaryDevice?.color
  )
  const secondarySwatch = resolveDeviceColor("sample-secondary-device")

  const [cliStatus, setCliStatus] = useState<DesktopCliStatus | null>(null)
  const [cliLoading, setCliLoading] = useState(hasDesktopCli)
  const [cliError, setCliError] = useState<string | null>(null)
  const [settingUp, setSettingUp] = useState(false)
  const [uninstallingCli, setUninstallingCli] = useState(false)
  const [confirmUninstallCli, setConfirmUninstallCli] = useState(false)
  const [installingSkills, setInstallingSkills] = useState(false)
  const [copiedSkillInline, setCopiedSkillInline] = useState(false)
  const [stageTab, setStageTab] = useState<StageTabId>("handoff")

  const refreshCliStatus = useCallback(async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) {
      setCliLoading(false)
      return
    }
    setCliLoading(true)
    setCliError(null)
    try {
      setCliStatus(await cliApi.getStatus())
    } catch (err) {
      setCliError(err instanceof Error ? err.message : String(err))
    } finally {
      setCliLoading(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void refreshCliStatus()
    })
    return () => {
      alive = false
    }
  }, [refreshCliStatus])

  useEffect(() => {
    if (!copiedSkillInline) return
    const timer = window.setTimeout(() => setCopiedSkillInline(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copiedSkillInline])

  const cliInstalled = Boolean(cliStatus?.installed)
  const cliAnyManaged = Boolean(
    cliStatus?.commands?.orches?.managed || cliStatus?.commands?.anywhereCli?.managed
  )
  const cliUpToDate = Boolean(cliStatus?.installed && cliStatus?.upToDate)
  const cliSkillTargets = Array.isArray(cliStatus?.skillTargets) ? cliStatus.skillTargets : []
  const installedSkillsCount = cliSkillTargets.filter((s) => s.installed).length
  const hasOutdatedSkills = cliSkillTargets.some((s) => s.detected && (!s.installed || !s.up_to_date))
  const fullyReady = cliUpToDate && installedSkillsCount > 0 && !hasOutdatedSkills

  /** Single-click setup: install/update CLI binary if needed, then immediately sync all Agent Skills. */
  const handleOneClickSetup = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setSettingUp(true)
    setCliError(null)
    try {
      let latestStatus = cliStatus
      if (!cliUpToDate) {
        const installRes = await cliApi.install()
        latestStatus = installRes.status
        setCliStatus(installRes.status)
        if (!installRes.ok) {
          const msg = installRes.error || t("orches.cliInstallFailed")
          setCliError(msg)
          toast.error(msg)
          return
        }
      }

      const skillRes = await cliApi.installSkill()
      setCliStatus(skillRes.status)
      if (!skillRes.ok) {
        const msg = skillRes.error || t("orches.skillInstallFailed")
        setCliError(msg)
        toast.error(msg)
        return
      }

      if (skillRes.entries.length > 0) {
        toast.success(t("orches.oneClickSuccess", { count: skillRes.entries.length }))
      } else {
        toast.success(
          t("orches.oneClickCliOnlySuccess", {
            dir: shortenHomeDir(skillRes.status.binDir || latestStatus?.binDir || ""),
          })
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setCliError(msg)
      toast.error(msg)
    } finally {
      setSettingUp(false)
    }
  }

  const handleInstallSkills = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setInstallingSkills(true)
    setCliError(null)
    try {
      const res = await cliApi.installSkill()
      setCliStatus(res.status)
      if (!res.ok) {
        const msg = res.error || t("orches.skillInstallFailed")
        setCliError(msg)
        toast.error(msg)
      } else {
        toast.success(t("orches.skillInstallSuccess", { count: res.entries.length }))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setCliError(msg)
      toast.error(msg)
    } finally {
      setInstallingSkills(false)
    }
  }

  const handleUninstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setUninstallingCli(true)
    setCliError(null)
    try {
      const res = await cliApi.uninstall()
      setCliStatus(res.status)
      if (!res.ok) {
        const msg = res.error || t("orches.cliUninstallFailed")
        setCliError(msg)
        toast.error(msg)
      } else {
        setConfirmUninstallCli(false)
        toast.success(t("orches.uninstallPathSuccess"))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setCliError(msg)
      toast.error(msg)
    } finally {
      setUninstallingCli(false)
    }
  }

  const handleCopySkillInline = async () => {
    try {
      if (isNativeMobileBridgeActive()) {
        getMobileBridge().copy(ORCHES_SKILL_MD)
      } else {
        await navigator.clipboard.writeText(ORCHES_SKILL_MD)
      }
      setCopiedSkillInline(true)
    } catch {
      toast.error(t("orches.copyFailed"))
    }
  }

  const activeServerUrl = optionalWorkbench?.activeAccount?.serverUrl ?? null
  const serverOrigin = activeServerUrl
    ? activeServerUrl.replace(/\/api\/control\/?$/, "")
    : typeof window !== "undefined" && window.location.origin.startsWith("http")
      ? window.location.origin
      : APP_CONFIG.cloudServerUrl.replace(/\/api\/control\/?$/, "")

  const headlessLoginCommand = formatCliLoginCommand("orches", serverOrigin)
  const manualCliCommands = `${headlessLoginCommand}\norches skill install`

  const stages = useMemo<Record<StageTabId, TutorialStageSpec>>(
    () => ({
      handoff: {
        id: "handoff",
        tabLabel: t("orches.tabHandoff"),
        caption: t("orches.sceneHandoffCaption"),
        copyPrompt: `${t("orches.sceneHandoffPromptBefore")} @${t("orches.sceneHandoffMention")} ${t("orches.sceneHandoffPromptAfter")}`,
        promptParts: [
          { kind: "text", text: t("orches.sceneHandoffPromptBefore") },
          {
            kind: "pill",
            pillKind: "session",
            label: t("orches.sceneHandoffMention"),
            agentId: "claude",
            dotClass: primarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneHandoffPromptAfter") },
        ],
        autoSteps: [t("orches.sceneHandoffStep1"), t("orches.sceneHandoffStep2")],
        replyAgentId: "codex",
        replyAgentName: "Codex",
        replyText: t("orches.sceneHandoffReply"),
      },
      dispatch: {
        id: "dispatch",
        tabLabel: t("orches.tabDispatch"),
        caption: t("orches.sceneDispatchCaption"),
        copyPrompt: `${t("orches.sceneDispatchPromptBefore")} @${sampleDevice} ${t("orches.sceneDispatchPromptMid")} @${t("orches.sceneDispatchProject")} ${t("orches.sceneDispatchPromptAfter")}`,
        promptParts: [
          { kind: "text", text: t("orches.sceneDispatchPromptBefore") },
          {
            kind: "pill",
            pillKind: "device",
            label: sampleDevice,
            dotClass: secondarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneDispatchPromptMid") },
          {
            kind: "pill",
            pillKind: "project",
            label: t("orches.sceneDispatchProject"),
            dotClass: secondarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneDispatchPromptAfter") },
        ],
        autoSteps: [
          t("orches.sceneDispatchStep1", { device: sampleDevice }),
          t("orches.sceneDispatchStep2"),
        ],
        replyAgentId: "claude",
        replyAgentName: "Claude",
        replyText: t("orches.sceneDispatchReply", { device: sampleDevice }),
      },
      review: {
        id: "review",
        tabLabel: t("orches.tabReview"),
        caption: t("orches.sceneReviewCaption"),
        copyPrompt: `${t("orches.sceneReviewPromptBefore")} @${t("orches.sceneReviewMention")} ${t("orches.sceneReviewPromptAfter")}`,
        promptParts: [
          { kind: "text", text: t("orches.sceneReviewPromptBefore") },
          {
            kind: "pill",
            pillKind: "session",
            label: t("orches.sceneReviewMention"),
            agentId: "claude",
            dotClass: primarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneReviewPromptAfter") },
        ],
        autoSteps: [t("orches.sceneReviewStep1"), t("orches.sceneReviewStep2")],
        replyAgentId: "codex",
        replyAgentName: "Codex",
        replyText: t("orches.sceneReviewReply"),
      },
      files: {
        id: "files",
        tabLabel: t("orches.tabFiles"),
        caption: t("orches.sceneFilesCaption"),
        copyPrompt: `${t("orches.sceneFilesPromptBefore")} @${sampleDevice} ${t("orches.sceneFilesPromptMid")} @${t("orches.sceneFilesFile")} ${t("orches.sceneFilesPromptAfter")}`,
        promptParts: [
          { kind: "text", text: t("orches.sceneFilesPromptBefore") },
          {
            kind: "pill",
            pillKind: "device",
            label: sampleDevice,
            dotClass: secondarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneFilesPromptMid") },
          {
            kind: "pill",
            pillKind: "file",
            label: t("orches.sceneFilesFile"),
            dotClass: secondarySwatch.dotClass,
          },
          { kind: "text", text: t("orches.sceneFilesPromptAfter") },
        ],
        autoSteps: [
          t("orches.sceneFilesStep1", { device: sampleDevice }),
          t("orches.sceneFilesStep2"),
        ],
        replyAgentId: "claude",
        replyAgentName: "Claude",
        replyText: t("orches.sceneFilesReply"),
      },
    }),
    [primarySwatch.dotClass, sampleDevice, secondarySwatch.dotClass, t]
  )

  const activeStage = stages[stageTab]

  const skillTargetById = useMemo(() => {
    const map = new Map<string, DesktopCliStatus["skillTargets"][number]>()
    for (const item of cliStatus?.skillTargets ?? []) {
      map.set(item.id, item)
    }
    if (!hasDesktopCli) {
      for (const st of Object.values(remote.states)) {
        for (const item of st.status?.skill_targets ?? []) {
          const prev = map.get(item.id)
          const prevSynced = Boolean(prev?.installed && prev?.up_to_date)
          const curSynced = Boolean(item.installed && item.up_to_date)
          if (!prev || (!prevSynced && curSynced)) {
            map.set(item.id, item)
          }
        }
      }
    }
    return map
  }, [cliStatus?.skillTargets, hasDesktopCli, remote.states])

  const capabilities = [
    { title: t("orches.cap1Title"), body: t("orches.cap1Body") },
    { title: t("orches.cap2Title"), body: t("orches.cap2Body") },
    { title: t("orches.cap3Title"), body: t("orches.cap3Body") },
  ]

  const steps = [
    { title: t("orches.step1Title"), body: t("orches.step1Body") },
    { title: t("orches.step2Title"), body: t("orches.step2Body") },
    { title: t("orches.step3Title"), body: t("orches.step3Body") },
  ]

  const faqs = [
    { q: t("orches.faqHumanQ"), a: t("orches.faqHumanA") },
    { q: t("orches.faqOfflineQ"), a: t("orches.faqOfflineA") },
    { q: t("orches.faqEncryptedQ"), a: t("orches.faqEncryptedA") },
  ]

  const showRemoteDevicesSection = !hasDesktopCli || remote.remoteDevices.length > 0

  const renderTryMentionPrimary = () =>
    embedMode ? (
      <Button
        type="button"
        size="lg"
        className="h-11 px-6 text-sm"
        onClick={() => onTryNewSession?.()}
      >
        <MessageSquarePlusIcon data-icon="inline-start" />
        {t("orches.tryMentionBtn")}
      </Button>
    ) : (
      <Button
        size="lg"
        className="h-11 px-6 text-sm"
        render={<Link href="/" />}
        nativeButton={false}
      >
        <MessageSquarePlusIcon data-icon="inline-start" />
        {t("orches.tryMentionBtn")}
      </Button>
    )

  const renderTryMentionLink = (emphasized = false) => {
    const className = cn(
      "inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
      emphasized ? "text-foreground" : "text-muted-foreground hover:text-foreground"
    )
    if (embedMode) {
      return (
        <button
          type="button"
          onClick={() => onTryNewSession?.()}
          className={className}
        >
          <span>{t("orches.tryMentionBtn")}</span>
          <ArrowRightIcon className="size-4" />
        </button>
      )
    }
    return (
      <Link href="/" className={className}>
        <span>{t("orches.tryMentionBtn")}</span>
        <ArrowRightIcon className="size-4" />
      </Link>
    )
  }

  const pageBody = (
    <div
      className={
        embedMode
          ? "mx-auto w-full max-w-4xl px-0 pt-0 pb-6"
          : "mx-auto w-full max-w-4xl px-5 pt-[calc(5rem+env(safe-area-inset-top,0px))] pb-[max(4rem,env(safe-area-inset-bottom,0px))] sm:px-8 md:px-10 md:pt-24"
      }
    >
      {assistantDisabledNotice && !embedMode && (
        <div
          role="status"
          className="mb-10 flex flex-col gap-3 rounded-card bg-card px-5 py-3.5 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="min-w-0 flex-1 leading-relaxed text-muted-foreground">
            {t("orches.assistantDisabledBanner")}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit shrink-0"
            onClick={() => openSettings("developer")}
          >
            {t("orches.openAssistantSettings")}
          </Button>
        </div>
      )}

      {/* 1. Plain-Language Hero + True Single-Click Install */}
      <section
        aria-labelledby="orches-hero-title"
        className={embedMode ? "pt-1 pb-2 text-left" : "pt-2 pb-4 text-left sm:pt-4"}
      >
        {!embedMode && (
          <p className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <OrchesIcon className="size-4 text-foreground" />
            <span>{t("orches.cliTitle")}</span>
          </p>
        )}

        <h1
          id="orches-hero-title"
          className={
            embedMode
              ? "font-heading text-3xl leading-[1.15] font-semibold tracking-tight text-foreground sm:text-4xl"
              : TYPE.heroTitle
          }
        >
          <DisplayLine text={t("orches.heroLine1")} />
          <DisplayLine text={t("orches.heroLine2")} sheen />
        </h1>

        <p className={cn(embedMode ? "mt-3.5" : "mt-5", "max-w-2xl", TYPE.subtitle)}>
          {t("orches.cliHeroDesc")
            .split("\n")
            .map((sentence) => (
              <span key={sentence} className="block text-pretty">
                {sentence}
              </span>
            ))}
        </p>

        {/* Primary single-click CTA */}
        <div className={cn(embedMode ? "mt-6" : "mt-8", "flex flex-wrap items-center justify-start gap-4 sm:gap-5")}>
          {hasDesktopCli ? (
            !fullyReady ? (
              <>
                <Button
                  type="button"
                  size="lg"
                  className="h-11 px-6 text-sm"
                  disabled={settingUp || cliLoading}
                  onClick={() => void handleOneClickSetup()}
                >
                  {settingUp ? (
                    <LoaderCircleIcon
                      data-icon="inline-start"
                      className="animate-spin"
                    />
                  ) : (
                    <DownloadIcon data-icon="inline-start" />
                  )}
                  {settingUp
                    ? t("orches.oneClickSettingUp")
                    : cliInstalled
                      ? t("orches.oneClickUpdateBtn")
                      : t("orches.oneClickSetupBtn")}
                </Button>
                {renderTryMentionLink(false)}
              </>
            ) : (
              <>
                {renderTryMentionPrimary()}
                <button
                  type="button"
                  disabled={installingSkills || cliLoading}
                  onClick={() => void handleInstallSkills()}
                  className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
                >
                  {installingSkills && (
                    <LoaderCircleIcon className="size-4 animate-spin" />
                  )}
                  <span>{t("orches.resyncSkillBtn")}</span>
                </button>
              </>
            )
          ) : remote.installableDevices.length > 0 ? (
            <>
              <Button
                type="button"
                size="lg"
                className="h-11 px-6 text-sm"
                disabled={remote.busyAny}
                onClick={() => void remote.installAll()}
              >
                {remote.installingAll ? (
                  <LoaderCircleIcon
                    data-icon="inline-start"
                    className="animate-spin"
                  />
                ) : (
                  <DownloadIcon data-icon="inline-start" />
                )}
                {remote.installingAll
                  ? t("orches.oneClickSettingUp")
                  : remote.installableDevices.length === 1
                    ? t("orches.remoteInstallOneHero", {
                        device:
                          remote.installableDevices[0].name ||
                          remote.installableDevices[0].id,
                      })
                    : t("orches.remoteInstallManyHero", {
                        count: remote.installableDevices.length,
                      })}
              </Button>
              {renderTryMentionLink(false)}
            </>
          ) : remote.readyCount > 0 || embedMode ? (
            <>
              {renderTryMentionPrimary()}
              {embedMode && remote.remoteDevices.length === 0 && onOpenExternalUrl && (
                <button
                  type="button"
                  onClick={() => onOpenExternalUrl(DESKTOP_DOWNLOAD_URL)}
                  className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                >
                  <span>{t("orches.downloadDesktop")}</span>
                  <ArrowRightIcon className="size-4" />
                </button>
              )}
            </>
          ) : (
            <>
              <Button
                size="lg"
                className="h-11 px-6 text-sm"
                render={
                  <a
                    href={DESKTOP_DOWNLOAD_URL}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
                nativeButton={false}
              >
                <DownloadIcon data-icon="inline-start" />
                {t("orches.downloadDesktop")}
              </Button>
              {renderTryMentionLink(true)}
            </>
          )}
        </div>

        {/* Quiet status footnote */}
        <div className={`mt-5 flex flex-wrap items-center justify-start gap-x-3 gap-y-1.5 ${TYPE.meta}`}>
          {hasDesktopCli && cliLoading ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <LoaderCircleIcon className="size-3 animate-spin" />
              <span>{t("common.loading")}</span>
            </span>
          ) : hasDesktopCli && (cliInstalled || cliAnyManaged) && cliStatus ? (
            <>
              {cliInstalled && (
                <>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-success"
                    />
                    <span className="tabular-nums">
                      {installedSkillsCount > 0
                        ? t("orches.readySummary", { count: installedSkillsCount })
                        : t("orches.readyCliOnlySummary")}
                    </span>
                  </span>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <button
                type="button"
                disabled={uninstallingCli}
                onClick={() => setConfirmUninstallCli(true)}
                className="rounded-sm text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
              >
                {t("orches.uninstallPathBtn")}
              </button>
            </>
          ) : !embedMode && !isSignedIn && !localMcpReady ? (
            <>
              <span>{t("orches.signInToOrchestrate")}</span>
              <button
                type="button"
                onClick={() => openSignIn()}
                className="rounded-sm font-medium text-foreground underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              >
                {t("orches.statusSignIn")}
              </button>
            </>
          ) : (
            <span>macOS · Linux · Windows</span>
          )}
        </div>

        {/* Conditional PATH export pill when Desktop installed to a dir needing shell restart */}
        {hasDesktopCli &&
          cliStatus?.installed &&
          (cliStatus.needsShellRestart || !cliStatus.inPath) &&
          cliStatus.pathExportLine && (
            <div className="mt-4 inline-flex max-w-full flex-wrap items-center gap-2 rounded-2xl bg-card py-1.5 pr-2 pl-4 text-xs">
              <span className="text-warning">{t("orches.pathConfigLabel")}</span>
              <code className="max-w-full truncate font-mono text-foreground">
                {cliStatus.pathExportLine}
              </code>
              <CopyButton
                value={cliStatus.pathExportLine}
                copyLabel={t("orches.copyCommandAria", {
                  cmd: cliStatus.pathExportLine,
                })}
                copyFailedLabel={t("orches.copyFailed")}
              />
            </div>
          )}

        {cliError && (
          <p role="alert" className="mt-3 max-w-lg text-xs text-destructive">
            {cliError}
          </p>
        )}
      </section>

      {/* 1.5 Remote Devices One-Click Install */}
      {showRemoteDevicesSection && (
        <RemoteOrchesDevicesSection
          title={
            hasDesktopCli
              ? t("orches.remoteSectionTitleOther")
              : t("orches.remoteSectionTitle")
          }
          description={t("orches.remoteSectionDesc")}
          remote={remote}
          embedMode={embedMode}
          onPairDevice={onPairDevice}
        />
      )}

          {/* 2. Plain-Language Capabilities & Usage Strip */}
          <section
            aria-label={t("orches.cliTitle")}
            className="mt-10 grid gap-6 border-t border-border pt-8 text-left md:grid-cols-3 md:gap-8"
          >
            {capabilities.map((cap) => (
              <div key={cap.title}>
                <h2 className={TYPE.itemTitle}>{cap.title}</h2>
                <p className={`mt-2 ${TYPE.body}`}>{cap.body}</p>
              </div>
            ))}
          </section>

          {/* 3. Interactive Conversation Tutorial Stage */}
          <figure className="mt-12 flex w-full flex-col items-start sm:mt-14">
            <Tabs
              value={stageTab}
              onValueChange={(value) => setStageTab(value as StageTabId)}
              className="mb-4 w-full"
            >
              <TabsList
                variant="line"
                className="no-scrollbar h-auto max-w-full flex-nowrap justify-start gap-4 overflow-x-auto overscroll-x-contain p-0"
              >
                {(Object.keys(stages) as StageTabId[]).map((id) => (
                  <TabsTrigger
                    key={id}
                    value={id}
                    className="h-auto flex-none rounded-none px-1.5 py-2 text-sm font-normal"
                  >
                    {stages[id].tabLabel}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>

            <div className="w-full rounded-card bg-card p-2 sm:p-3">
              <div className="overflow-hidden rounded-2xl bg-background p-5 text-left sm:p-6">
                {/* User prompt row */}
                <div className="flex items-center justify-between gap-2 pb-3">
                  <span className={TYPE.meta}>{t("orches.exampleUserLabel")}</span>
                  <CopyButton
                    value={activeStage.copyPrompt}
                    copyLabel={t("orches.copyExamplePrompt")}
                    copyFailedLabel={t("orches.copyFailed")}
                  />
                </div>

                <div className="rounded-2xl bg-card px-4 py-3.5 text-sm leading-relaxed text-foreground">
                  {activeStage.promptParts.map((part, idx) =>
                    part.kind === "text" ? (
                      <span key={idx}>{part.text}</span>
                    ) : (
                      <DemoMentionPill
                        key={idx}
                        kind={part.pillKind}
                        label={part.label}
                        agentId={part.agentId}
                        deviceDotClass={part.dotClass}
                      />
                    )
                  )}
                </div>

                {/* Quiet automatic background actions */}
                <div className="mt-5 border-t border-border/70 pt-4">
                  <p className={`mb-2.5 ${TYPE.meta}`}>
                    {t("orches.exampleAgentAutoLabel")}
                  </p>
                  <ul className="space-y-2">
                    {activeStage.autoSteps.map((stepText) => (
                      <li
                        key={stepText}
                        className="flex items-start gap-2.5 text-sm leading-relaxed text-muted-foreground"
                      >
                        <CheckIcon
                          aria-hidden="true"
                          className="mt-1 size-3.5 shrink-0 text-success"
                        />
                        <span>{stepText}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                {/* Concrete agent reply */}
                <div className="mt-5 flex items-start gap-3 border-t border-border/70 pt-4">
                  <AgentIcon
                    agent={activeStage.replyAgentId}
                    name={activeStage.replyAgentName}
                    className="mt-0.5 size-4 shrink-0 text-foreground"
                  />
                  <p className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
                    {activeStage.replyText}
                  </p>
                </div>
              </div>
            </div>

            <figcaption className={`mt-4 max-w-2xl text-left ${TYPE.body}`}>
              {activeStage.caption}
            </figcaption>

            <p className={`mt-2.5 max-w-2xl text-left ${TYPE.meta}`}>
              {t("orches.exampleTip")}
            </p>
          </figure>

          {/* 3. Three Simple Steps (01 / 02 / 03) */}
          <section
            aria-labelledby="orches-steps-title"
            className="mt-16 border-t border-border pt-14 pb-4 text-left sm:mt-20 sm:pt-16"
          >
            <h2 id="orches-steps-title" className={TYPE.sectionTitle}>
              <DisplayLine text={t("orches.stepsLine1")} />
              <DisplayLine text={t("orches.stepsLine2")} />
            </h2>
            <p className={`mt-4 max-w-xl ${TYPE.subtitle}`}>
              {t("orches.stepsDesc")}
            </p>

            <ol className="mt-10 grid gap-8 md:grid-cols-3 md:gap-10">
              {steps.map((step, index) => (
                <li key={step.title} className="border-t border-border pt-5">
                  <span className={`mb-3 block font-mono tabular-nums ${TYPE.meta}`}>
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <h3 className={TYPE.itemTitle}>{step.title}</h3>
                  <p className={`mt-2.5 ${TYPE.body}`}>{step.body}</p>
                </li>
              ))}
            </ol>
          </section>

          {/* 4. Compatible Agents Band */}
          <section
            aria-labelledby="orches-compat-title"
            className="mt-14 border-t border-border py-14 text-left sm:py-16"
          >
            <h2 id="orches-compat-title" className={TYPE.sectionTitle}>
              {t("orches.compatLead")}
            </h2>

            <ul className="mt-7 flex flex-wrap items-center justify-start gap-x-9 gap-y-4 sm:gap-x-11">
              {FEATURED_AGENTS.map((agent) => {
                const liveTarget = skillTargetById.get(agent.id)
                const synced = Boolean(liveTarget?.installed && liveTarget?.up_to_date)
                const targetPath = liveTarget
                  ? shortenHomeDir(liveTarget.dir)
                  : agent.defaultPath
                return (
                  <li
                    key={agent.id}
                    title={targetPath}
                    className={`inline-flex items-center gap-2.5 ${TYPE.itemTitle}`}
                  >
                    <AgentIcon
                      agent={agent.id}
                      name={agent.label}
                      className="size-5 text-foreground"
                    />
                    <span>{agent.label}</span>
                    {synced && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-success"
                      />
                    )}
                  </li>
                )
              })}
            </ul>

            <p className={`mt-5 max-w-2xl ${TYPE.body}`}>
              <PlusIcon
                aria-hidden="true"
                className="mr-1.5 inline size-3.5 align-[-2px]"
              />
              {t("orches.compatMore")}
            </p>
          </section>

          {/* 5. Honest Answers / FAQ (Non-exclusive <details> so users can compare answers freely) */}
          <section
            aria-labelledby="orches-faq-title"
            className="grid gap-10 border-t border-border py-14 text-left md:grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] md:gap-14 sm:py-16"
          >
            <h2 id="orches-faq-title" className={TYPE.sectionTitle}>
              {t("orches.faqTitle")}
            </h2>
            <div className="md:-mt-4">
              {faqs.map((item, index) => (
                <details
                  key={item.q}
                  open={index === 0}
                  className="aa-changelog-details group border-b border-border"
                >
                  <summary
                    className={`flex cursor-pointer list-none items-center justify-between gap-6 rounded-md py-5 ${TYPE.itemTitle} focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none [&::-webkit-details-marker]:hidden`}
                  >
                    <span>{item.q}</span>
                    <span className="grid size-6 shrink-0 place-items-center rounded-full bg-card">
                      <PlusIcon
                        aria-hidden="true"
                        className="size-3.5 text-foreground transition-transform duration-200 group-open:rotate-45 motion-reduce:transition-none"
                      />
                    </span>
                  </summary>
                  <p className={`pr-10 pb-5 ${TYPE.body}`}>{item.a}</p>
                </details>
              ))}

              {/* Collapsed advanced / headless CLI commands for power users only */}
              <details className="aa-changelog-details group border-b border-border">
                <summary
                  className={`flex cursor-pointer list-none items-center justify-between gap-6 rounded-md py-5 ${TYPE.itemTitle} focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none [&::-webkit-details-marker]:hidden`}
                >
                  <span>{t("orches.faqAdvancedQ")}</span>
                  <span className="grid size-6 shrink-0 place-items-center rounded-full bg-card">
                    <PlusIcon
                      aria-hidden="true"
                      className="size-3.5 text-foreground transition-transform duration-200 group-open:rotate-45 motion-reduce:transition-none"
                    />
                  </span>
                </summary>
                <div className="space-y-3 pb-5">
                  <p className={TYPE.body}>{t("orches.faqAdvancedA")}</p>
                  <div className="rounded-2xl bg-card p-3">
                    <div className="flex items-center justify-between gap-2 pb-1.5">
                      <span className={TYPE.meta}>
                        {t("orches.headlessLoginLabel")}
                      </span>
                      <CopyButton
                        value={manualCliCommands}
                        copyLabel={t("orches.copyCommandAria", {
                          cmd: headlessLoginCommand,
                        })}
                        copyFailedLabel={t("orches.copyFailed")}
                      />
                    </div>
                    <pre tabIndex={0} className="overflow-x-auto rounded-xl bg-background px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none">
                      <code>{manualCliCommands}</code>
                    </pre>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleCopySkillInline()}
                    >
                      {copiedSkillInline ? (
                        <CheckIcon data-icon="inline-start" className="text-success" />
                      ) : (
                        <CopyIcon data-icon="inline-start" />
                      )}
                      {t("orches.copySkillBtn")}
                    </Button>
                  </div>
                </div>
              </details>
            </div>
      </section>
    </div>
  )

  if (embedMode) {
    return pageBody
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" variant="regular" className="z-10 hidden md:block" />
      <div
        data-soft-edge-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18"
      >
        {pageBody}
      </div>
      <ConfirmDialog
        open={confirmUninstallCli}
        onOpenChange={(next) => {
          if (!uninstallingCli) setConfirmUninstallCli(next)
        }}
        title={t("orches.uninstallConfirmTitle")}
        description={t("orches.uninstallConfirmDesc")}
        confirmLabel={t("orches.uninstallPathBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={uninstallingCli}
        onConfirm={() => void handleUninstallCli()}
      />
    </div>
  )
}
