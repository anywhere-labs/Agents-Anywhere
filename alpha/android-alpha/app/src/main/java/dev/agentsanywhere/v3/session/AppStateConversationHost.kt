package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.exportSessionContext
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement

/** Production [ConversationRuntimeHost] adapter backed by [AppState]. */
internal class AppStateConversationRuntimeHost(
    private val state: AppState,
) : ConversationRuntimeHost {
    override fun appScope(): Scope = state.appScope
    override fun accountScope(): Scope = state.accountScope
    override val conversationSyncService: ConversationSyncDomain
        get() = state.appScope.get(DomainKeys.conversationSync) ?: state.conversationSyncService
    override val isDebugBuild: Boolean get() = BuildConfig.DEBUG
    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val destination: PrimaryDestination get() = state.destination
    override val normalDowngradeBlockedMsg: String get() = AppState.NORMAL_DOWNGRADE_BLOCKED_MSG

    override var activeSession: AapSession?
        get() = state.activeSession
        set(value) { state.activeSession = value }
    override var activeLoadState: AapLoadState?
        get() = state.activeLoadState
        set(value) { state.activeLoadState = value }
    override var activeInteractions: List<AapInteraction>
        get() = state.activeInteractions
        set(value) { state.activeInteractions = value }
    override var activeQueued: List<AapQueuedMessage>
        get() = state.activeQueued
        set(value) { state.activeQueued = value }
    override var activeSlots: List<AapSlotSummary>
        get() = state.activeSlots
        set(value) { state.activeSlots = value }
    override var activeSnapshotRaw: JsonElement?
        get() = state.activeSnapshotRaw
        set(value) { state.activeSnapshotRaw = value }
    override var activeToolItems: Map<String, JsonElement>
        get() = state.activeToolItems
        set(value) { state.activeToolItems = value }
    override var activeTodoEntries: List<AapChecklistEntry>?
        get() = state.activeTodoEntries
        set(value) { state.activeTodoEntries = value }
    override var activeTodoLoading: Boolean
        get() = state.activeTodoLoading
        set(value) { state.activeTodoLoading = value }
    override var activeTodoError: String?
        get() = state.activeTodoError
        set(value) { state.activeTodoError = value }
    override var activeConversationStale: Boolean
        get() = state.activeConversationStale
        set(value) { state.activeConversationStale = value }
    override var activeConversationSyncPhase: ConversationSyncPhase
        get() = state.activeConversationSyncPhase
        set(value) { state.activeConversationSyncPhase = value }
    override var debugSyncPhaseOverride: ConversationSyncPhase?
        get() = state.debugSyncPhaseOverride
        set(value) { state.debugSyncPhaseOverride = value }
    override var activeConversationErrorBanner: String?
        get() = state.activeConversationErrorBanner
        set(value) { state.activeConversationErrorBanner = value }
    override var activeHasMore: Boolean
        get() = state.activeHasMore
        set(value) { state.activeHasMore = value }
    override var sasPairingSheet: SasPairingUiState?
        get() = state.sasPairingSheet
        set(value) { state.sasPairingSheet = value }

    override fun isDeviceKnownOffline(deviceId: String): Boolean =
        state.devices.firstOrNull { it.id == deviceId }?.let { it.presence != "online" } ?: false

    override fun isDeviceOnlineOrUnknown(deviceId: String): Boolean =
        state.devices.firstOrNull { it.id == deviceId }?.let { it.presence == "online" } ?: true

    override fun resolveDeviceName(deviceId: String): String = state.resolveDeviceName(deviceId)

    override fun recordActiveSessionWatchUpdate(
        deviceId: String,
        previous: AapSession?,
        next: AapSession,
        isSnapshot: Boolean,
    ) {
        state.sessionMetaMutations.recordActiveSessionWatchUpdate(
            deviceId = deviceId,
            previous = previous,
            next = next,
            isSnapshot = isSnapshot,
        )
    }

    override fun seedHistoryReplayNotifications(
        deviceId: String,
        sessionId: String,
        interactionIds: List<String>,
    ) {
        state.watchNotificationTracker.seedFromHistoryReplay(deviceId, sessionId, interactionIds)
    }

    override fun sendToMainWeb(message: NativeToWebMessage) {
        state.webPool.main.send(message)
    }

    override fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        state.syncLiveUpdateFromActive(deviceId, sessionId)
    }

    override suspend fun openSessionWatchStream(deviceId: String, sessionId: String) =
        state.tunnelPool.openAapSessionWatchStream(deviceId, sessionId)

    override suspend fun openSlotWatchStream(deviceId: String, sessionId: String, slotId: String) =
        state.tunnelPool.withAapSessions(deviceId) { it.watchSlotRaw(sessionId, slotId) }

    override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
        state.tunnelPool.invalidate(deviceId, ifMatching = ifMatching)
    }
}

