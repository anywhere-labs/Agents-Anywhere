"use client"

// Orches CLI Product Landing Page — crafted directly after AA-landingpage and Tokens Anywhere's
// public landing page (centered display hero with hanging CJK stops and metallic second-line sheen,
// interactive terminal showcase stage with hairline tabs, iconic horizontal coding-agent band,
// hairline 3-column value pillars, numbered 01/02/03 steps, native <details> FAQ, and quiet
// centered closing statement for the experimental built-in Orches Assistant).
//
// Zero dashboard KPI tiles or boxed console cards; inherits WorkbenchShell's native floating
// SidebarReopen + CollapsedNavBar + ProgressiveBlur. Enabling Orches Assistant in Settings
// directly replaces this entire page with <OrchesWorkspace />.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  LoaderCircleIcon,
  PlusIcon,
  TerminalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { isLocalMcpAvailable } from "@/lib/assistant/local-mcp"
import { formatCliLoginCommand } from "@/lib/cli-commands"
import { ORCHES_SKILL_MD } from "@/lib/orches/skill-bundle"
import { getDesktopBridge, type DesktopCliStatus } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

type StageTabId = "discover" | "sessions" | "files" | "terminal"

/** Strict 5-tier landing page type scale (48px -> 30px -> 16px -> 14px -> 12px). */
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
  { id: "cursor", label: "Cursor", defaultPath: "~/.cursor/skills/agents-anywhere" },
  { id: "opencode", label: "OpenCode", defaultPath: "~/.config/opencode/skills/agents-anywhere" },
] as const

function shortenHomeDir(dir: string): string {
  return dir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
}

/**
 * AA-landingpage / Tokens Anywhere display headline line: hangs trailing CJK punctuation
 * outside the visual center so centered two-line titles stay optically centered.
 */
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

interface TerminalLine {
  kind: "cmd" | "out" | "gap"
  text?: string
}

interface StageSpec {
  id: StageTabId
  tabLabel: string
  title: string
  caption: string
  copyText: string
  lines: TerminalLine[]
}

