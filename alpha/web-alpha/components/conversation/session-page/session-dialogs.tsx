"use client"

/**
 * Modal dialogs owned by the session workspace page:
 * - `SessionDetailsDialog`: metadata summary (id, device, agent, directory, branch, state, message count, created)
 * - `SessionRewindDialog`: rewind / regenerate confirmation with optional workspace-file restore toggle
 * - `SessionAuxiliaryDialogs`: composed overlay cluster (details, rewind, device file picker, pairing, loopback)
 */
import type { DraftAttachments } from "@/components/conversation/attachments"
import { RemoteLoopbackDialog, type useRemoteLoopbackLink } from "@/components/conversation/remote-loopback-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DeviceFilePickerDialog } from "@/components/workbench/device-file-picker"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { openExternalUrl } from "@/lib/platform/desktop"
import { isDesktopLocalTarget } from "@/lib/platform/local-file-actions"
import type { TimelineStore } from "@/lib/timeline/store"
import type { Control, DeviceRecord, Session, SessionSummary } from "@/lib/types/v3"
import type { TunnelDevice } from "@/lib/workbench/device-info"
import { tildePath } from "@/lib/workbench/tree"

import { DetailsMessageCount } from "./timeline-selectors"
import type { RewindTargetState } from "./types"

export interface SessionDetailsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  deviceId: string
  device: DeviceRecord | null
  tunnelManager: DeviceTunnelManager | null
  isLocalDevice: (deviceId: string) => boolean
  agentName: string
  cwd?: string
  session: Session | null
  controlState?: Control["state"]
  summaryState?: SessionSummary["state"]
  store: TimelineStore
}