/** Production [ConversationActionHost] adapter backed by [AppState]. */
internal class AppStateConversationActionHost(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
) : ConversationActionHost {
    override fun appScope(): Scope = state.appScope
    override fun accountScope(): Scope = state.accountScope
    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val destination: PrimaryDestination get() = state.destination

    override var activeSession: AapSession?
        get() = state.activeSession
        set(value) { state.activeSession = value }
    override var activeSnapshotRaw: JsonElement?
        get() = state.activeSnapshotRaw
        set(value) { state.activeSnapshotRaw = value }
    override var activeInteractions: List<AapInteraction>
        get() = state.activeInteractions
        set(value) { state.activeInteractions = value }
    override var activeQueued: List<AapQueuedMessage>
        get() = state.activeQueued
        set(value) { state.activeQueued = value }
    override var isSendingMessage: Boolean
        get() = state.isSendingMessage
        set(value) { state.isSendingMessage = value }
    override var isUploadingAttachment: Boolean
        get() = state.isUploadingAttachment
        set(value) { state.isUploadingAttachment = value }
    override var isContinuingWithProvider: Boolean
        get() = state.isContinuingWithProvider
        set(value) { state.isContinuingWithProvider = value }
    override var pendingRecalledDraft: RecalledQueuedDraft?
        get() = state.pendingRecalledDraft
        set(value) { state.pendingRecalledDraft = value }
    override var pendingRestoredDraft: PendingRestoredDraft?
        get() = state.pendingRestoredDraft
        set(value) { state.pendingRestoredDraft = value }
    override var newConversationOpen: Boolean
        get() = state.newConversationOpen
        set(value) { state.newConversationOpen = value }

    override fun isLanDevice(deviceId: String): Boolean = state.isLanDevice(deviceId)
    override fun resolveDeviceName(deviceId: String): String = state.resolveDeviceName(deviceId)
    override fun clearManualInterrupt(deviceId: String, sessionId: String) {
        state.manualInterrupts.clear(deviceId, sessionId)
    }
    override fun markManualInterrupted(deviceId: String, sessionId: String) {
        state.manualInterrupts.markInterrupted(deviceId, sessionId)
    }
    override fun extendSendFollowToBottomIfActive() {
        state.webPool.main.extendSendFollowToBottomIfActive()
    }
    override fun cancelSendFollowToBottom() {
        state.webPool.main.cancelSendFollowToBottom()
    }
    override fun showToast(message: String, tone: String) {
        state.showToast(message, tone)
    }
    override fun recordFeatureUsed(feature: String) {
        if (!state.debugDemoActive) state.telemetry.recordFeatureUsed(feature)
    }
    override fun prependSessionAndPersist(deviceId: String, session: AapSession, previewTitle: String?) {
        val summary = SessionMerge.fromAapSession(deviceId, session)
        state.mergeState = SessionMerge.prependSession(state.mergeState, summary, previewTitle = previewTitle)
        state.scheduleSlicePersist(deviceId)
    }
    override fun openConversation(deviceId: String, sessionId: String) {
        state.openConversation(deviceId, sessionId)
    }
    override fun openNewConversation(deviceId: String?, agentId: String?, cwd: String?) {
        state.openNewConversation(deviceId = deviceId, agentId = agentId, cwd = cwd)
    }

    override suspend fun uploadAttachment(
        input: AttachmentUploadInput,
        deviceId: String,
        sessionId: String?,
        cwd: String?,
        sourceDeviceName: String,
    ): AapContentPart = state.attachmentTransfer.upload(
        input = input,
        deviceId = deviceId,
        sessionId = sessionId,
        cwd = cwd,
        sourceDeviceName = sourceDeviceName,
    ).toAapContentPart()

    override suspend fun createAapSession(
        deviceId: String,
        agent: String?,
        cwd: String?,
        selections: Map<String, AapSelectionUpdate>?,
        initialParts: List<AapContentPart>?,
    ): AapSession = state.tunnelPool.createAapSession(
        deviceId = deviceId,
        agent = agent,
        cwd = cwd,
        selections = selections,
        initialParts = initialParts,
    ).session

    override suspend fun sendAapMessage(
        deviceId: String,
        sessionId: String,
        parts: List<AapContentPart>,
        delivery: String,
    ) {
        state.tunnelPool.sendAapMessage(deviceId = deviceId, sessionId = sessionId, parts = parts, delivery = delivery)
    }

    override suspend fun runAapSessionCommand(
        deviceId: String,
        sessionId: String,
        commandId: String,
        args: String?,
    ) {
        state.tunnelPool.runAapSessionCommand(
            deviceId = deviceId,
            sessionId = sessionId,
            commandId = commandId,
            args = args,
        )
    }

    override suspend fun runAapSessionAction(
        deviceId: String,
        sessionId: String,
        actionId: String,
        input: String?,
    ): JsonElement = state.tunnelPool.runAapSessionAction(
        deviceId = deviceId,
        sessionId = sessionId,
        actionId = actionId,
        input = input,
    )

    override suspend fun forkAapSession(deviceId: String, sessionId: String): AapSession =
        state.tunnelPool.forkAapSession(deviceId = deviceId, sessionId = sessionId)

    override suspend fun interruptAapSession(deviceId: String, sessionId: String) {
        state.tunnelPool.interruptAapSession(deviceId, sessionId)
    }

    override suspend fun interactAapSession(
        deviceId: String,
        sessionId: String,
        interactionId: String,
        actionId: String,
        input: JsonElement?,
    ) {
        state.tunnelPool.interactAapSession(
            deviceId = deviceId,
            sessionId = sessionId,
            interactionId = interactionId,
            actionId = actionId,
            input = input,
        )
    }

    override suspend fun setSelections(
        deviceId: String,
        sessionId: String,
        updates: Map<String, AapSelectionUpdate>,
    ): List<AapSelection> = state.tunnelPool.withAapSessions(deviceId) {
        it.setSelections(sessionId, updates)
    }

    override suspend fun cancelQueued(deviceId: String, sessionId: String, queueId: String) {
        state.tunnelPool.withAapSessions(deviceId) { it.cancelQueued(sessionId, queueId) }
    }

    override suspend fun promoteQueued(deviceId: String, sessionId: String, queueId: String, mode: String) {
        state.tunnelPool.promoteQueuedAapMessage(deviceId, sessionId, queueId, mode)
    }

    override suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult = state.tunnelPool.exportSessionContext(
        deviceId = deviceId,
        sessionId = sessionId,
        maxTurns = maxTurns,
        filters = filters,
    )

    override suspend fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String): Boolean {
        val file = withContext(ioDispatcher) {
            FileIntentLauncher.writePreviewFile(
                state.app,
                artifact.fileName,
                artifact.content.toByteArray(Charsets.UTF_8),
            )
        }
        return FileIntentLauncher.shareFile(state.app, file, mimeType)
    }
}
