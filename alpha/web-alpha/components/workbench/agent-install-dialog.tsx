"use client"

// Installing a built-in catalog agent on a device (`aa.v3.Agents/install`):
// one-click execution (with full exit_code/error/output feedback) or copy command into device terminal.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react"
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  InfoIcon,
  LoaderCircleIcon,
  TerminalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import {
  InstallProgressBar,
  formatInstallElapsed,
  installStageLabelKey,
} from "@/components/workbench/install-progress-bar"
import { Group } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager, InstallAgentResponse } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"
import { isAbsoluteProgramPath, isInstalled, isInstalling, preferredMethod } from "@/lib/workbench/agents"
import {
  markAgentInstallFinished,
  markAgentInstallStarted,
  useInstallElapsedSeconds,
  useTrackedAgentInstall,
} from "@/lib/workbench/agent-install-tracker"
import { openExternalUrl, resolveDshDownloadUrl } from "@/lib/workbench/dsh-download"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const METHOD_NAMES: Record<string, string> = { npm: "npm", brew: "Homebrew", winget: "WinGet", uv: "uv" }
const LAUNCHERS: Record<string, { name: string; href: string }> = {
  npx: { name: "Node.js", href: "https://nodejs.org" },
}
export const DSH_PLUGIN_PACKAGE = "@agents-anywhere/dsh-agent-bridge"
export const DSH_PLUGIN_CLI_COMMAND = `dsh plugin --profile desktop add ${DSH_PLUGIN_PACKAGE}`
const AUTO_RECHECK_COOLDOWN_MS = 1_500