export function SessionDetailsDialog({
  open,
  onOpenChange,
  sessionId,
  deviceId,
  device,
  tunnelManager,
  isLocalDevice,
  agentName,
  cwd,
  session,
  controlState,
  summaryState,
  store,
}: SessionDetailsDialogProps) {
  const { t, locale } = useI18n()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("conv.details")}</DialogTitle>
        </DialogHeader>
        <dl className="divide-y divide-border text-sm">
          {[
            [t("conv.id"), sessionId, true],
            [t("newConv.device"), device?.name ?? deviceId, false],
            [t("newConv.agent"), agentName, false],
            [
              t("conv.directory"),
              cwd ? (
                <span key="cwd-row" className="inline-flex max-w-full items-center justify-end gap-1">
                  <span className="min-w-0 break-all">{tildePath(cwd)}</span>
                  {isDesktopLocalTarget({ device, deviceId, tunnelManager, isLocalDevice }) && (
                    <LocalFolderOpenButton path={cwd} className="shrink-0" />
                  )}
                </span>
              ) : (
                "—"
              ),
              true,
            ],
            [t("conv.branch"), session?.branch ?? "—", true],
            [t("conv.state"), controlState ?? summaryState ?? "—", false],
            [
              t("conv.messages"),
              <DetailsMessageCount key="msg-count" store={store} sessionCount={session?.message_count} />,
              false,
            ],
            [
              t("conv.created"),
              session?.created_at
                ? new Date(session.created_at).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US")
                : "—",
              false,
            ],
          ].map(([label, value, mono]) => (
            <div key={String(label)} className="flex items-start justify-between gap-4 py-2.5">
              <dt className="shrink-0 text-muted-foreground">{label}</dt>
              <dd className={mono ? "min-w-0 font-mono text-xs break-all text-foreground" : "text-right text-foreground"}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}

export interface SessionRewindDialogProps {
  target: RewindTargetState | null
  onClose: () => void
  onToggleRestoreFiles: (checked: boolean) => void
  onConfirm: (target: { id: string; content?: string }, mode: "conversation" | "both") => void
}

export function SessionRewindDialog({
  target,
  onClose,
  onToggleRestoreFiles,
  onConfirm,
}: SessionRewindDialogProps) {
  const { t } = useI18n()
  const rewindFiles = Boolean(target?.restoreFiles)

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{target?.content ? t("conv.regenerateTitle") : t("conv.rewindTitle")}</DialogTitle>
          <DialogDescription>
            {target?.content ? t("conv.regenerateDesc") : t("conv.rewindDesc")}
          </DialogDescription>
        </DialogHeader>
        {target?.filesRestorable && (
          <label className="flex items-start gap-2.5 rounded-2xl bg-card px-3.5 py-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={rewindFiles}
              onChange={(e) => onToggleRestoreFiles(e.target.checked)}
              className="mt-1 size-4 accent-foreground"
            />
            <span className="min-w-0 space-y-0.5">
              <span className="block font-medium text-foreground">{t("aap.rewindFilesOption")}</span>
              <span className="block text-xs text-muted-foreground">{t("aap.rewindFilesHint")}</span>
            </span>
          </label>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant={target?.content ? "default" : "destructive"}
            onClick={() => {
              const current = target
              const mode = current?.filesRestorable && rewindFiles ? "both" : "conversation"
              onClose()
              if (current) onConfirm(current, mode)
            }}
          >
            {target?.content ? t("conv.regenerate") : t("conv.rewind")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface SessionAuxiliaryDialogsProps {
  sessionId: string
  deviceId: string
  device: DeviceRecord | null
  tunnelDevice: TunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  isLocalDevice: (deviceId: string) => boolean
  agentName: string
  cwd?: string
  serverUrl?: string
  session: Session | null
  controlState?: Control["state"]
  summaryState?: SessionSummary["state"]
  store: TimelineStore
  drafts: DraftAttachments
  detailsOpen: boolean
  onDetailsOpenChange: (open: boolean) => void
  rewindTarget: RewindTargetState | null
  onRewindTargetChange: (
    next: RewindTargetState | null | ((prev: RewindTargetState | null) => RewindTargetState | null)
  ) => void
  onConfirmRewind: (target: { id: string; content?: string }, mode: "conversation" | "both") => void
  deviceFileOpen: boolean
  onDeviceFileOpenChange: (open: boolean) => void
  pairOpen: boolean
  onPairOpenChange: (open: boolean) => void
  onPairClosed: () => void
  remoteLoopback: ReturnType<typeof useRemoteLoopbackLink>
}

/** Secondary modal dialogs owned by the session page (details, rewind, file picker, pairing, loopback). */
export function SessionAuxiliaryDialogs({
  sessionId,
  deviceId,
  device,
  tunnelDevice,
  tunnelManager,
  isLocalDevice,
  agentName,
  cwd,
  serverUrl,
  session,
  controlState,
  summaryState,
  store,
  drafts,
  detailsOpen,
  onDetailsOpenChange,
  rewindTarget,
  onRewindTargetChange,
  onConfirmRewind,
  deviceFileOpen,
  onDeviceFileOpenChange,
  pairOpen,
  onPairOpenChange,
  onPairClosed,
  remoteLoopback,
}: SessionAuxiliaryDialogsProps) {
  return (
    <>
      <SessionDetailsDialog
        open={detailsOpen}
        onOpenChange={onDetailsOpenChange}
        sessionId={sessionId}
        deviceId={deviceId}
        device={device}
        tunnelManager={tunnelManager}
        isLocalDevice={isLocalDevice}
        agentName={agentName}
        cwd={cwd}
        session={session}
        controlState={controlState}
        summaryState={summaryState}
        store={store}
      />

      <SessionRewindDialog
        target={rewindTarget}
        onClose={() => onRewindTargetChange(null)}
        onToggleRestoreFiles={(checked) =>
          onRewindTargetChange((prev) => (prev ? { ...prev, restoreFiles: checked } : prev))
        }
        onConfirm={onConfirmRewind}
      />

      <DeviceFilePickerDialog
        open={deviceFileOpen}
        onOpenChange={onDeviceFileOpenChange}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        deviceName={device?.name ?? deviceId}
        start={cwd}
        onPick={(file) => drafts.addFileRef(file.path, file.name, file.size)}
      />

      <PairDeviceDialog
        open={pairOpen}
        onOpenChange={(open) => {
          onPairOpenChange(open)
          if (!open) onPairClosed()
        }}
        deviceNameHint={device?.name}
        deviceId={device?.id}
      />

      <RemoteLoopbackDialog
        target={remoteLoopback.pending}
        deviceName={device?.name ?? deviceId}
        serverUrl={serverUrl}
        opensInSideBrowser
        onOpenChange={(open) => {
          if (!open) remoteLoopback.setPending(null)
        }}
        onStartForward={remoteLoopback.startForward}
        onOpenOriginal={openExternalUrl}
      />
    </>
  )
}
