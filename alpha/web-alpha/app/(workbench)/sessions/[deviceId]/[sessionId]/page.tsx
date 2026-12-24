"use client"

// A conversation (client-experience-proposal §2.4). Thread in the middle (Effi Cloud's turn rendering; a tool call that
// waits for approval is only marked there), the waiting approvals stacked as cards and the queued messages above the
// input, the composer at the bottom — centred under a greeting while the conversation is empty, as in ChatGPT / Claude.ai — and the side panel
// (files, changes, terminal, plan): beside the thread when there is room for both, over it when there is not, in a
// bottom sheet on phones; it slides in and out and its left edge is dragged to resize it. Files dropped anywhere on the
// conversation are attached.
// Behaviour follows AA v2 web-next mapped to aa.v3.Sessions: watch (snapshot then live), send with
// delivery auto / queue / steer, answer, set_config, stop, rename, fork, compact, delete, unqueue, steer_queued.
import { useRouter } from "next/navigation"
import { useCallback, useMemo, useState } from "react"

import { DropOverlay, useDraftAttachments, useDropZone, useTransferPorts } from "@/components/conversation/attachments"
import { ContextMeter } from "@/components/conversation/context-meter"
import { ConversationHeader } from "@/components/conversation/conversation-header"
import { ConversationSkeleton } from "@/components/conversation/conversation-skeleton"
import { ThreadEnvContext } from "@/components/conversation/env"
import { ExportContextDialog } from "@/components/conversation/export-context-dialog"
import { SessionComposerDock } from "@/components/conversation/session-page/session-composer-dock"
import { SessionAuxiliaryDialogs } from "@/components/conversation/session-page/session-dialogs"
import {
  SessionBlockingErrorState,
  SessionDeviceUnavailable,
  SessionEmptyGreeting,
} from "@/components/conversation/session-page/session-empty-states"
import { SessionStatusCapsule } from "@/components/conversation/session-page/session-status-capsule"
import {
  ConnectedApprovalDock,
  ConnectedSidePanel,
  ConnectedThread,
  SessionOlderHistoryBar,
  useTimelineMeta,
} from "@/components/conversation/session-page/timeline-selectors"
import {
  deriveSessionCapabilities,
  type RewindTargetState,
  type SessionInjectState,
} from "@/components/conversation/session-page/types"
import { useSessionActions } from "@/components/conversation/session-page/use-session-actions"
import { useSessionHistoryScroll } from "@/components/conversation/session-page/use-session-history-scroll"
import { useSessionMessaging } from "@/components/conversation/session-page/use-session-messaging"
import { useSessionSidePanel } from "@/components/conversation/session-page/use-session-side-panel"
import { useSessionThreadEnv } from "@/components/conversation/session-page/use-session-thread-env"
import { useSessionWatch } from "@/components/conversation/session-page/use-session-watch"
import { ConversationFloatingBottomRow } from "@/components/conversation/todo-pill"
import { ScrollRootContext } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { useSidebar } from "@/components/ui/sidebar"
import { Dock } from "@/components/workbench/dock"
import { MobilePanelSheet } from "@/components/workbench/mobile-panel-sheet"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useForegroundWake } from "@/hooks/use-browser-online"
import { useIsMobile } from "@/hooks/use-mobile"
import { isSessionLockedByOtherWriter, isSessionProviderUnavailable } from "@/lib/aap/session-lock"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { useRouteParams } from "@/lib/platform/route-params"
import { useWorkbench } from "@/lib/state/workbench-context"
import { didOlderHistoryAdvance, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { TimelineStore } from "@/lib/timeline/store"
import { isSharedDevice } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { stashContextHandoff } from "@/lib/workbench/context-handoff"
import { useDevice, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { conversationTitle } from "@/lib/workbench/title"
import { agentLabel } from "@/lib/workbench/tree"

export default function SessionWorkspacePage() {
  const params = useRouteParams<{ deviceId: string; sessionId: string }>("/sessions/[deviceId]/[sessionId]")
  const router = useRouter()
  const { t } = useI18n()
  const { state: sidebarState } = useSidebar()
  const isMobile = useIsMobile()
  const { requestNormalFallbackConfirm } = useWorkbenchUi()
  const {
    ready: workbenchReady,
    devicesLoaded,
    meshConnected,
    meshReconnecting,
    meshReconnectAttempt,
    meshError,
    retryMesh,
    activeAccount,
    sessions,
    isLocalDevice,
  } = useWorkbench()

  const deviceId = params.deviceId ?? ""
  const sessionId = params.sessionId ?? ""
  const { device, tunnelDevice, trust, encrypted, info, tunnelManager } = useDevice(deviceId)
  const activeDeviceIds = useMemo(() => (deviceId ? [deviceId] : []), [deviceId])
  const tempContext = useTemporarySessionContext(activeDeviceIds)
  const paired = Boolean(trust)
  const quota = useDriveQuota()
  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId)

  const summary = useMemo(
    () => sessions.find((s) => s.device_id === deviceId && s.id === sessionId) ?? null,
    [sessions, deviceId, sessionId]
  )

  const [store] = useState(() => new TimelineStore())
  const timelineMeta = useTimelineMeta(store)
  useForegroundWake()

  const [pairOpen, setPairOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [exportContextOpen, setExportContextOpen] = useState(false)
  const [deviceFileOpen, setDeviceFileOpen] = useState(false)
  const [inject, setInject] = useState<SessionInjectState | null>(null)
  const [rewindTarget, setRewindTarget] = useState<RewindTargetState | null>(null)
  const [missingCwdNotice, setMissingCwdNotice] = useState<{ sessionId: string; cwd: string } | null>(null)

  const reportMissingCwd = useCallback(
    (path: string) => {
      if (!path) return
      setMissingCwdNotice((prev) => (prev?.sessionId === sessionId && prev.cwd === path ? prev : { sessionId, cwd: path }))
    },
    [sessionId]
  )
  const injectComposerText = useCallback((text: string) => {
    setInject((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])
  const openExportContext = useCallback(() => setExportContextOpen(true), [])
  const handleAttachDeviceFile = useCallback(() => setDeviceFileOpen(true), [])

  const session = timelineMeta.session
  const control = timelineMeta.control
  const agentId = session?.agent || summary?.agent || ""
  const agentName = agentLabel(agentId, info.status?.runtimes)
  const cwd = session?.cwd || summary?.cwd
  const title = conversationTitle(session?.title, summary?.title) || t("wb.untitled")
  const running = control?.state === "running"
  const offline = device?.presence === "offline"
  const lockedByOtherWriter = isSessionLockedByOtherWriter(session?.capabilities)
  const providerUnavailable = isSessionProviderUnavailable(session?.capabilities)
  const pinned = Boolean(summary?.pinned) || prefs.pins.includes(`${deviceId}:${sessionId}`)
  const pending = control?.pending ?? []
  const queued = control?.queued ?? []
  const blockingPendingCount = pending.filter((p) => p.blocking !== false).length
  const hasBlockingApproval = blockingPendingCount > 0
  const historyLoading = control?.load?.state === "loading"
  const noMessages = timelineMeta.noMessages
  const lastAssistantId = timelineMeta.lastAssistantId
  const { canRename, canFork, canRewind, canQueue, canInterrupt, canSetSelections, canAttachImage, canAttachFile, canCompact } =
    deriveSessionCapabilities(session, control)
  const sessionHidden = Boolean(summary?.archived)
  const canHideSession = Boolean(
    tunnelManager && tunnelDevice && !offline && (!encrypted || paired || isLocalDevice(deviceId))
  )

  const watch = useSessionWatch({
    deviceId,
    sessionId,
    paired,
    offline,
    tunnelDevice,
    tunnelManager,
    store,
    onEvent: (ev) => store.applyBatched(ev),
    waitForRetry: (attempt, signal) => sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 30_000), signal),
    summary,
    liveState: control?.state,
    liveTitle: session?.title,
    liveBlockingCount: blockingPendingCount,
    title,
  })

  const transportReadOnly = !device || offline || Boolean(watch.connectError)
  const readOnly = transportReadOnly || lockedByOtherWriter || providerUnavailable

  const {
    setViewportRef,
    getScrollRoot,
    scrollerActionsRef,
    composerRef,
    scrollRestState,
    preFillingFirstScreen,
    loadOlderManual,
    scrollToEnd,
  } = useSessionHistoryScroll({
    deviceId,
    sessionId,
    retryNonce: watch.retryNonce,
    store,
    hasMessages: timelineMeta.hasMessages,
    hasMore: timelineMeta.has_more,
    loadingOlder: timelineMeta.loadingOlder,
    connecting: watch.connecting,
    historyLoading,
    offline,
    hasConnectError: Boolean(watch.connectError),
    tunnelManager,
    tunnelDevice,
    shouldAutoFill: shouldAutoFillOlderHistory,
    didAdvance: didOlderHistoryAdvance,
  })

  const ports = useTransferPorts(tunnelManager, tunnelDevice)
  const drafts = useDraftAttachments({
    ports,
    draftKey: `${deviceId}:${sessionId}`,
    sessionId,
    cwd,
    isLocalDevice: isLocalDevice(deviceId),
    encrypted,
    rpcMaxBytes: info.settings?.max_rpc_file_bytes,
    quota,
  })

  const actions = useSessionActions({
    deviceId,
    sessionId,
    agentName,
    cwd,
    title,
    tunnelManager,
    tunnelDevice,
    store,
    drafts,
    offline,
    transportReadOnly,
    lockedByOtherWriter,
    pinned,
    sessionHidden,
    canHideSession,
    controlState: control?.state,
    summaryState: summary?.state,
    summaryPinned: summary?.pinned,
    liveBlockingCount: blockingPendingCount,
    sessionCommands: session?.commands,
    localPins: prefs.pins,
    setPrefs,
    reportMissingCwd,
    onInjectText: injectComposerText,
    onScrollToEnd: scrollToEnd,
    setConnecting: watch.setConnecting,
    bumpRetryNonce: watch.bumpRetryNonce,
  })

  const messaging = useSessionMessaging({
    deviceId,
    sessionId,
    activeSessionCwd: session?.cwd ?? summary?.cwd,
    activeSessionAgent: session?.agent ?? summary?.agent,
    deviceSortMode: info.settings?.sort_mode,
    tunnelManager,
    tunnelDevice,
    store,
    drafts,
    sessionCommands: session?.commands,
    canCompact,
    canRename,
    canFork,
    canInterrupt,
    running,
    lastAssistantId,
    call: actions.call,
    showError: actions.showError,
    onScrollToEnd: scrollToEnd,
    onInjectText: injectComposerText,
    compact: actions.compact,
    rename: actions.rename,
    forkAt: actions.forkAt,
    handleStop: actions.handleStop,
    localPinIds: prefs.pins,
    tempContext,
    autoReorderSession: prefs.autoReorderSessionOnSend !== false,
    autoReorderProject: prefs.autoReorderProjectOnSend !== false,
  })

  const {
    rowRef,
    rowWidth,
    panelDocked,
    panelCap,
    panelWidthSpec,
    panelOpen,
    panelBindings,
    setPanel,
    handleTogglePanel,
    openBrowserUrlInPanel,
    openPathInPanel,
    openSubagentInPanel,
  } = useSessionSidePanel({
    deviceId,
    sessionId,
    cwd,
    offline,
    isMobile,
    remoteLayout: session?.layout ?? summary?.layout ?? null,
    tunnelManager,
    tunnelDevice,
  })

  const { threadEnv, remoteLoopback } = useSessionThreadEnv({
    deviceId,
    sessionId,
    device,
    tunnelDevice,
    tunnelManager,
    offline,
    session,
    cwd,
    store,
    imageRefreshEpoch: actions.imageRefreshEpoch,
    canFork,
    canRewind,
    lockedByOtherWriter,
    providerUnavailable,
    call: actions.call,
    copy: actions.copy,
    forkAt: actions.forkAt,
    runRewind: actions.runRewind,
    openPathInPanel,
    openSubagentInPanel,
    openBrowserUrlInPanel,
    onInjectFollowup: injectComposerText,
    onRequestRewind: setRewindTarget,
    onOpenExportContext: openExportContext,
  })

  const placeholder = offline
    ? t("composer.placeholderOffline")
    : t("composer.placeholder", { agent: agentName || "Agent" })

  const { rename, handleTogglePin, forkAt, compact, reload, copy, exportJson, handleToggleHide } = actions
  const headerActions = useMemo(
    () => ({
      rename,
      togglePin: handleTogglePin,
      fork: canFork && lastAssistantId ? () => forkAt(lastAssistantId) : undefined,
      compact: () => compact(),
      reload: () => void reload(),
      details: () => setDetailsOpen(true),
      copyId: () => copy(sessionId),
      exportContext: openExportContext,
      exportJson,
      toggleHide: () => void handleToggleHide(),
    }),
    [canFork, compact, copy, exportJson, forkAt, handleToggleHide, handleTogglePin, lastAssistantId, openExportContext, reload, rename, sessionId]
  )

  const runtimeSupportsUsage = Boolean(
    (!device || !isSharedDevice(device)) && info.status?.runtimes.find((r) => r.id === agentId)?.usage
  )
  const composerUsageContext = useMemo(
    () => ({ tunnelManager, device: tunnelDevice, agentId, supported: runtimeSupportsUsage }),
    [agentId, runtimeSupportsUsage, tunnelDevice, tunnelManager]
  )
  const composerContext = useMemo(
    () => (
      <ContextMeter
        usage={control?.usage}
        canCompact={canCompact}
        compactDisabled={readOnly || running}
        onCompact={() => compact()}
      />
    ),
    [canCompact, compact, control?.usage, readOnly, running]
  )

  const panel = (
    <ThreadEnvContext.Provider value={threadEnv}>
      <ConnectedSidePanel
        store={store}
        open={panelOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        deviceName={device?.name ?? deviceId}
        sessionId={sessionId}
        cwd={cwd}
        cwdPending={Boolean(!cwd && watch.connecting)}
        control={control}
        threadEnv={threadEnv}
        detail={prefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}
        {...panelBindings}
        onMissingCwd={reportMissingCwd}
        clearWinTitlebar={!isMobile}
        className="h-full"
      />
    </ThreadEnvContext.Provider>
  )

  const approvalDock = (
    <ConnectedApprovalDock
      store={store}
      pending={pending}
      agent={agentName || "Agent"}
      disabled={readOnly}
      className={hasBlockingApproval ? undefined : "mb-2"}
      onOpenSlot={(slotId) => {
        const slotTitle = control?.slots?.find((s) => s.id === slotId)?.title
        openSubagentInPanel(slotId, slotTitle)
      }}
      onAnswer={async (requestId, optionId, input) => {
        if (!tunnelManager || !tunnelDevice) return
        await actions.call(() =>
          tunnelManager.interactSession(tunnelDevice, {
            session_id: sessionId,
            interaction_id: requestId,
            action_id: optionId,
            ...(input !== undefined ? { input } : {}),
          })
        )
      }}
    />
  )

  // The device reports how far it has got reading history; neither `loading` nor `failed` is an empty conversation.
  const loadState = control?.load?.state ?? "ready"
  const loadError = control?.load?.error
  const loadFailed = loadState === "failed"
  // Nothing said yet: the greeting and the composer sit in the middle; the first message moves the composer down.
  const centered =
    !watch.connecting &&
    Boolean(tunnelManager) &&
    noMessages &&
    loadState === "ready" &&
    !offline &&
    !watch.connectError &&
    !lockedByOtherWriter &&
    !providerUnavailable &&
    !timelineMeta.has_more
  const hasBlockingError =
    watch.connectError?.code === "e2e_not_paired" ||
    watch.connectError?.code === "tunnel_revoked" ||
    Boolean(watch.connectError && !timelineMeta.hasMessages) ||
    (!watch.connecting && loadFailed && noMessages)
  const canNormalFallback = Boolean(device?.mode_hint === "normal" && trust)
  const drop = useDropZone((files) => drafts.add(files), !readOnly)

  if (!device && workbenchReady) {
    return (
      <SessionDeviceUnavailable
        devicesLoaded={devicesLoaded}
        meshError={meshError}
        isMobile={isMobile}
        sidebarCollapsed={sidebarState === "collapsed"}
        onRetryMesh={retryMesh}
        onBackToWorkbench={() => router.push("/")}
      />
    )
  }

  return (
    <>
      <div ref={rowRef} className="relative flex min-h-0 flex-1 overflow-hidden">
        <MessageScrollerProvider actionsRef={scrollerActionsRef}>
          <div
            data-soft-edge-scroll-scope=""
            className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            {...drop.handlers}
          >
            <DropOverlay show={drop.over} />

            {hasBlockingError ? (
              <SessionBlockingErrorState
                connectError={watch.connectError}
                hasMessages={timelineMeta.hasMessages}
                noMessages={noMessages}
                connecting={watch.connecting}
                loadFailed={loadFailed}
                loadError={loadError}
                canNormalFallback={canNormalFallback}
                onOpenPair={() => setPairOpen(true)}
                onNormalFallback={() => {
                  if (device) requestNormalFallbackConfirm(device.id)
                }}
                onRefresh={watch.bumpRetryNonce}
              />
            ) : (
              <>
                {centered ? (
                  <SessionEmptyGreeting
                    key="greeting"
                    agentName={agentName}
                    cwd={cwd}
                    deviceName={device?.name ?? deviceId}
                  />
                ) : (
                  <ScrollRootContext.Provider key="thread" value={getScrollRoot}>
                    <ThreadEnvContext.Provider value={threadEnv}>
                      <MessageScroller key={`${deviceId}:${sessionId}`} className="relative min-h-0 flex-1">
                        {preFillingFirstScreen && (
                          <div
                            aria-hidden="false"
                            className="absolute inset-0 z-10 overflow-hidden bg-background px-4 pt-[calc(4.5rem+env(safe-area-inset-top,0px))] sm:px-6"
                          >
                            <ConversationSkeleton />
                          </div>
                        )}
                        <MessageScrollerViewport
                          ref={setViewportRef}
                          data-soft-edge-scroller=""
                          className={cn(
                            "scroll-pt-[calc(4.5rem+env(safe-area-inset-top,0px))] px-4 pt-[calc(4.5rem+env(safe-area-inset-top,0px))] sm:px-6",
                            preFillingFirstScreen && "pointer-events-none opacity-0"
                          )}
                        >
                          <MessageScrollerContent className="mx-auto w-full max-w-3xl pb-[calc(var(--composer-h,0px)+4.5rem)]">
                            {timelineMeta.has_more && !noMessages && (
                              <SessionOlderHistoryBar
                                scrollRestState={scrollRestState}
                                loadingOlder={timelineMeta.loadingOlder}
                                onLoadOlder={loadOlderManual}
                              />
                            )}
                            {(watch.connecting && noMessages) || (noMessages && loadState === "loading") ? (
                              <ConversationSkeleton />
                            ) : noMessages ? (
                              <p className="py-24 text-center text-sm text-muted-foreground">
                                {offline
                                  ? t("conv.offlineEmpty")
                                  : lockedByOtherWriter || providerUnavailable
                                    ? t("conv.lockedEmpty")
                                    : t("common.loading")}
                              </p>
                            ) : (
                              <ConnectedThread store={store} detail={prefs.detail ?? DEFAULT_CHAT_DETAIL} />
                            )}
                          </MessageScrollerContent>
                        </MessageScrollerViewport>
                        <ConversationFloatingBottomRow
                          key={`${deviceId}:${sessionId}`}
                          slots={control?.slots}
                          sessionRunning={running}
                          tunnelManager={tunnelManager}
                          device={tunnelDevice}
                          sessionId={sessionId}
                          scrollButton={<MessageScrollerButton direction="end" inline />}
                        />
                      </MessageScroller>
                    </ThreadEnvContext.Provider>
                  </ScrollRootContext.Provider>
                )}

                <SessionComposerDock
                  key="composer"
                  composerRef={composerRef}
                  centered={centered}
                  lockedByOtherWriter={lockedByOtherWriter}
                  providerUnavailable={providerUnavailable}
                  agentName={agentName}
                  retryingTakeover={actions.retryingTakeover}
                  continuingWithProvider={actions.continuingWithProvider}
                  transportReadOnly={transportReadOnly}
                  readOnly={readOnly}
                  running={running}
                  session={session}
                  control={control}
                  pending={pending}
                  queued={queued}
                  queueActions={messaging.queueActions}
                  approvalDock={approvalDock}
                  defaultRunningDelivery={prefs.sendWhileRunning ?? "queue"}
                  placeholder={placeholder}
                  drafts={drafts}
                  draftKey={`${deviceId}:${sessionId}`}
                  inject={inject}
                  commands={messaging.commands}
                  commandsLoading={messaging.commandsLoading}
                  onRequestCommands={messaging.requestCommands}
                  canAttachImage={canAttachImage}
                  canAttachFile={canAttachFile}
                  canQueue={canQueue}
                  canSetSelections={canSetSelections}
                  canInterrupt={canInterrupt}
                  onAttachDeviceFile={handleAttachDeviceFile}
                  mentionContext={{ deviceId, cwd, sessionId }}
                  composerUsageContext={composerUsageContext}
                  composerContext={composerContext}
                  onConfig={actions.handleConfig}
                  onSubmit={messaging.handleSubmit}
                  onStop={actions.handleStop}
                  onRetryTakeover={() => void actions.pollLockedSession(true)}
                  onContinueWithProvider={(providerId, providerName) =>
                    void actions.continueWithProvider(providerId, providerName)
                  }
                />
                {centered && <div key="below" aria-hidden className={cn("min-h-0 flex-[1.3]")} />}
              </>
            )}

            {/* Render the overlaid drag header after MessageScroller so scrolled content never masks -webkit-app-region: drag in Electron. */}
            <ConversationHeader
              title={title}
              deviceId={deviceId}
              deviceName={device?.name}
              agent={agentId || undefined}
              agentName={agentId ? agentName : undefined}
              cwd={cwd}
              state={control?.state ?? summary?.state}
              encrypted={encrypted}
              paired={Boolean(trust || isLocalDevice(deviceId))}
              pinned={pinned}
              hidden={sessionHidden}
              panelOpen={panelOpen}
              onTogglePanel={handleTogglePanel}
              canCompact={canCompact}
              canRename={canRename}
              canHide={canHideSession}
              reloading={actions.reloading || actions.retryingTakeover}
              pendingCount={blockingPendingCount}
              readOnly={readOnly}
              canReload={!transportReadOnly}
              clearWinTitlebar={!(panelOpen && panelDocked && !isMobile)}
              actions={headerActions}
            />

            <SessionStatusCapsule
              hasMessages={!noMessages}
              offline={offline}
              reconnecting={watch.reconnecting}
              reconnectAttempt={watch.reconnectAttempt}
              connectError={watch.connectError}
              meshConnected={meshConnected}
              meshReconnecting={meshReconnecting}
              meshReconnectAttempt={meshReconnectAttempt}
              meshError={meshError}
              canNormalFallback={canNormalFallback}
              loadFailed={loadFailed}
              loadError={loadError}
              missingCwd={missingCwdNotice?.sessionId === sessionId ? missingCwdNotice.cwd : null}
              blockingPendingCount={blockingPendingCount}
              pendingApprovalsLabel={t("statusCapsule.pendingApprovals", { count: blockingPendingCount })}
              onRetry={() => {
                retryMesh()
                watch.bumpRetryNonce()
              }}
              onNormalFallback={() => {
                if (device) requestNormalFallbackConfirm(device.id)
              }}
            />
          </div>
        </MessageScrollerProvider>

        {/* Side panel: beside the thread when both fit, over it when not; a bottom sheet on phones. */}
        {!isMobile && rowWidth > 0 && (
          <Dock
            open={panelOpen}
            spec={panelWidthSpec}
            cap={panelCap}
            overlay={!panelDocked}
            resizeLabel={t("shell.resizePanel")}
            resizeTitle={t("shell.resizeHint")}
          >
            {panel}
          </Dock>
        )}
      </div>

      {isMobile && (
        <MobilePanelSheet
          open={panelOpen}
          onOpenChange={(open) => setPanel(open)}
          title={t("conv.togglePanel")}
        >
          {panel}
        </MobilePanelSheet>
      )}

      <ExportContextDialog
        open={exportContextOpen}
        onOpenChange={setExportContextOpen}
        sessionId={sessionId}
        offline={offline || !tunnelManager || !tunnelDevice}
        onExport={(exportParams, signal) => {
          if (!tunnelManager || !tunnelDevice) {
            return Promise.reject(new Error(t("exportContext.offlineDesc")))
          }
          return tunnelManager.exportSessionContext(tunnelDevice, exportParams, signal)
        }}
        onHandoff={({ file }) => {
          const handoffId = stashContextHandoff({
            file,
            prompt: t("exportContext.handoffPrompt"),
            sourceTitle: title,
            sourceAgent: agentName || agentId || undefined,
            sourceDeviceId: deviceId,
            sourceCwd: cwd || undefined,
          })
          const nextParams = new URLSearchParams()
          if (deviceId) nextParams.set("device", deviceId)
          if (cwd) nextParams.set("cwd", cwd)
          nextParams.set("handoff", handoffId)
          router.push(`/new?${nextParams.toString()}`)
        }}
      />

      <SessionAuxiliaryDialogs
        sessionId={sessionId}
        deviceId={deviceId}
        device={device}
        tunnelDevice={tunnelDevice}
        tunnelManager={tunnelManager}
        isLocalDevice={isLocalDevice}
        agentName={agentName}
        cwd={cwd}
        serverUrl={activeAccount?.serverUrl}
        session={session}
        controlState={control?.state}
        summaryState={summary?.state}
        store={store}
        drafts={drafts}
        detailsOpen={detailsOpen}
        onDetailsOpenChange={setDetailsOpen}
        rewindTarget={rewindTarget}
        onRewindTargetChange={setRewindTarget}
        onConfirmRewind={actions.runRewind}
        deviceFileOpen={deviceFileOpen}
        onDeviceFileOpenChange={setDeviceFileOpen}
        pairOpen={pairOpen}
        onPairOpenChange={setPairOpen}
        onPairClosed={watch.bumpRetryNonce}
        remoteLoopback={remoteLoopback}
      />
    </>
  )
}
