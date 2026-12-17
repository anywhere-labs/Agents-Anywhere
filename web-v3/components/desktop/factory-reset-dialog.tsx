"use client"

// Desktop Factory Reset modal (`desktop-v3` only):
//   1. Explicitly lists what will be permanently deleted vs preserved (never touches user project code).
//   2. Optional non-secret backup export with explicit risk acknowledgment checkbox (zero private keys/tokens).
//   3. Secondary confirmation requiring exact confirmation phrase input.
//   4. Non-dismissible live progress view driven by main-process IPC events until clean first-launch reload.

import { useEffect, useId, useState } from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleIcon,
  DownloadIcon,
  LoaderCircleIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import type { MessageKey } from "@/lib/i18n"
import {
  getDesktopBridge,
  type FactoryResetBackupPayload,
  type FactoryResetProgressEvent,
  type FactoryResetStepId,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { vault, type LocalAssistantConversation, type UserPreferences } from "@/lib/storage/idb"
import type { ProjectRecordView } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"

const RESET_STEPS: readonly { id: FactoryResetStepId; label: MessageKey }[] = [
  { id: "stopping_services", label: "desktop.factoryResetStepStopping" },
  { id: "clearing_secrets", label: "desktop.factoryResetStepSecrets" },
  { id: "clearing_browser_data", label: "desktop.factoryResetStepBrowser" },
  { id: "clearing_connector_data", label: "desktop.factoryResetStepConnector" },
  { id: "restarting", label: "desktop.factoryResetStepRestarting" },
]

/** True when the typed confirmation phrase matches the localized phrase (or ASCII `RESET`). */
export function matchesFactoryResetPhrase(input: string, expectedLocalizedPhrase: string): boolean {
  const trimmed = input.trim()
  if (!trimmed) return false
  return trimmed === expectedLocalizedPhrase || trimmed.toUpperCase() === "RESET"
}

/**
 * Strips all secret fields from renderer preferences before sending the optional backup payload
 * to Electron main process (main process also runs recursive defense-in-depth sanitization).
 */
export function buildFactoryResetBackupPayload(args: {
  preferences: UserPreferences
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  conversations: readonly LocalAssistantConversation[]
}): FactoryResetBackupPayload {
  const { preferences, deviceProjectsMap, conversations } = args
  const safePreferences: Record<string, unknown> = {
    orchesEnabled: preferences.orchesEnabled,
    orchesAssistantEnabled: preferences.orchesAssistantEnabled,
    assistantPrimary: preferences.assistantPrimary,
    defaultServerUrl: preferences.defaultServerUrl,
    assistantApprovalMode: preferences.assistantApprovalMode,
    assistantLocalMcpEnabled: preferences.assistantLocalMcpEnabled,
    assistantExperimental: preferences.assistantExperimental,
    deviceColors: preferences.deviceColors,
    ...(preferences.assistantModel
      ? {
          assistantModel: {
            source: preferences.assistantModel.source,
            format: preferences.assistantModel.format,
            baseUrl: preferences.assistantModel.baseUrl,
            model: preferences.assistantModel.model,
            modelName: preferences.assistantModel.modelName,
            byokId: preferences.assistantModel.byokId,
            thinking: preferences.assistantModel.thinking,
            webSearch: preferences.assistantModel.webSearch,
          },
        }
      : {}),
    assistantByokModels: (preferences.assistantByokModels ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      format: m.format,
      model: m.model,
      baseUrl: m.baseUrl,
    })),
    assistantMcpServers: (preferences.assistantMcpServers ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled,
      isBuiltInAA: s.isBuiltInAA,
    })),
  }

  const projects: NonNullable<FactoryResetBackupPayload["projects"]> = []
  for (const [deviceId, list] of Object.entries(deviceProjectsMap)) {
    for (const p of list) {
      if (p.archived) continue
      projects.push({
        deviceId,
        cwd: p.cwd,
        name: p.name,
        pinned: p.pinned,
      })
    }
  }

  return {
    exportedAt: new Date().toISOString(),
    preferences: safePreferences,
    projects,
    assistantConversations: conversations.map((c) => ({
      id: c.id,
      title: c.title,
      updatedAt: c.updatedAt,
      messages: c.messages,
    })),
  }
}

