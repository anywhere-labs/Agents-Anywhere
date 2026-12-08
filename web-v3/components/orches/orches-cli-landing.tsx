"use client"

// Orches CLI Console — laid out in the Anywhere UI / Tokens Anywhere Console grammar:
//   - Inherits WorkbenchShell's standard floating SidebarReopen + CollapsedNavBar + ProgressiveBlur
//   - PageHeader (title + 1-line subtitle + right primary CTA & Settings button)
//   - Titled borderless sections separated by `gap-10` with nested `rounded-xl bg-background` tiles
//     inside `rounded-card bg-card` containers (zero boxed borders or heavy shadows)
//   - Direct replacement model: enabling Orches Assistant in Settings replaces this entire page

import { useCallback, useEffect, useId, useMemo, useState } from "react"
import {
  BookOpenIcon,
  ChevronDownIcon,
  DownloadIcon,
  FolderCodeIcon,
  LoaderCircleIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PageContainer, PageHeader } from "@/components/console/page-header"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { isLocalMcpAvailable } from "@/lib/assistant/local-mcp"
import { ORCHES_SKILL_MD } from "@/lib/orches/skill-bundle"
import { getDesktopBridge, type DesktopCliStatus } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

type CommandCategoryId = "discover" | "sessions" | "files" | "terminal"
type ExampleKind = "workflow" | "completion"

const WEB_AGENT_TARGETS = [
  { id: "claude", label: "Claude Code", path: "~/.claude/skills/agents-anywhere" },
  { id: "codex", label: "Codex CLI", path: "~/.codex/skills/agents-anywhere" },
  { id: "cursor", label: "Cursor", path: "~/.cursor/skills/agents-anywhere" },
  { id: "opencode", label: "OpenCode", path: "~/.config/opencode/skills/agents-anywhere" },
] as const

const KNOWN_AGENT_ICONS = new Set(["claude", "codex", "cursor", "opencode"])

/** Shorten `/Users/<name>/...` or `/home/<name>/...` paths to `~/...` for calm scanning. */
function shortenHomeDir(dir: string): string {
  return dir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
}

