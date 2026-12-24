"use client"

/**
 * Floating bottom composer dock for the session workspace page.
 * Switches cleanly between locked-session recovery bars, blocking approval dock + queue tray,
 * and the active `Composer` while preserving `--composer-h` height measurement.
 */
import type * as React from "react"

import type { DraftAttachments } from "@/components/conversation/attachments"
import { Composer, type ComposerCommand, type Delivery } from "@/components/conversation/composer"
import { LockedSessionBar, ProviderLockedSessionBar } from "@/components/conversation/locked-session-bar"
import { QueueRows } from "@/components/conversation/queue-rows"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import type { CommandInvocation, SelectionValue } from "@/lib/aap/web-client"
import type { Control, QueuedMessage, Session } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

import type { SessionInjectState } from "./types"

type ComposerUsageContext = React.ComponentProps<typeof Composer>["usageContext"]

export interface SessionQueueActions {
  onSteer: (q: QueuedMessage) => void
  onRemove: (q: QueuedMessage) => void
  onEdit: (q: QueuedMessage) => void
}

export interface SessionComposerDockProps {
  composerRef: React.RefCallback<HTMLDivElement>
  centered: boolean
  lockedByOtherWriter: boolean
  providerUnavailable: boolean
  agentName: string
  retryingTakeover: boolean
  continuingWithProvider: boolean
  transportReadOnly: boolean
  readOnly: boolean
  running: boolean
  session: Session | null
  control: Control | null
  pending: Control["pending"]
  queued: QueuedMessage[]
  queueActions: SessionQueueActions
  approvalDock: React.ReactNode
  defaultRunningDelivery: "queue" | "steer"
  placeholder: string
  drafts: DraftAttachments
  draftKey: string
  inject: SessionInjectState | null
  commands: ComposerCommand[]
  commandsLoading: boolean
  onRequestCommands?: () => Promise<ComposerCommand[]>
  canAttachImage: boolean
  canAttachFile: boolean
  canQueue: boolean
  canSetSelections: boolean
  canInterrupt: boolean
  onAttachDeviceFile?: () => void
  mentionContext: { deviceId: string; cwd?: string; sessionId: string }
  composerUsageContext: ComposerUsageContext
  composerContext: React.ReactNode
  onConfig: (configId: string, value: SelectionValue) => void
  onSubmit: (text: string, delivery: Delivery, command?: CommandInvocation) => Promise<boolean>
  onStop: () => void
  onRetryTakeover: () => void
  onContinueWithProvider: (providerId: string, providerName: string) => void
}

export function SessionComposerDock({
  composerRef,
  centered,
  lockedByOtherWriter,
  providerUnavailable,
  agentName,
  retryingTakeover,
  continuingWithProvider,
  transportReadOnly,
  readOnly,
  running,
  session,
  control,
  pending,
  queued,
  queueActions,
  approvalDock,
  defaultRunningDelivery,
  placeholder,
  drafts,
  draftKey,
  inject,
  commands,
  commandsLoading,
  onRequestCommands,
  canAttachImage,
  canAttachFile,
  canQueue,
  canSetSelections,
  canInterrupt,
  onAttachDeviceFile,
  mentionContext,
  composerUsageContext,
  composerContext,
  onConfig,
  onSubmit,
  onStop,
  onRetryTakeover,
  onContinueWithProvider,
}: SessionComposerDockProps) {
  const hasBlockingApproval = pending.some((p) => p.blocking !== false)

  const queueTray = (
    <QueueRows
      queued={queued}
      canSteer={(control?.steer ?? "interrupt") !== "none"}
      disabled={readOnly}
      detached={hasBlockingApproval && pending.length > 1}
      {...queueActions}
    />
  )

  return (
    <div
      ref={composerRef}
      className={cn(
        "px-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-6 sm:pb-[max(1rem,env(safe-area-inset-bottom,0px))]",
        // Over the thread, which scrolls under it; the see-through room around the box lets clicks through.
        centered ? "shrink-0" : "pointer-events-none absolute inset-x-0 bottom-0 z-10"
      )}
    >
      {!centered && <ProgressiveBlur direction="bottom" />}
      <div className={cn("relative mx-auto w-full max-w-3xl", !centered && "pointer-events-auto")}>
        {lockedByOtherWriter ? (
          <LockedSessionBar
            agent={agentName || "Agent"}
            checking={retryingTakeover}
            disabled={transportReadOnly}
            onRetry={onRetryTakeover}
          />
        ) : providerUnavailable ? (
          <ProviderLockedSessionBar
            agent={agentName || "Agent"}
            threadProvider={session?.provider_lock?.thread_provider}
            activeProvider={session?.provider_lock?.active_provider}
            availableProviders={session?.provider_lock?.available_providers ?? []}
            continuing={continuingWithProvider}
            disabled={transportReadOnly}
            onContinue={onContinueWithProvider}
          />
        ) : hasBlockingApproval ? (
          <>
            {queueTray}
            {approvalDock}
          </>
        ) : (
          <>
            {approvalDock}
            <Composer
              agent={agentName || "Agent"}
              config={session?.config ?? []}
              configLoading={!session}
              onConfig={onConfig}
              usageContext={composerUsageContext}
              running={running}
              steer={control?.steer ?? "interrupt"}
              defaultRunningDelivery={defaultRunningDelivery}
              disabled={readOnly}
              placeholder={placeholder}
              drafts={drafts}
              draftKey={draftKey}
              inject={inject}
              commands={commands}
              commandsLoading={commandsLoading}
              onRequestCommands={!readOnly ? onRequestCommands : undefined}
              canAttachImage={canAttachImage}
              canAttachFile={canAttachFile}
              canQueue={canQueue}
              canSetSelections={canSetSelections}
              onAttachDeviceFile={!readOnly ? onAttachDeviceFile : undefined}
              mentionContext={mentionContext}
              context={composerContext}
              above={queueTray}
              onSubmit={onSubmit}
              onStop={canInterrupt ? onStop : undefined}
              autoFocus={centered}
            />
          </>
        )}
      </div>
    </div>
  )
}
