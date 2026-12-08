"use client"

// Installing a built-in catalog agent on a device (`aa.v3.Agents/install`):
// one-click execution (with full exit_code/error/output feedback) or copy command into device terminal.
import { useEffect, useState } from "react"
import { ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon, LoaderCircleIcon, TerminalIcon } from "lucide-react"
import { toast } from "sonner"

import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { Group } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager, InstallAgentResponse } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"
import { isInstalled, isInstalling, preferredMethod } from "@/lib/workbench/agents"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const METHOD_NAMES: Record<string, string> = { npm: "npm", brew: "Homebrew", winget: "WinGet", uv: "uv" }
const LAUNCHERS: Record<string, { name: string; href: string }> = {
  npx: { name: "Node.js", href: "https://nodejs.org" },
}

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
  onOpenTerminal: () => void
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

function AgentInstallBody({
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
  onOpenTerminal: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const online = device?.presence === "online"
  const methods = entry.install?.methods ?? []
  const job = entry.install?.job
  const [methodId, setMethodId] = useState(() => preferredMethod(entry) ?? "")
  const [pending, setPending] = useState<"install" | "search" | null>(null)
  const [lastResult, setLastResult] = useState<InstallAgentResponse | null>(null)
  const [showLogs, setShowLogs] = useState(true)
  const installing = pending === "install" || isInstalling(job)
  const launcher = entry.missing ? (LAUNCHERS[entry.missing] ?? { name: entry.missing, href: undefined }) : null
  const method = methods.find((m) => m.id === methodId) ?? methods[0]
  const installed = isInstalled(entry)

  useEffect(() => {
    if (installed) onClose()
  }, [installed, onClose])

  const runInstall = async () => {
    if (!tunnelManager || !device || !method) return
    setPending("install")
    setLastResult(null)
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
      setPending(null)
    }
  }

  const search = async () => {
    setPending("search")
    await onSearch()
    setPending(null)
  }

  const copyAndOpen = async () => {
    if (!method) return
    try {
      await navigator.clipboard.writeText(method.command)
      toast.success(t("install.copied"))
    } catch {
      toast.error(t("common.copyFailed"))
    }
    onOpenTerminal()
  }

  const effectiveState = lastResult?.state ?? job?.state
  const effectiveError = lastResult?.error ?? job?.error
  const effectiveExitCode = lastResult?.exit_code ?? job?.exit_code
  const effectiveOutput = lastResult?.output ?? job?.output ?? ""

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
          <DialogDescription className="truncate">{t("install.subtitle")}</DialogDescription>
        </div>
      </DialogHeader>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
        {launcher && (
          <div className="space-y-3 rounded-2xl bg-card p-4">
            <div className="space-y-1">
              <p className="text-sm text-foreground">{t("install.missing", { agent: entry.name, program: entry.missing ?? "" })}</p>
              <p className="text-sm text-muted-foreground">{t("install.missingHint", { name: launcher.name })}</p>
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
              <Button size="sm" disabled={pending !== null || !online} onClick={() => void search()}>
                {pending === "search" && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("install.search")}
              </Button>
            </div>
          </div>
        )}

        {!launcher && method && (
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
                <Button variant="outline" size="sm" disabled={installing || !online} onClick={() => void copyAndOpen()}>
                  <TerminalIcon className="size-3.5" />
                  {t("install.terminal")}
                </Button>
                <Button
                  size="sm"
                  disabled={installing || pending !== null || !online || !method.available}
                  onClick={() => void runInstall()}
                >
                  {installing && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                  {installing ? t("install.running") : t("install.oneClick")}
                </Button>
              </div>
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

        {!launcher && !method && (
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
                  <ExternalLinkIcon className="size-3.5" />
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
                    <ExternalLinkIcon className="size-3.5" />
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={!online} onClick={onOpenTerminal}>
                  <TerminalIcon className="size-3.5" />
                  {t("install.openTerminal")}
                </Button>
              </div>
            </div>
          </Group>
        )}

        <div className="flex justify-end">
          <Button variant="ghost" size="sm" disabled={pending !== null || !online} onClick={() => void search()}>
            {pending === "search" && <LoaderCircleIcon className="size-3.5 animate-spin" />}
            {t("install.search")}
          </Button>
        </div>
      </div>
    </>
  )
}