/** Titled section matching Tokens Anywhere Console: open header above borderless surfaces. */
function Section({
  title,
  description,
  actions,
  children,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-[min(100%,14rem)] flex-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {description && (
            <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  )
}

/** Single Tokens-style copyable command row inside a borderless `rounded-card bg-card p-2`. */
function CommandRow({
  label,
  command,
  copyLabel,
  copyFailedLabel,
  labelClassName,
}: {
  label: string
  command: string
  copyLabel: string
  copyFailedLabel: string
  labelClassName?: string
}) {
  return (
    <li className="flex min-w-0 flex-col gap-x-4 rounded-xl bg-background py-1.5 pr-1.5 pl-4 sm:flex-row sm:items-center">
      <span
        className={cn(
          "shrink-0 pt-1 text-xs text-muted-foreground sm:w-32 sm:pt-0 sm:text-sm",
          labelClassName
        )}
      >
        {label}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <code
          title={command}
          className="min-w-0 flex-1 truncate font-mono text-sm text-foreground"
        >
          {command}
        </code>
        <CopyButton
          value={command}
          copyLabel={copyLabel}
          copyFailedLabel={copyFailedLabel}
        />
      </div>
    </li>
  )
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
  const localMcpReady = Boolean(!isSignedIn && desktopBridge && isLocalMcpAvailable(desktopStatus))

  const onlineNormalDevices = useMemo(
    () =>
      devices.filter(
        (d) => d.presence === "online" && !isDeviceEncrypted(d, deviceTrusts[d.id])
      ),
    [devices, deviceTrusts]
  )
  const primaryDevice = onlineNormalDevices[0] ?? null

  const [cliStatus, setCliStatus] = useState<DesktopCliStatus | null>(null)
  const [cliLoading, setCliLoading] = useState(hasDesktopCli)
  const [cliError, setCliError] = useState<string | null>(null)
  const [installingCli, setInstallingCli] = useState(false)
  const [uninstallingCli, setUninstallingCli] = useState(false)
  const [installingSkills, setInstallingSkills] = useState(false)
  const [activeTab, setActiveTab] = useState<CommandCategoryId>("discover")
  const [showExamples, setShowExamples] = useState(true)
  const [exampleKind, setExampleKind] = useState<ExampleKind>("workflow")
  const examplesId = useId()

  const refreshCliStatus = useCallback(async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) {
      setCliLoading(false)
      return
    }
    setCliLoading(true)
    setCliError(null)
    try {
      const next = await cliApi.getStatus()
      setCliStatus(next)
    } catch (err) {
      setCliError(err instanceof Error ? err.message : String(err))
    } finally {
      setCliLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshCliStatus()
  }, [refreshCliStatus])

  const handleInstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setInstallingCli(true)
    setCliError(null)
    try {
      const res = await cliApi.install()
      setCliStatus(res.status)
      if (!res.ok) {
        const msg = res.error || "Install failed"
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
        const msg = res.error || "Uninstall failed"
        setCliError(msg)
        toast.error(msg)
      } else {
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
        const msg = res.error || "Skill install failed"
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

  const serverOrigin = useMemo(() => {
    if (activeAccount?.serverUrl) {
      return activeAccount.serverUrl.replace(/\/api\/control\/?$/, "")
    }
    if (typeof window !== "undefined" && window.location.origin.startsWith("http")) {
      return window.location.origin
    }
    return "https://v3.agents-anywhere.com"
  }, [activeAccount?.serverUrl])

  const headlessLoginCommand = `orches login --server ${serverOrigin}`
  const sampleDevice = primaryDevice?.name?.trim() ? primaryDevice.name.trim().split(/\s+/)[0] : "mac"

  const commandGroups = useMemo<
    Record<CommandCategoryId, { label: string; commands: { label: string; command: string }[] }>
  >(
    () => ({
      discover: {
        label: t("orches.tabDiscover"),
        commands: [
          { label: t("orches.cmdLabelStatus"), command: "orches status" },
          { label: t("orches.cmdLabelDevices"), command: "orches devices" },
          { label: t("orches.cmdLabelUse"), command: `orches use ${sampleDevice}` },
          { label: t("orches.cmdLabelAgents"), command: `orches agents ${sampleDevice}` },
        ],
      },
      sessions: {
        label: t("orches.tabSessions"),
        commands: [
          {
            label: t("orches.cmdLabelCreateWait"),
            command: `orches sessions create ${sampleDevice} codex /repo -m "Run tests" --wait`,
          },
          {
            label: t("orches.cmdLabelSessionRead"),
            command: "orches sessions read <session_id> --last 3",
          },
          {
            label: t("orches.cmdLabelSessionSend"),
            command: `orches sessions send <session_id> -m "Fix lint" --wait`,
          },
          {
            label: t("orches.cmdLabelSessionApprove"),
            command: "orches sessions approve <session_id> <interaction_id> allow",
          },
        ],
      },
      files: {
        label: t("orches.tabFiles"),
        commands: [
          {
            label: t("orches.cmdLabelFilesRead"),
            command: `orches files read ${sampleDevice} /repo/README.md --all -o README.md`,
          },
          {
            label: t("orches.cmdLabelFilesWrite"),
            command: `orches files write ${sampleDevice} /repo/notes.md --from ./notes.md`,
          },
          {
            label: t("orches.cmdLabelDriveSave"),
            command: `orches drive save ${sampleDevice} /repo/dist.tar.gz --name dist.tar.gz`,
          },
        ],
      },
      terminal: {
        label: t("orches.tabTerminal"),
        commands: [
          {
            label: t("orches.cmdLabelExec"),
            command: `orches exec ${sampleDevice} "git status -sb" --cwd /repo`,
          },
          {
            label: t("orches.cmdLabelTerm"),
            command: `orches term open ${sampleDevice} --cwd /repo`,
          },
          { label: t("orches.cmdLabelTools"), command: "orches tools" },
          {
            label: t("orches.cmdLabelCall"),
            command: `orches call session_list device_id=${sampleDevice} limit:=10`,
          },
        ],
      },
    }),
    [sampleDevice, t]
  )

  const exampleSnippets = useMemo<Record<ExampleKind, string>>(
    () => ({
      workflow: [
        `# 1. Discover devices and save a default target`,
        `orches devices`,
        `orches use ${sampleDevice}`,
        ``,
        `# 2. Dispatch a coding task and wait until settled or approval needed`,
        `orches sessions create ${sampleDevice} codex /repo -m "Run tests and summarize" --wait`,
        ``,
        `# 3. Inspect recent turns or run a quick verification command`,
        `orches exec ${sampleDevice} "git status -sb" --cwd /repo`,
      ].join("\n"),
      completion: [
        `# Zsh (~/.zshrc)`,
        `eval "$(orches completion zsh)"`,
        ``,
        `# Bash (~/.bashrc)`,
        `eval "$(orches completion bash)"`,
        ``,
        `# Fish (~/.config/fish/config.fish)`,
        `orches completion fish | source`,
      ].join("\n"),
    }),
    [sampleDevice]
  )

  const installedSkillsCount = cliStatus?.skillTargets.filter((s) => s.installed).length ?? 0
  const hasOutdatedSkills = Boolean(
    cliStatus?.skillTargets.some((s) => s.detected && (!s.installed || !s.up_to_date))
  )
  const cliInstalled = Boolean(cliStatus?.installed)
  const cliUpToDate = Boolean(cliStatus?.installed && cliStatus?.upToDate)

  const headerPrimaryAction = hasDesktopCli ? (
    !cliUpToDate ? (
      <Button
        type="button"
        disabled={installingCli || cliLoading}
        onClick={() => void handleInstallCli()}
      >
        {installingCli ? (
          <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />
        ) : (
          <TerminalIcon data-icon="inline-start" />
        )}
        {cliInstalled ? t("orches.updatePathBtn") : t("orches.installPathBtn")}
      </Button>
    ) : installedSkillsCount === 0 || hasOutdatedSkills ? (
      <Button
        type="button"
        disabled={installingSkills || cliLoading}
        onClick={() => void handleInstallSkills()}
      >
        {installingSkills ? (
          <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />
        ) : (
          <BookOpenIcon data-icon="inline-start" />
        )}
        {installedSkillsCount > 0 ? t("orches.updateSkillBtn") : t("orches.installSkillBtn")}
      </Button>
    ) : (
      <CopyButton
        value={ORCHES_SKILL_MD}
        label={t("orches.copySkillBtn")}
        copyLabel={t("orches.copySkillBtn")}
        copyFailedLabel={t("orches.copyFailed")}
        variant="outline"
        size="default"
      />
    )
  ) : (
    <Button
      render={<a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
      nativeButton={false}
    >
      <DownloadIcon data-icon="inline-start" />
      {t("orches.downloadDesktop")}
    </Button>
  )

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" className="z-10 hidden md:block" />
      <div className="min-h-0 flex-1 overflow-y-auto scroll-pt-18">
        <PageContainer className="max-w-4xl pt-20 pb-14">
          <PageHeader
            title={t("orches.cliTitle")}
            description={t("orches.cliHeroDesc")}
            actions={
              <>
                {headerPrimaryAction}
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => openSettings("orches")}
                >
                  <SlidersHorizontalIcon data-icon="inline-start" />
                  {t("shell.navSettings")}
                </Button>
              </>
            }
          />

          <div className="flex flex-col gap-10">
            {assistantDisabledNotice && (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-4 rounded-card bg-card p-5"
              >
                <p className="min-w-0 flex-1 text-sm text-muted-foreground">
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

            {/* Section 1: Overview metric strip (Tokens Anywhere Balance & Usage grid grammar) */}
            <Section title={t("orches.overviewTitle")}>
              <div className="grid auto-rows-fr grid-cols-1 gap-2 sm:grid-cols-3">
                {/* Connection mode */}
                <div className="flex min-h-32 min-w-0 flex-col rounded-card bg-card p-5">
                  <div className="flex h-7 items-center justify-between gap-3">
                    <p className="truncate text-sm text-muted-foreground">
                      {t("orches.metricConnection")}
                    </p>
                    {!isSignedIn && !localMcpReady ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => openSignIn()}
                      >
                        {t("orches.statusSignIn")}
                      </Button>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full bg-success"
                      />
                    )}
                  </div>
                  <p className="mt-1 truncate text-2xl font-medium tracking-tight text-foreground">
                    {isSignedIn
                      ? t("orches.statusCloudReady")
                      : localMcpReady
                        ? t("orches.statusLocalReady")
                        : t("orches.statusNeedsLogin")}
                  </p>
                  <p className="mt-auto truncate pt-3 text-xs text-muted-foreground">
                    {isSignedIn
                      ? activeAccount?.user.email ?? desktopStatus?.user?.email ?? serverOrigin
                      : localMcpReady
                        ? "127.0.0.1 · Local MCP"
                        : t("orches.statusNeedsLoginHint")}
                  </p>
                </div>

                {/* Authorized normal devices */}
                <div className="flex min-h-32 min-w-0 flex-col rounded-card bg-card p-5">
                  <div className="flex h-7 items-center justify-between gap-3">
                    <p className="truncate text-sm text-muted-foreground">
                      {t("orches.metricDevices")}
                    </p>
                  </div>
                  <p className="mt-1 truncate text-2xl font-medium tabular-nums text-foreground">
                    {onlineNormalDevices.length}
                  </p>
                  <p className="mt-auto truncate pt-3 text-xs text-muted-foreground">
                    {primaryDevice
                      ? `${primaryDevice.name} · ${t("orches.encryptedExcluded")}`
                      : t("orches.encryptedExcluded")}
                  </p>
                </div>

                {/* Local CLI status (Desktop) or MCP Proxy summary (Web) */}
                <div className="flex min-h-32 min-w-0 flex-col rounded-card bg-card p-5">
                  <div className="flex h-7 items-center justify-between gap-3">
                    <p className="truncate text-sm text-muted-foreground">
                      {hasDesktopCli ? t("orches.metricCli") : t("orches.metricProxy")}
                    </p>
                    {hasDesktopCli && cliUpToDate && (
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full bg-success"
                      />
                    )}
                  </div>
                  <div className="mt-1 truncate text-2xl font-medium tracking-tight text-foreground">
                    {hasDesktopCli ? (
                      cliLoading && !cliStatus ? (
                        <Skeleton className="h-8 w-24" />
                      ) : cliUpToDate ? (
                        t("orches.cliStateReady")
                      ) : cliInstalled ? (
                        t("orches.cliStateUpdate")
                      ) : (
                        t("orches.cliStateNotInstalled")
                      )
                    ) : (
                      "MCP Proxy"
                    )}
                  </div>
                  <p
                    className={cn(
                      "mt-auto truncate pt-3 text-xs text-muted-foreground",
                      hasDesktopCli && cliInstalled && "font-mono"
                    )}
                  >
                    {hasDesktopCli
                      ? cliInstalled && cliStatus?.binDir
                        ? shortenHomeDir(cliStatus.binDir)
                        : "orches · aa-connector"
                      : t("orches.proxyReuseHint")}
                  </p>
                </div>
              </div>
            </Section>

            {/* Section 2: Get started (Setup rows + AgentTiles inside one borderless card) */}
            <Section title={t("orches.setupTitle")} description={t("orches.setupDesc")}>
              <div className="flex flex-col gap-1 rounded-card bg-card p-2">
                {/* Row 1: CLI installation */}
                <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl bg-background px-4 py-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <TerminalIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">
                        {t("orches.installCardTitle")}
                      </p>
                      <p
                        className={cn(
                          "mt-0.5 truncate text-xs text-muted-foreground",
                          hasDesktopCli && cliInstalled && "font-mono"
                        )}
                      >
                        {hasDesktopCli
                          ? cliLoading && !cliStatus
                            ? t("common.loading")
                            : cliUpToDate && cliStatus?.binDir
                              ? `${t("orches.installDesktopReady")} · ${shortenHomeDir(cliStatus.binDir)}`
                              : cliInstalled
                                ? t("orches.installDesktopUpdateNeeded")
                                : t("orches.installCardDesc")
                          : t("orches.webInstallHint")}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hasDesktopCli ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant={cliUpToDate ? "outline" : "default"}
                          disabled={installingCli || cliLoading}
                          onClick={() => void handleInstallCli()}
                        >
                          {installingCli && (
                            <LoaderCircleIcon
                              data-icon="inline-start"
                              className="animate-spin"
                            />
                          )}
                          {cliUpToDate
                            ? t("orches.reinstallPathBtn")
                            : cliInstalled
                              ? t("orches.updatePathBtn")
                              : t("orches.installPathBtn")}
                        </Button>
                        {cliInstalled && (
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            disabled={uninstallingCli || cliLoading}
                            aria-label={t("orches.uninstallPathBtn")}
                            onClick={() => void handleUninstallCli()}
                          >
                            {uninstallingCli ? (
                              <LoaderCircleIcon className="animate-spin" />
                            ) : (
                              <Trash2Icon />
                            )}
                          </Button>
                        )}
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        render={
                          <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />
                        }
                        nativeButton={false}
                      >
                        <DownloadIcon data-icon="inline-start" />
                        {t("orches.downloadDesktop")}
                      </Button>
                    )}
                  </div>
                </div>

                {/* Desktop PATH export hint when shell restart or manual export is needed */}
                {hasDesktopCli &&
                  cliStatus?.installed &&
                  (cliStatus.needsShellRestart || !cliStatus.inPath) &&
                  cliStatus.pathExportLine && (
                    <ul className="flex flex-col gap-1">
                      <CommandRow
                        label={t("orches.pathConfigLabel")}
                        labelClassName="text-warning"
                        command={cliStatus.pathExportLine}
                        copyLabel={t("orches.copyCommandAria", {
                          cmd: cliStatus.pathExportLine,
                        })}
                        copyFailedLabel={t("orches.copyFailed")}
                      />
                    </ul>
                  )}

                {/* Web headless login command row */}
                {!hasDesktopCli && (
                  <ul className="flex flex-col gap-1">
                    <CommandRow
                      label={t("orches.headlessLoginLabel")}
                      command={headlessLoginCommand}
                      copyLabel={t("orches.copyCommandAria", { cmd: headlessLoginCommand })}
                      copyFailedLabel={t("orches.copyFailed")}
                    />
                  </ul>
                )}

                {/* Row 2: Official Agent Skill */}
                <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl bg-background px-4 py-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <BookOpenIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">
                        {t("orches.skillCardTitle")}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {hasDesktopCli && installedSkillsCount > 0
                          ? t("orches.skillInstalledCount", { count: installedSkillsCount })
                          : t("orches.skillCardDesc")}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hasDesktopCli && (
                      <Button
                        type="button"
                        size="sm"
                        variant={
                          installedSkillsCount > 0 && !hasOutdatedSkills
                            ? "outline"
                            : "default"
                        }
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
                          : hasOutdatedSkills
                            ? t("orches.updateSkillBtn")
                            : t("orches.resyncSkillBtn")}
                      </Button>
                    )}
                    <CopyButton
                      value={ORCHES_SKILL_MD}
                      label={t("orches.copySkillBtn")}
                      copyLabel={t("orches.copySkillBtn")}
                      copyFailedLabel={t("orches.copyFailed")}
                      variant={hasDesktopCli ? "ghost" : "outline"}
                      size="sm"
                    />
                  </div>
                </div>

                {/* Web CLI skill install row */}
                {!hasDesktopCli && (
                  <ul className="flex flex-col gap-1">
                    <CommandRow
                      label={t("orches.skillCliLabel")}
                      command="orches skill install"
                      copyLabel={t("orches.copyCommandAria", {
                        cmd: "orches skill install",
                      })}
                      copyFailedLabel={t("orches.copyFailed")}
                    />
                  </ul>
                )}

                {cliError && (
                  <div
                    role="alert"
                    className="rounded-xl bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
                  >
                    {cliError}
                  </div>
                )}

                {/* Agent skill targets (Tokens Anywhere AgentTiles 2-column grid grammar) */}
                {hasDesktopCli && cliStatus?.skillTargets && cliStatus.skillTargets.length > 0 ? (
                  <ul className="grid gap-1 sm:grid-cols-2">
                    {[...cliStatus.skillTargets]
                      .sort((a, b) => (a.id === "agents" ? 1 : b.id === "agents" ? -1 : 0))
                      .map((target, index, arr) => {
                        const statusText = target.installed
                          ? target.up_to_date
                            ? t("orches.skillUpToDate")
                            : t("orches.skillOutdated")
                          : t("orches.skillNotInstalled")
                        const spanFull = arr.length % 2 === 1 && index === arr.length - 1
                        return (
                          <li
                            key={target.id}
                            className={cn(
                              "flex min-h-12 items-center gap-3 rounded-xl bg-background px-4 py-2.5",
                              spanFull && "sm:col-span-2"
                            )}
                          >
                            {KNOWN_AGENT_ICONS.has(target.id) ? (
                              <AgentIcon
                                agent={target.id}
                                name={target.label}
                                className="size-4 shrink-0 text-foreground"
                              />
                            ) : (
                              <FolderCodeIcon className="size-4 shrink-0 text-muted-foreground" />
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-foreground">
                                {target.label}
                              </p>
                              <p
                                title={target.dir}
                                className="truncate font-mono text-xs text-muted-foreground"
                              >
                                {shortenHomeDir(target.dir)}
                              </p>
                            </div>
                            <span
                              className={cn(
                                "shrink-0 text-xs",
                                target.installed && target.up_to_date
                                  ? "text-success"
                                  : target.installed
                                    ? "text-warning"
                                    : "text-muted-foreground"
                              )}
                            >
                              {statusText}
                            </span>
                          </li>
                        )
                      })}
                  </ul>
                ) : !hasDesktopCli ? (
                  <ul className="grid gap-1 sm:grid-cols-2">
                    {WEB_AGENT_TARGETS.map((agent) => (
                      <li
                        key={agent.id}
                        className="flex min-h-12 items-center gap-3 rounded-xl bg-background px-4 py-2.5"
                      >
                        <AgentIcon
                          agent={agent.id}
                          name={agent.label}
                          className="size-4 shrink-0 text-foreground"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-foreground">
                            {agent.label}
                          </p>
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {agent.path}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </Section>

            {/* Section 3: Use the CLI (Tokens Anywhere ApiSection grammar) */}
            <Section
              title={t("orches.commandsTitle")}
              description={
                <>
                  {t("orches.commandsDesc")}{" "}
                  <button
                    type="button"
                    aria-expanded={showExamples}
                    aria-controls={examplesId}
                    onClick={() => setShowExamples((open) => !open)}
                    className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-4 hover:underline"
                  >
                    {showExamples ? t("orches.hideExamples") : t("orches.showExamples")}
                    <ChevronDownIcon
                      className={cn(
                        "size-3.5 transition-transform",
                        showExamples && "rotate-180"
                      )}
                    />
                  </button>
                </>
              }
            >
              <div className="rounded-card bg-card p-2">
                <Tabs
                  value={activeTab}
                  onValueChange={(value) => setActiveTab(value as CommandCategoryId)}
                >
                  <TabsList variant="pill" scrollable>
                    {(Object.keys(commandGroups) as CommandCategoryId[]).map((id) => (
                      <TabsTrigger key={id} value={id}>
                        {commandGroups[id].label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>

                <ul className="mt-2 flex flex-col gap-1">
                  {commandGroups[activeTab].commands.map((row) => (
                    <CommandRow
                      key={row.command}
                      label={row.label}
                      command={row.command}
                      copyLabel={t("orches.copyCommandAria", { cmd: row.command })}
                      copyFailedLabel={t("orches.copyFailed")}
                    />
                  ))}
                </ul>

                {showExamples && (
                  <div
                    id={examplesId}
                    className="mt-2 overflow-hidden rounded-xl bg-background"
                  >
                    <div className="flex items-center justify-between gap-2 px-2 pt-2">
                      <Tabs
                        value={exampleKind}
                        onValueChange={(value) => setExampleKind(value as ExampleKind)}
                      >
                        <TabsList variant="pill">
                          <TabsTrigger value="workflow">
                            {t("orches.exampleWorkflow")}
                          </TabsTrigger>
                          <TabsTrigger value="completion">
                            {t("orches.exampleCompletion")}
                          </TabsTrigger>
                        </TabsList>
                      </Tabs>
                      <CopyButton
                        value={exampleSnippets[exampleKind]}
                        copyLabel={t("orches.copyExampleAria")}
                        copyFailedLabel={t("orches.copyFailed")}
                      />
                    </div>
                    <pre className="overflow-x-auto px-4 pt-3 pb-4 font-mono text-xs leading-relaxed text-foreground sm:text-sm">
                      <code>{exampleSnippets[exampleKind]}</code>
                    </pre>
                  </div>
                )}
              </div>
            </Section>

            {/* Section 4: Quiet opt-in card for experimental built-in Orches Assistant */}
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-card bg-card p-5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <OrchesIcon className="size-4 shrink-0 text-muted-foreground" />
                  <h2 className="text-sm font-medium text-foreground">
                    {t("orches.assistantFooterTitle")}
                  </h2>
                  <Badge variant="warning">
                    {t("settings.orchesAssistantExperimental")}
                  </Badge>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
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
            </div>
          </div>
        </PageContainer>
      </div>
    </div>
  )
}