export function AgentInstallDialog({
  open,
  onOpenChange,
  tunnelManager,
  device,
  entry,
  onEntry,
  onSearch,
  onOpenTerminal,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  entry: AgentEntry | null
  onEntry: (entry: AgentEntry) => void
  onSearch: () => Promise<void>
  onOpenTerminal?: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(680px,calc(100dvh-6rem))] flex-col gap-0 p-0 sm:max-w-xl">
        {open && entry && (
          <AgentInstallBody
            key={`${device?.id}:${entry.id}`}
            tunnelManager={tunnelManager}
            device={device}
            entry={entry}
            onEntry={onEntry}
            onSearch={onSearch}
            onOpenTerminal={onOpenTerminal}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

export function AgentInstallBody({
  tunnelManager,
  device,
  entry,
  onEntry,
  onSearch,
  onOpenTerminal,
  onClose,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  entry: AgentEntry
  onEntry: (entry: AgentEntry) => void
  onSearch: () => Promise<void>
  onOpenTerminal?: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const online = device?.presence === "online"
  const methods = entry.install?.methods ?? []
  const job = entry.install?.job
  const trackedInstall = useTrackedAgentInstall(device?.id, entry.id)
  const [methodId, setMethodId] = useState(() => {
    const activeMethod = isInstalling(job) ? job?.method : trackedInstall?.method
    if (activeMethod && methods.some((m) => m.id === activeMethod)) return activeMethod
    return preferredMethod(entry) ?? ""
  })
  const [pending, setPending] = useState<"install" | "search" | "program" | null>(null)
  const [lastResult, setLastResult] = useState<InstallAgentResponse | null>(null)
  const [showLogs, setShowLogs] = useState(() => job?.state === "failed" || (job?.state === "succeeded" && !isInstalled(entry)))
  const [guidedCheckedNotFound, setGuidedCheckedNotFound] = useState(false)
  const [programPath, setProgramPath] = useState("")
  const [programError, setProgramError] = useState<string | null>(null)
  const programInputRef = useRef<HTMLInputElement>(null)
  const programInputId = useId()
  const programHintId = useId()
  const programErrorId = useId()
  const searchInFlightRef = useRef(false)
  const lastAutoRecheckRef = useRef(0)
  const installing = pending === "install" || isInstalling(job) || trackedInstall !== null
  const startedAtMs = job?.started_at ? Date.parse(job.started_at) : trackedInstall?.startedAtMs ?? null
  const elapsedSeconds = useInstallElapsedSeconds(installing, startedAtMs)
  const launcher = entry.missing ? (LAUNCHERS[entry.missing] ?? { name: entry.missing, href: undefined }) : null
  const isExternalLauncher = Boolean(entry.missing && Object.hasOwn(LAUNCHERS, entry.missing))
  const method = methods.find((m) => m.id === methodId) ?? methods[0]
  const installed = isInstalled(entry)
  const isDshPluginSetup = !launcher && !method && entry.id === "dsh"
  const isWorkBuddySetup = !launcher && !method && entry.id === "workbuddy"
  const isGuidedAppSetup = isDshPluginSetup || isWorkBuddySetup

  useEffect(() => {
    if (installed) {
      if (device?.id) markAgentInstallFinished(device.id, entry.id)
      onClose()
    }
  }, [device?.id, entry.id, installed, onClose])

  const search = useCallback(
    async (source: "manual" | "auto" = "manual") => {
      if (searchInFlightRef.current || !online) return
      searchInFlightRef.current = true
      if (source === "manual") {
        setPending("search")
        setGuidedCheckedNotFound(false)
      }
      try {
        await onSearch()
        if (source === "manual" && isGuidedAppSetup) {
          setGuidedCheckedNotFound(true)
        }
      } finally {
        searchInFlightRef.current = false
        if (source === "manual") setPending(null)
      }
    },
    [isGuidedAppSetup, onSearch, online]
  )

  useEffect(() => {
    if (!isGuidedAppSetup || !online || installed) return
    const triggerAutoRecheck = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      const now = Date.now()
      if (now - lastAutoRecheckRef.current < AUTO_RECHECK_COOLDOWN_MS) return
      lastAutoRecheckRef.current = now
      void search("auto")
    }
    window.addEventListener("focus", triggerAutoRecheck)
    document.addEventListener("visibilitychange", triggerAutoRecheck)
    return () => {
      window.removeEventListener("focus", triggerAutoRecheck)
      document.removeEventListener("visibilitychange", triggerAutoRecheck)
    }
  }, [installed, isGuidedAppSetup, online, search])

  const runInstall = async () => {
    if (!tunnelManager || !device || !method) return
    setPending("install")
    setLastResult(null)
    setShowLogs(false)
    markAgentInstallStarted(device.id, entry.id, method.id)
    try {
      const { result, entry: updated } = await tunnelManager.installAgent(device, entry.id, method.id)
      setLastResult(result)
      setShowLogs(result.state === "failed" || !result.installed)
      if (updated) onEntry(updated)
      if (result.state === "failed") {
        toast.error(
          result.error
            ? t("install.failedBecause", { error: result.error })
            : t("install.failed", { code: result.exit_code ?? "?" })
        )
      } else if (!result.installed) {
        toast.warning(t("install.notFound"))
      }
    } catch (err) {
      const info = inspectRpcError(err)
      toast.error(info.message)
    } finally {
      markAgentInstallFinished(device.id, entry.id)
      setPending(null)
    }
  }

  const copyCommandAndOpenTerminal = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command)
      toast.success(t("install.copied"))
    } catch {
      toast.error(t("common.copyFailed"))
    }
    onOpenTerminal?.()
  }

  const copyAndOpen = async () => {
    if (!method) return
    await copyCommandAndOpenTerminal(method.command)
  }

  const handleUseProgram = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending !== null || installing || !online) return
    const trimmed = programPath.trim()
    if (!isAbsoluteProgramPath(trimmed)) {
      setProgramError(t("install.programRelative"))
      programInputRef.current?.focus()
      return
    }
    if (!tunnelManager || !device) return
    setProgramError(null)
    setPending("program")
    try {
      const updated = await tunnelManager.setAgentProgram(device, entry.id, trimmed)
      onEntry(updated)
      if (isInstalled(updated)) {
        toast.success(t("install.done", { agent: entry.name }))
      } else {
        setProgramError(t("install.programNotFound"))
        programInputRef.current?.focus()
      }
    } catch (err) {
      const info = inspectRpcError(err)
      if (info.reason === "program_relative") {
        setProgramError(t("install.programRelative"))
      } else if (info.reason === "program_not_found") {
        setProgramError(t("install.programNotFound"))
      } else {
        setProgramError(info.message)
      }
      programInputRef.current?.focus()
    } finally {
      setPending(null)
    }
  }

  const exampleBin =
    entry.id === "minimax"
      ? "mcode"
      : entry.id === "antigravity"
        ? "agy"
        : entry.id === "cursor"
          ? "cursor-agent"
          : entry.id === "qoder"
            ? "qodercli"
            : entry.id

  const effectiveState = lastResult?.state ?? job?.state
  const effectiveError = lastResult?.error ?? job?.error
  const effectiveExitCode = lastResult?.exit_code ?? job?.exit_code
  const effectiveOutput = lastResult?.output ?? job?.output ?? ""
  const effectiveProgress = installing
    ? typeof job?.progress === "number" && Number.isFinite(job.progress)
      ? job.progress
      : null
    : null
  const stageText = t(installStageLabelKey(job?.stage))
  const sourceDetail = installing && job?.detail ? job.detail : null

  let status: string | null = null
  if (effectiveState === "waiting") status = t("install.waiting")
  else if (effectiveState === "failed") {
    status = effectiveError
      ? t("install.failedBecause", { error: effectiveError })
      : t("install.failed", { code: effectiveExitCode ?? "?" })
  } else if (effectiveState === "succeeded" && !(lastResult?.installed ?? installed)) {
    status = t("install.notFound")
  }

  return (
    <>
      <DialogHeader className="flex-row items-center gap-3 border-b border-border px-6 py-4 text-left">
        <AgentIcon agent={entry.id} name={entry.name} className="size-6 shrink-0" />
        <div className="min-w-0 space-y-0.5">
          <DialogTitle className="truncate">{t("install.title", { agent: entry.name })}</DialogTitle>
          <DialogDescription className="truncate">
            {isDshPluginSetup
              ? t("install.dsh.subtitle")
              : isWorkBuddySetup
                ? t("install.workbuddy.subtitle")
                : t("install.subtitle")}
          </DialogDescription>
        </div>
      </DialogHeader>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
        {launcher && (
          <div className="space-y-3 rounded-2xl bg-card p-4">
            <div className="space-y-1">
              <p className="text-sm text-foreground">{t("install.missing", { agent: entry.name, program: entry.missing ?? "" })}</p>
              {(isExternalLauncher || !method) && (
                <p className="text-sm text-muted-foreground">{t("install.missingHint", { name: launcher.name })}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {launcher.href && (
                <Button
                  variant="outline"
                  size="sm"
                  render={<a href={launcher.href} target="_blank" rel="noreferrer" />}
                  nativeButton={false}
                >
                  {launcher.name}
                  <ExternalLinkIcon className="size-3.5" />
                </Button>
              )}
              <Button type="button" size="sm" disabled={pending !== null || !online} onClick={() => void search()}>
                {pending === "search" && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("install.search")}
              </Button>
            </div>
          </div>
        )}

        {!isExternalLauncher && method && (
          <Group
            title={t("install.command")}
            action={
              entry.website && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  render={<a href={entry.website} target="_blank" rel="noreferrer" />}
                  nativeButton={false}
                >
                  {t("install.docs")}
                  <ExternalLinkIcon className="size-3.5" />
                </Button>
              )
            }
          >
            <div className="space-y-3 rounded-2xl bg-card p-4">
              {methods.length > 1 && (
                <Tabs value={method.id} onValueChange={(v) => setMethodId(String(v))}>
                  <TabsList variant="pill" scrollable>
                    {methods.map((m) => (
                      <TabsTrigger key={m.id} value={m.id} disabled={installing}>
                        {METHOD_NAMES[m.id] ?? t("install.script")}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )}
              <div className="flex items-start gap-1 rounded-lg bg-background py-1.5 pr-1.5 pl-3">
                <code className="min-w-0 flex-1 py-1 font-mono text-sm break-all">{method.command}</code>
                <CopyButton value={method.command} copyLabel={t("common.copy")} copyFailedLabel={t("common.copyFailed")} />
              </div>
              {!method.available && <p className="text-xs text-muted-foreground">{t("install.needs", { program: method.needs ?? "" })}</p>}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {onOpenTerminal && (
                  <Button type="button" variant="outline" size="sm" disabled={installing || !online} onClick={() => void copyAndOpen()}>
                    <TerminalIcon className="size-3.5" />
                    {t("install.terminal")}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={installing || pending !== null || !online || !method.available}
                  onClick={() => void runInstall()}
                >
                  {installing && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                  {installing ? t("install.running") : t("install.oneClick")}
                </Button>
              </div>
              {installing && (
                <div
                  data-slot="install-progress-panel"
                  className="space-y-2.5 rounded-xl bg-background/70 px-3.5 py-3 ring-1 ring-border/60"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span
                      role="status"
                      aria-live="polite"
                      className="flex min-w-0 items-center gap-1.5 font-medium text-foreground"
                    >
                      <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{stageText}</span>
                    </span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {effectiveProgress !== null
                        ? `${Math.round(effectiveProgress)}%`
                        : formatInstallElapsed(t, elapsedSeconds)}
                    </span>
                  </div>
                  <InstallProgressBar value={effectiveProgress} ariaLabel={stageText} />
                  {(sourceDetail || effectiveProgress !== null) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <span className="truncate">
                        {sourceDetail ? t("install.sourceDetail", { source: sourceDetail }) : ""}
                      </span>
                      {effectiveProgress !== null && elapsedSeconds > 0 && (
                        <span className="shrink-0">{formatInstallElapsed(t, elapsedSeconds)}</span>
                      )}
                    </div>
                  )}
                  <p
                    data-slot="install-background-safe-hint"
                    className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
                  >
                    <InfoIcon className="mt-0.5 size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                    <span>{t("install.backgroundSafeHint")}</span>
                  </p>
                </div>
              )}
              {(status || effectiveOutput) && (
                <div className="space-y-2 border-t border-border pt-3">
                  {status && (
                    <p className={effectiveState === "failed" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                      {status}
                    </p>
                  )}
                  {effectiveOutput && (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        onClick={() => setShowLogs((v) => !v)}
                        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        {showLogs ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
                        {showLogs ? t("install.hideLogs") : t("install.showLogs")}
                      </button>
                      {showLogs && (
                        <pre className="max-h-56 overflow-y-auto rounded-lg bg-background px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-muted-foreground">
                          {effectiveOutput}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </Group>
        )}

        {isDshPluginSetup && (
          <DshPluginInstallSection
            website={entry.website}
            online={online}
            searching={pending === "search"}
            notDetectedYet={guidedCheckedNotFound && !installed}
            onSearch={() => void search("manual")}
            onCopyCliAndOpenTerminal={
              onOpenTerminal ? () => void copyCommandAndOpenTerminal(DSH_PLUGIN_CLI_COMMAND) : undefined
            }
          />
        )}

        {isWorkBuddySetup && (
          <WorkBuddySetupSection
            website={entry.website}
            online={online}
            searching={pending === "search"}
            notDetectedYet={guidedCheckedNotFound && !installed}
            onSearch={() => void search("manual")}
          />
        )}

        {!launcher && !method && !isGuidedAppSetup && (
          <Group
            title={t("install.manualTitle")}
            action={
              entry.website && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  render={<a href={entry.website} target="_blank" rel="noreferrer" />}
                  nativeButton={false}
                >
                  {t("install.docs")}
                  <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                </Button>
              )
            }
          >
            <div className="space-y-3 rounded-2xl bg-card p-4">
              <div className="space-y-1">
                <p className="text-sm text-foreground">{t("install.manualDesc", { agent: entry.name })}</p>
                <p className="text-sm text-muted-foreground">{t("install.manualHint")}</p>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {entry.website && (
                  <Button
                    variant="outline"
                    size="sm"
                    render={<a href={entry.website} target="_blank" rel="noreferrer" />}
                    nativeButton={false}
                  >
                    {t("install.docs")}
                    <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
                {onOpenTerminal && (
                  <Button type="button" variant="outline" size="sm" disabled={!online} onClick={onOpenTerminal}>
                    <TerminalIcon className="size-3.5" aria-hidden="true" />
                    {t("install.openTerminal")}
                  </Button>
                )}
              </div>
            </div>
          </Group>
        )}

        {!isGuidedAppSetup && (
          <Group title={t("install.already")}>
            <form
              onSubmit={(event) => void handleUseProgram(event)}
              noValidate
              data-slot="install-custom-path-form"
              className="space-y-3 rounded-2xl bg-card p-4"
            >
              <div className="space-y-1">
                <label htmlFor={programInputId} className="block text-sm font-medium text-foreground">
                  {t("install.path")}
                </label>
                <p id={programHintId} className="text-xs leading-relaxed text-muted-foreground">
                  {t("install.alreadyHint", { agent: entry.name })}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  ref={programInputRef}
                  id={programInputId}
                  name="program"
                  type="text"
                  value={programPath}
                  onChange={(event) => {
                    setProgramPath(event.target.value)
                    if (programError) setProgramError(null)
                  }}
                  placeholder={t("install.pathPlaceholder", { bin: exampleBin })}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  disabled={pending !== null || installing || !online}
                  aria-invalid={programError ? true : undefined}
                  aria-describedby={programError ? `${programErrorId} ${programHintId}` : programHintId}
                  className="h-9 flex-1 bg-background font-mono text-xs"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  size="default"
                  disabled={pending !== null || installing || !online}
                >
                  {pending === "program" && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
                  {t("install.use")}
                </Button>
              </div>
              {programError && (
                <p
                  id={programErrorId}
                  role="alert"
                  className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive"
                >
                  <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{programError}</span>
                </p>
              )}
            </form>
          </Group>
        )}

        {!isGuidedAppSetup && (
          <div className="flex justify-end">
            <Button type="button" variant="ghost" size="sm" disabled={pending !== null || !online} onClick={() => void search("manual")}>
              {pending === "search" && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
              {t("install.search")}
            </Button>
          </div>
        )}
      </div>
    </>
  )
}

export function DshPluginInstallSection({
  website,
  online,
  searching,
  notDetectedYet,
  initialMode = "desktop",
  onSearch,
  onCopyCliAndOpenTerminal,
}: {
  website?: string | null
  online: boolean
  searching: boolean
  notDetectedYet: boolean
  initialMode?: "desktop" | "cli"
  onSearch: () => void
  onCopyCliAndOpenTerminal?: () => void
}) {
  const { t } = useI18n()
  const [mode, setMode] = useState<"desktop" | "cli">(initialMode)

  return (
    <Group
      title={t("install.dsh.title")}
      action={
        website && (
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            render={<a href={website} target="_blank" rel="noreferrer" />}
            nativeButton={false}
          >
            {t("install.docs")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        )
      }
    >
      <div className="space-y-4 rounded-2xl bg-card p-4">
        <div className="flex flex-col gap-3 rounded-xl bg-background/70 p-3.5 ring-1 ring-border/60 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-medium text-foreground">{t("install.dsh.downloadTitle")}</p>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("install.dsh.downloadDesc")}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit shrink-0"
            onClick={() => void openExternalUrl(resolveDshDownloadUrl()).catch(() => undefined)}
          >
            {t("install.dsh.downloadAction")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </div>

        <p className="text-sm text-muted-foreground">{t("install.dsh.intro")}</p>

        <Tabs value={mode} onValueChange={(v) => setMode(v === "cli" ? "cli" : "desktop")}>
          <TabsList variant="pill">
            <TabsTrigger value="desktop">{t("install.dsh.tabDesktop")}</TabsTrigger>
            <TabsTrigger value="cli">{t("install.dsh.tabCli")}</TabsTrigger>
          </TabsList>

          <TabsContent value="desktop" className="pt-2">
            <ol role="list" className="space-y-3 text-sm text-foreground">
              <li className="flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
                >
                  1
                </span>
                <span className="min-w-0 flex-1 leading-relaxed">{t("install.dsh.desktopStep1")}</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
                >
                  2
                </span>
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="leading-relaxed">{t("install.dsh.desktopStep2")}</p>
                  <div className="flex items-center gap-1 rounded-lg bg-background py-1.5 pr-1.5 pl-3">
                    <code className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-[13px] whitespace-nowrap">
                      {DSH_PLUGIN_PACKAGE}
                    </code>
                    <CopyButton
                      value={DSH_PLUGIN_PACKAGE}
                      copyLabel={t("install.dsh.copyPackage")}
                      copyFailedLabel={t("common.copyFailed")}
                    />
                  </div>
                </div>
              </li>
              <li className="flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
                >
                  3
                </span>
                <span className="min-w-0 flex-1 leading-relaxed">{t("install.dsh.desktopStep3")}</span>
              </li>
            </ol>
          </TabsContent>

          <TabsContent value="cli" className="space-y-3 pt-2">
            <ol role="list" className="space-y-3 text-sm text-foreground">
              <li className="flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
                >
                  1
                </span>
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="leading-relaxed">{t("install.dsh.cliStep1")}</p>
                  <div className="flex items-start gap-1 rounded-lg bg-background py-1.5 pr-1.5 pl-3">
                    <code className="min-w-0 flex-1 py-1 font-mono text-[13px] leading-relaxed break-words">
                      {DSH_PLUGIN_CLI_COMMAND}
                    </code>
                    <CopyButton
                      value={DSH_PLUGIN_CLI_COMMAND}
                      copyLabel={t("install.dsh.copyCommand")}
                      copyFailedLabel={t("common.copyFailed")}
                    />
                  </div>
                </div>
              </li>
              <li className="flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
                >
                  2
                </span>
                <span className="min-w-0 flex-1 leading-relaxed">{t("install.dsh.cliStep2")}</span>
              </li>
            </ol>
            {onCopyCliAndOpenTerminal && (
              <div className="flex justify-end">
                <Button variant="outline" size="sm" disabled={!online} onClick={onCopyCliAndOpenTerminal}>
                  <TerminalIcon className="size-3.5" aria-hidden="true" />
                  {t("install.terminal")}
                </Button>
              </div>
            )}
          </TabsContent>
        </Tabs>

        {notDetectedYet && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-xl bg-background/70 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          >
            {t("install.dsh.notDetectedYet")}
          </p>
        )}

        <div className="flex flex-col gap-2.5 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">{t("install.dsh.autoDetectHint")}</p>
          <Button size="sm" className="w-fit shrink-0" disabled={searching || !online} onClick={onSearch}>
            {searching && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
            {t("install.search")}
          </Button>
        </div>
      </div>
    </Group>
  )
}

export function WorkBuddySetupSection({
  website,
  online,
  searching,
  notDetectedYet,
  onSearch,
}: {
  website?: string | null
  online: boolean
  searching: boolean
  notDetectedYet: boolean
  onSearch: () => void
}) {
  const { t } = useI18n()

  return (
    <Group
      title={t("install.workbuddy.title")}
      action={
        website && (
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            render={<a href={website} target="_blank" rel="noreferrer" />}
            nativeButton={false}
          >
            {t("install.workbuddy.download")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        )
      }
    >
      <div className="space-y-4 rounded-2xl bg-card p-4">
        <p className="text-sm text-muted-foreground">{t("install.workbuddy.intro")}</p>

        <ol role="list" className="space-y-3 text-sm text-foreground">
          <li className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
            >
              1
            </span>
            <span className="min-w-0 flex-1 leading-relaxed">{t("install.workbuddy.step1")}</span>
          </li>
          <li className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
            >
              2
            </span>
            <span className="min-w-0 flex-1 leading-relaxed">{t("install.workbuddy.step2")}</span>
          </li>
          <li className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground/80"
            >
              3
            </span>
            <span className="min-w-0 flex-1 leading-relaxed">{t("install.workbuddy.step3")}</span>
          </li>
        </ol>

        {notDetectedYet && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-xl bg-background/70 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          >
            {t("install.workbuddy.notDetectedYet")}
          </p>
        )}

        <div className="flex flex-col gap-2.5 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">{t("install.workbuddy.autoDetectHint")}</p>
          <Button size="sm" className="w-fit shrink-0" disabled={searching || !online} onClick={onSearch}>
            {searching && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
            {t("install.search")}
          </Button>
        </div>
      </div>
    </Group>
  )
}