export function FactoryResetDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const { activeAccount, preferences, deviceProjectsMap, tunnelManager } = useWorkbench()
  const bridge = getDesktopBridge()
  const riskCheckboxId = useId()
  const confirmInputId = useId()

  const [backupAck, setBackupAck] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportedPath, setExportedPath] = useState<string | null>(null)
  const [phrase, setPhrase] = useState("")
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<FactoryResetProgressEvent | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const expectedPhrase = t("desktop.factoryResetConfirmPhrase")
  const canSubmit = !running && !exporting && matchesFactoryResetPhrase(phrase, expectedPhrase)

  useEffect(() => {
    if (!open) {
      setBackupAck(false)
      setExporting(false)
      setExportedPath(null)
      setPhrase("")
      setRunning(false)
      setProgress(null)
      setErrorMessage(null)
      return
    }
    const unsub = bridge?.factoryReset?.onProgress((ev) => {
      setProgress(ev)
      if (ev.status === "error" && ev.error) {
        setErrorMessage(ev.error)
      }
    })
    return () => {
      unsub?.()
    }
  }, [bridge, open])

  const handleExportBackup = async () => {
    if (!bridge?.factoryReset || !backupAck || exporting || running) return
    setExporting(true)
    try {
      const accountIds = new Set<string>(["local::offline"])
      if (activeAccount?.accountId) accountIds.add(activeAccount.accountId)
      const allLists = await Promise.all(
        [...accountIds].map((id) => vault.listAssistantConversations(id).catch(() => []))
      )
      const conversations = allLists.flat().sort((a, b) => b.updatedAt - a.updatedAt)
      const payload = buildFactoryResetBackupPayload({
        preferences,
        deviceProjectsMap,
        conversations,
      })
      const res = await bridge.factoryReset.exportBackup(payload)
      if (!res.canceled && res.filePath) {
        setExportedPath(res.filePath)
        toast.success(t("desktop.factoryResetBackupSaved", { path: res.filePath }))
      }
    } catch (err) {
      toast.error(
        t("desktop.factoryResetBackupFailed", {
          error: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setExporting(false)
    }
  }

  const handleExecuteReset = async () => {
    if (!bridge?.factoryReset || !canSubmit) return
    setRunning(true)
    setErrorMessage(null)
    setProgress({ step: "stopping_services", percent: 5, status: "running" })
    try {
      // Close renderer-side tunnels cleanly before main process stops the Connector.
      await tunnelManager?.closeAll().catch(() => undefined)
      const res = await bridge.factoryReset.execute()
      if (!res.ok) {
        setErrorMessage(res.error ?? "Factory reset failed")
        setRunning(false)
      }
      // When ok === true, main process reloads mainWindow cleanly into first-launch onboarding.
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setRunning(false)
    }
  }

  const activeStepIndex = progress
    ? RESET_STEPS.findIndex((s) => s.id === progress.step)
    : -1

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (running) return
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent
        showCloseButton={!running}
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        {running ? (
          <div className="space-y-4 p-6">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <LoaderCircleIcon className="size-4 animate-spin text-destructive" />
                {t("desktop.factoryResetRunningTitle")}
              </DialogTitle>
              <DialogDescription>{t("desktop.factoryResetRunningDesc")}</DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <Progress value={progress?.percent ?? 5} />
              <ul className="space-y-2.5 text-sm">
                {RESET_STEPS.map((step, index) => {
                  const isDone =
                    progress?.status === "done" || (activeStepIndex > index && activeStepIndex >= 0)
                  const isCurrent = activeStepIndex === index && progress?.status !== "done"
                  return (
                    <li
                      key={step.id}
                      className={cn(
                        "flex items-center gap-2.5 text-xs",
                        isDone
                          ? "text-foreground"
                          : isCurrent
                            ? "font-medium text-foreground"
                            : "text-muted-foreground"
                      )}
                    >
                      {isDone ? (
                        <CheckCircle2Icon className="size-4 shrink-0 text-success" />
                      ) : isCurrent ? (
                        <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-primary" />
                      ) : (
                        <CircleIcon className="size-4 shrink-0 text-muted-foreground/50" />
                      )}
                      <span>{t(step.label)}</span>
                    </li>
                  )
                })}
              </ul>
            </div>
          </div>
        ) : (
          <>
            <DialogHeader className="shrink-0 px-6 pt-6 pb-4 pr-12">
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangleIcon className="size-4 shrink-0" />
                {t("desktop.factoryResetTitle")}
              </DialogTitle>
              <DialogDescription>{t("desktop.factoryResetDesc")}</DialogDescription>
            </DialogHeader>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-6 py-1">
              {errorMessage && (
                <div className="rounded-2xl bg-destructive/10 p-3.5 text-xs text-destructive">
                  <p className="font-medium">{t("desktop.factoryResetFailedTitle")}</p>
                  <p className="mt-1 break-words opacity-90">{errorMessage}</p>
                  <p className="mt-1 text-muted-foreground">{t("desktop.factoryResetFailedHint")}</p>
                </div>
              )}

              {/* What will be permanently deleted */}
              <div className="rounded-2xl bg-destructive/8 p-4">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-destructive">
                  <Trash2Icon className="size-3.5 shrink-0" />
                  {t("desktop.factoryResetWillDeleteTitle")}
                </p>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-foreground/90">
                  <li>{t("desktop.factoryResetDeleteAuth")}</li>
                  <li>{t("desktop.factoryResetDeleteKeys")}</li>
                  <li>{t("desktop.factoryResetDeleteLocalData")}</li>
                  <li>{t("desktop.factoryResetDeleteUi")}</li>
                </ul>
              </div>

              {/* What will be preserved */}
              <div className="rounded-2xl bg-card p-4">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ShieldCheckIcon className="size-3.5 shrink-0 text-success" />
                  {t("desktop.factoryResetWillKeepTitle")}
                </p>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                  <li>{t("desktop.factoryResetKeepClis")}</li>
                  <li>{t("desktop.factoryResetKeepProjects")}</li>
                  <li>{t("desktop.factoryResetKeepCloud")}</li>
                  <li>{t("desktop.factoryResetKeepApp")}</li>
                </ul>
              </div>

              {/* Optional non-secret backup export (collapsed by default to keep confirmation within viewport) */}
              <details className="aa-disclosure group rounded-2xl bg-card px-4 py-3">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-foreground select-none [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90"
                  />
                  <span>{t("desktop.factoryResetBackupTitle")}</span>
                </summary>
                <div className="mt-2.5 space-y-3 border-t border-border/60 pt-3">
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("desktop.factoryResetBackupDesc")}
                  </p>
                  <div className="flex items-start gap-2.5">
                    <Checkbox
                      id={riskCheckboxId}
                      checked={backupAck}
                      onCheckedChange={(checked) => setBackupAck(checked === true)}
                      className="mt-0.5"
                    />
                    <Label
                      htmlFor={riskCheckboxId}
                      className="cursor-pointer text-xs leading-relaxed font-normal text-foreground/90"
                    >
                      {t("desktop.factoryResetBackupRiskAck")}
                    </Label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!backupAck || exporting}
                      onClick={() => void handleExportBackup()}
                    >
                      {exporting ? (
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                      ) : (
                        <DownloadIcon className="size-3.5" />
                      )}
                      {exporting
                        ? t("desktop.factoryResetBackupExporting")
                        : t("desktop.factoryResetBackupButton")}
                    </Button>
                    {exportedPath && (
                      <span className="truncate font-mono text-xs text-success">
                        {exportedPath}
                      </span>
                    )}
                  </div>
                </div>
              </details>

              {/* Secondary confirmation phrase */}
              <div className="space-y-2 pt-1 pb-2">
                <Label htmlFor={confirmInputId} className="text-xs font-medium text-foreground">
                  {t("desktop.factoryResetConfirmPrompt", { phrase: expectedPhrase })}
                </Label>
                <Input
                  id={confirmInputId}
                  value={phrase}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={expectedPhrase}
                  onChange={(e) => setPhrase(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e) && canSubmit) {
                      e.preventDefault()
                      void handleExecuteReset()
                    }
                  }}
                />
              </div>
            </div>

            <DialogFooter className="shrink-0 border-t border-border/60 px-6 py-4">
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={exporting}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={!canSubmit}
                onClick={() => void handleExecuteReset()}
              >
                {t("desktop.factoryResetConfirmButton")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