export function OrchesCliLanding({
  assistantDisabledNotice = false,
}: {
  /** Shown when navigating directly to a legacy `/orches/<conversationId>` URL while assistant is disabled. */
  assistantDisabledNotice?: boolean
}) {
  const { t } = useI18n()
  const { openSettings, openSignIn } = useWorkbenchUi()
  const { activeAccount, desktopState, devices, deviceTrusts } = useWorkbench()

  const desktopBridge = getDesktopBridge()
  const hasDesktopCli = Boolean(desktopBridge?.cli)
  const desktopStatus = desktopState?.status ?? null
  const isSignedIn = Boolean(activeAccount || desktopStatus?.logged_in)
  const localMcpReady = Boolean(
    !isSignedIn && desktopBridge && isLocalMcpAvailable(desktopStatus)
  )

  const onlineNormalDevices = useMemo(
    () =>
      devices.filter(
        (d) => d.presence === "online" && !isDeviceEncrypted(d, deviceTrusts[d.id])
      ),
    [devices, deviceTrusts]
  )
  const primaryDevice = onlineNormalDevices[0] ?? null
  const sampleDevice = primaryDevice?.name?.trim()
    ? primaryDevice.name.trim().split(/\s+/)[0]
    : "mac"

  const [cliStatus, setCliStatus] = useState<DesktopCliStatus | null>(null)
  const [cliLoading, setCliLoading] = useState(hasDesktopCli)
  const [cliError, setCliError] = useState<string | null>(null)
  const [installingCli, setInstallingCli] = useState(false)
  const [uninstallingCli, setUninstallingCli] = useState(false)
  const [confirmUninstallCli, setConfirmUninstallCli] = useState(false)
  const [installingSkills, setInstallingSkills] = useState(false)
  const [copiedSkillInline, setCopiedSkillInline] = useState(false)
  const [stageTab, setStageTab] = useState<StageTabId>("discover")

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

  const handleInstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setInstallingCli(true)
    setCliError(null)
    try {
      const res = await cliApi.install()
      setCliStatus(res.status)
      if (!res.ok) {
        const msg = res.error || t("orches.cliInstallFailed")
        setCliError(msg)
        toast.error(msg)
      } else {
        toast.success(t("orches.installPathSuccess", { dir: res.status.binDir }))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setCliError(msg)
      toast.error(msg)
    } finally {
      setInstallingCli(false)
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

  const handleCopySkillInline = async () => {
    try {
      await navigator.clipboard.writeText(ORCHES_SKILL_MD)
      setCopiedSkillInline(true)
    } catch {
      toast.error(t("orches.copyFailed"))
    }
  }

  const serverOrigin = activeAccount?.serverUrl
    ? activeAccount.serverUrl.replace(/\/api\/control\/?$/, "")
    : typeof window !== "undefined" && window.location.origin.startsWith("http")
      ? window.location.origin
      : "https://v3.agents-anywhere.com"

  const headlessLoginCommand = formatCliLoginCommand("orches", serverOrigin)

  const stages = useMemo<Record<StageTabId, StageSpec>>(
    () => ({
      discover: {
        id: "discover",
        tabLabel: t("orches.tabDiscover"),
        title: "orches devices",
        caption: t("orches.stageCaptionDiscover"),
        copyText: `orches devices\norches use ${sampleDevice}\norches agents ${sampleDevice}`,
        lines: [
          { kind: "cmd", text: "orches devices" },
          { kind: "out", text: "NAME          STATUS   AGENTS             PROJECTS" },
          {
            kind: "out",
            text: `${sampleDevice.padEnd(13)} online   codex, claude      /repo`,
          },
          { kind: "gap" },
          { kind: "cmd", text: `orches use ${sampleDevice}` },
          { kind: "out", text: `Default device saved: ${sampleDevice}` },
          { kind: "gap" },
          { kind: "cmd", text: `orches agents ${sampleDevice}` },
          { kind: "out", text: "codex · ready   claude · ready   opencode · ready" },
        ],
      },
      sessions: {
        id: "sessions",
        tabLabel: t("orches.tabSessions"),
        title: "orches sessions create --wait",
        caption: t("orches.stageCaptionSessions"),
        copyText: `orches sessions create ${sampleDevice} codex /repo -m "Run tests and summarize" --wait`,
        lines: [
          {
            kind: "cmd",
            text: `orches sessions create ${sampleDevice} codex /repo -m "Run tests and summarize" --wait`,
          },
          { kind: "out", text: "session ses_01j9k...  status=idle  turns=1  (18.4s)" },
          { kind: "out", text: "All 436 tests passed across 41 suites. Zero type errors." },
          { kind: "gap" },
          { kind: "cmd", text: "orches sessions read ses_01j9k --last 3" },
          { kind: "cmd", text: `orches sessions send ses_01j9k -m "Fix lint" --wait` },
        ],
      },
      files: {
        id: "files",
        tabLabel: t("orches.tabFiles"),
        title: "orches files / drive",
        caption: t("orches.stageCaptionFiles"),
        copyText: `orches files read ${sampleDevice} /repo/README.md --all -o README.md`,
        lines: [
          {
            kind: "cmd",
            text: `orches files read ${sampleDevice} /repo/README.md --all -o README.md`,
          },
          { kind: "out", text: "Saved 14.2 KB -> ./README.md (3 chunks)" },
          { kind: "gap" },
          {
            kind: "cmd",
            text: `orches files write ${sampleDevice} /repo/notes.md --from ./notes.md`,
          },
          {
            kind: "cmd",
            text: `orches drive save ${sampleDevice} /repo/dist.tar.gz --name dist.tar.gz`,
          },
          { kind: "out", text: "Uploaded -> drive:/Orches/dist.tar.gz" },
        ],
      },
      terminal: {
        id: "terminal",
        tabLabel: t("orches.tabTerminal"),
        title: "orches exec / call",
        caption: t("orches.stageCaptionTerminal"),
        copyText: `orches exec ${sampleDevice} "git status -sb" --cwd /repo`,
        lines: [
          {
            kind: "cmd",
            text: `orches exec ${sampleDevice} "git status -sb" --cwd /repo`,
          },
          { kind: "out", text: "## main...origin/main" },
          { kind: "out", text: "exit 0 (142ms)" },
          { kind: "gap" },
          { kind: "cmd", text: "orches tools" },
          { kind: "out", text: "22 MCP tools ready (devices, sessions, files, drive, terminals)" },
          {
            kind: "cmd",
            text: `orches call session_list device_id=${sampleDevice} limit:=10`,
          },
        ],
      },
    }),
    [sampleDevice, t]
  )

  const activeStage = stages[stageTab]
  const installedSkillsCount = cliStatus?.skillTargets.filter((s) => s.installed).length ?? 0
  const hasOutdatedSkills = Boolean(
    cliStatus?.skillTargets.some((s) => s.detected && (!s.installed || !s.up_to_date))
  )
  const cliInstalled = Boolean(cliStatus?.installed)
  const cliUpToDate = Boolean(cliStatus?.installed && cliStatus?.upToDate)

  const skillTargetById = useMemo(() => {
    const map = new Map<string, DesktopCliStatus["skillTargets"][number]>()
    for (const item of cliStatus?.skillTargets ?? []) {
      map.set(item.id, item)
    }
    return map
  }, [cliStatus?.skillTargets])

  const pillars = [
    { title: t("orches.pillar1Title"), body: t("orches.pillar1Body") },
    { title: t("orches.pillar2Title"), body: t("orches.pillar2Body") },
    { title: t("orches.pillar3Title"), body: t("orches.pillar3Body") },
  ]

  const steps = [
    { title: t("orches.step1Title"), body: t("orches.step1Body") },
    { title: t("orches.step2Title"), body: t("orches.step2Body") },
    { title: t("orches.step3Title"), body: t("orches.step3Body") },
  ]

  const faqs = [
    { q: t("orches.faqOfflineQ"), a: t("orches.faqOfflineA") },
    { q: t("orches.faqEncryptedQ"), a: t("orches.faqEncryptedA") },
  ]

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" className="z-10" />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18">
        <div className="mx-auto w-full max-w-4xl px-5 pt-[calc(5rem+env(safe-area-inset-top,0px))] pb-[max(4rem,env(safe-area-inset-bottom,0px))] sm:px-8 md:px-10 md:pt-24">
          {assistantDisabledNotice && (
            <div
              role="status"
              className="mb-10 flex flex-wrap items-center justify-between gap-3 rounded-card bg-card px-5 py-3.5 text-sm"
            >
              <p className="min-w-0 flex-1 text-muted-foreground">
                {t("orches.assistantDisabledBanner")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openSettings("orches")}
              >
                {t("orches.openAssistantSettings")}
              </Button>
            </div>
          )}

          {/* 1. Left-Aligned Editorial Hero */}
          <section
            aria-labelledby="orches-hero-title"
            className="pt-2 pb-4 text-left sm:pt-4"
          >
            <p className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <OrchesIcon className="size-4 text-foreground" />
              <span>{t("orches.cliTitle")}</span>
            </p>

            <h1 id="orches-hero-title" className={TYPE.heroTitle}>
              <DisplayLine text={t("orches.heroLine1")} />
              <DisplayLine text={t("orches.heroLine2")} sheen />
            </h1>

            <p className={`mt-5 max-w-2xl ${TYPE.subtitle}`}>
              {t("orches.cliHeroDesc")
                .split("\n")
                .map((sentence) => (
                  <span key={sentence} className="block text-pretty">
                    {sentence}
                  </span>
                ))}
            </p>

            {/* Hero Primary + Secondary Actions */}
            <div className="mt-8 flex flex-wrap items-center justify-start gap-4 sm:gap-6">
              {hasDesktopCli ? (
                !cliUpToDate ? (
                  <>
                    <Button
                      type="button"
                      size="lg"
                      className="h-11 px-6 text-sm"
                      disabled={installingCli || cliLoading}
                      onClick={() => void handleInstallCli()}
                    >
                      {installingCli ? (
                        <LoaderCircleIcon
                          data-icon="inline-start"
                          className="animate-spin"
                        />
                      ) : (
                        <TerminalIcon data-icon="inline-start" />
                      )}
                      {cliInstalled
                        ? t("orches.updatePathBtn")
                        : t("orches.installPathBtn")}
                    </Button>
                    <button
                      type="button"
                      disabled={installingSkills || cliLoading}
                      onClick={() => void handleInstallSkills()}
                      className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
                    >
                      {installingSkills && (
                        <LoaderCircleIcon className="size-4 animate-spin" />
                      )}
                      <span>
                        {installedSkillsCount === 0
                          ? t("orches.installSkillBtn")
                          : hasOutdatedSkills
                            ? t("orches.updateSkillBtn")
                            : t("orches.resyncSkillBtn")}
                      </span>
                      <ArrowRightIcon className="size-4" />
                    </button>
                  </>
                ) : installedSkillsCount === 0 || hasOutdatedSkills ? (
                  <>
                    <Button
                      type="button"
                      size="lg"
                      className="h-11 px-6 text-sm"
                      disabled={installingSkills || cliLoading}
                      onClick={() => void handleInstallSkills()}
                    >
                      {installingSkills ? (
                        <LoaderCircleIcon
                          data-icon="inline-start"
                          className="animate-spin"
                        />
                      ) : (
                        <BookOpenIcon data-icon="inline-start" />
                      )}
                      {installedSkillsCount === 0
                        ? t("orches.installSkillBtn")
                        : t("orches.updateSkillBtn")}
                    </Button>
                    <button
                      type="button"
                      onClick={() => void handleCopySkillInline()}
                      className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                    >
                      {copiedSkillInline ? (
                        <CheckIcon className="size-4 text-success" />
                      ) : (
                        <CopyIcon className="size-4" />
                      )}
                      <span>{t("orches.copySkillBtn")}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      size="lg"
                      className="h-11 px-6 text-sm"
                      onClick={() => void handleCopySkillInline()}
                    >
                      {copiedSkillInline ? (
                        <CheckIcon data-icon="inline-start" />
                      ) : (
                        <CopyIcon data-icon="inline-start" />
                      )}
                      {t("orches.copySkillBtn")}
                    </Button>
                    <button
                      type="button"
                      disabled={installingSkills || cliLoading}
                      onClick={() => void handleInstallSkills()}
                      className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
                    >
                      {installingSkills && (
                        <LoaderCircleIcon className="size-4 animate-spin" />
                      )}
                      <span>{t("orches.resyncSkillBtn")}</span>
                      <ArrowRightIcon className="size-4" />
                    </button>
                  </>
                )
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
                  <button
                    type="button"
                    onClick={() => void handleCopySkillInline()}
                    className="inline-flex items-center gap-1.5 rounded-md py-1 text-sm font-medium text-foreground underline-offset-4 transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                  >
                    {copiedSkillInline ? (
                      <CheckIcon className="size-4 text-success" />
                    ) : (
                      <CopyIcon className="size-4" />
                    )}
                    <span>{t("orches.copySkillBtn")}</span>
                  </button>
                </>
              )}
            </div>

            {/* Clean platform & install footnote */}
            <div className={`mt-5 flex flex-wrap items-center justify-start gap-x-3 gap-y-1.5 ${TYPE.meta}`}>
              {hasDesktopCli && cliLoading ? (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <LoaderCircleIcon className="size-3 animate-spin" />
                  <span>{t("common.loading")}</span>
                </span>
              ) : hasDesktopCli && cliInstalled && cliStatus ? (
                <>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-success"
                    />
                    <span className="font-mono">
                      {t("orches.installedAt", {
                        dir: shortenHomeDir(cliStatus.binDir),
                      })}
                    </span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    disabled={uninstallingCli}
                    onClick={() => setConfirmUninstallCli(true)}
                    className="rounded-sm text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:opacity-50"
                  >
                    {t("orches.uninstallPathBtn")}
                  </button>
                </>
              ) : !isSignedIn && !localMcpReady ? (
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

          {/* 2. Interactive Terminal Showcase Stage */}
          <figure className="mt-10 flex w-full flex-col items-start sm:mt-12">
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
              <div className="overflow-hidden rounded-2xl bg-background text-left">
                <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {activeStage.title}
                  </span>
                  <CopyButton
                    value={activeStage.copyText}
                    copyLabel={t("orches.copyCommandAria", {
                      cmd: activeStage.title,
                    })}
                    copyFailedLabel={t("orches.copyFailed")}
                  />
                </div>
                <pre tabIndex={0} className="overflow-x-auto px-4 pt-1 pb-5 font-mono text-sm leading-relaxed focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none sm:px-5">
                  <code>
                    {activeStage.lines.map((line, index) => {
                      if (line.kind === "gap") {
                        return (
                          <span key={index} className="block h-3" aria-hidden="true" />
                        )
                      }
                      if (line.kind === "cmd") {
                        return (
                          <span key={index} className="block text-foreground">
                            <span
                              aria-hidden="true"
                              className="mr-2 text-muted-foreground select-none"
                            >
                              $
                            </span>
                            {line.text}
                          </span>
                        )
                      }
                      return (
                        <span key={index} className="block text-muted-foreground">
                          {line.text}
                        </span>
                      )
                    })}
                  </code>
                </pre>
              </div>
            </div>

            <figcaption className={`mt-4 max-w-2xl text-left ${TYPE.body}`}>
              {activeStage.caption}
            </figcaption>

            {!hasDesktopCli && (
              <div className="mt-4 inline-flex max-w-full items-center gap-2 rounded-full bg-card py-1 pr-1.5 pl-4 text-xs">
                <span className="shrink-0 text-muted-foreground">
                  {t("orches.headlessLoginLabel")}
                </span>
                <code className="min-w-0 truncate font-mono text-foreground">
                  {headlessLoginCommand}
                </code>
                <CopyButton
                  value={headlessLoginCommand}
                  copyLabel={t("orches.copyCommandAria", {
                    cmd: headlessLoginCommand,
                  })}
                  copyFailedLabel={t("orches.copyFailed")}
                />
              </div>
            )}
          </figure>

          {/* 3. Compatible Coding Agents Band */}
          <section
            aria-labelledby="orches-compat-title"
            className="mt-16 border-t border-border pt-14 pb-4 text-left sm:mt-20 sm:pt-16"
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

            <div className="mt-6 flex flex-wrap items-center justify-start gap-3">
              {hasDesktopCli ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={installingSkills || cliLoading}
                  onClick={() => void handleInstallSkills()}
                >
                  {installingSkills && (
                    <LoaderCircleIcon
                      data-icon="inline-start"
                      className="animate-spin"
                    />
                  )}
                  {installedSkillsCount === 0
                    ? t("orches.installSkillBtn")
                    : `${t("orches.skillInstalledCount", { count: installedSkillsCount })} · ${t("orches.resyncSkillBtn")}`}
                </Button>
              ) : (
                <div className="inline-flex items-center gap-2 rounded-full bg-card py-1 pr-1.5 pl-4 text-xs">
                  <code className="font-mono text-foreground">
                    orches skill install
                  </code>
                  <CopyButton
                    value="orches skill install"
                    copyLabel={t("orches.copyCommandAria", {
                      cmd: "orches skill install",
                    })}
                    copyFailedLabel={t("orches.copyFailed")}
                  />
                </div>
              )}
            </div>
          </section>

          {/* 4. Editorial Value Statement + 3-Column Hairline Grid */}
          <section aria-labelledby="orches-why-title" className="py-14 text-left sm:py-16">
            <div className="max-w-2xl">
              <h2 id="orches-why-title" className={TYPE.sectionTitle}>
                <DisplayLine text={t("orches.whyLine1")} />
                <DisplayLine text={t("orches.whyLine2")} sheen />
              </h2>
              <p className={`mt-4 text-pretty ${TYPE.subtitle}`}>
                {t("orches.whyDesc")}
              </p>
            </div>

            <div className="mt-10 grid gap-8 border-t border-border pt-10 md:grid-cols-3 md:gap-10">
              {pillars.map((pillar) => (
                <div key={pillar.title}>
                  <h3 className={TYPE.itemTitle}>{pillar.title}</h3>
                  <p className={`mt-2.5 ${TYPE.body}`}>{pillar.body}</p>
                </div>
              ))}
            </div>
          </section>

          {/* 5. Three Numbered Steps (01 / 02 / 03) */}
          <section aria-labelledby="orches-steps-title" className="py-12 text-left sm:py-16">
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
                  <span className={`mb-3 block font-mono ${TYPE.meta}`}>
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <h3 className={TYPE.itemTitle}>{step.title}</h3>
                  <p className={`mt-2.5 ${TYPE.body}`}>{step.body}</p>
                </li>
              ))}
            </ol>
          </section>

          {/* 6. Honest Answers / FAQ */}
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
                  name="orches-faq"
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
            </div>
          </section>

          {/* 7. Quiet Closing Statement (Experimental built-in Orches Assistant opt-in) */}
          <section className="flex flex-wrap items-center justify-between gap-6 border-t border-border pt-12 pb-4 text-left">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <OrchesIcon className="size-4 shrink-0 text-muted-foreground" />
                <h2 className={TYPE.itemTitle}>
                  {t("orches.assistantFooterTitle")}
                </h2>
                <Badge variant="warning">
                  {t("settings.orchesAssistantExperimental")}
                </Badge>
              </div>
              <p className={`max-w-xl ${TYPE.body}`}>
                {t("orches.assistantFooterOffDesc")}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openSettings("orches")}
            >
              {t("orches.openAssistantSettings")}
            </Button>
          </section>
        </div>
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
