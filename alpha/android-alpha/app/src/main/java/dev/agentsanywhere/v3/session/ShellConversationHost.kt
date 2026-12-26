package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.AppShellAssembly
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
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement

/** Production [ConversationRuntimeHost] adapter backed by [AppShellAssembly]. */
internal class ShellConversationRuntimeHost(
    private val assembly: AppShellAssembly,
) : ConversationRuntimeHost {
    override fun appScope(): Scope = assembly.kernel.appScope
    override fun accountScope(): Scope = assembly.kernel.accountScope
    override val conversationSyncService: ConversationSyncDomain
        get() = assembly.kernel.appScope.get(DomainKeys.conversationSync) ?: assembly.kernel.conversationSync
    override val isDebugBuild: Boolean get() = BuildConfig.DEBUG
    override val debugDemoActive: Boolean get() = assembly.workspace.debugDemoActive
    override val destination: PrimaryDestination get() = assembly.navigation.destination
    override val normalDowngradeBlockedMsg: String get() = DeviceTopologyCoordinator.NORMAL_DOWNGRADE_BLOCKED_MSG

    override var activeSession: AapSession?
        get() = assembly.conversation.activeSession
        set(value) { assembly.conversation.activeSession = value }
    override var activeLoadState: AapLoadState?
        get() = assembly.conversation.activeLoadState
        set(value) { assembly.conversation.activeLoadState = value }
    override var activeInteractions: List<AapInteraction>
        get() = assembly.conversation.activeInteractions
        set(value) { assembly.conversation.activeInteractions = value }
    override var activeQueued: List<AapQueuedMessage>
        get() = assembly.conversation.activeQueued
        set(value) { assembly.conversation.activeQueued = value }
    override var activeSlots: List<AapSlotSummary>
        get() = assembly.conversation.activeSlots
        set(value) { assembly.conversation.activeSlots = value }
    override var activeSnapshotRaw: JsonElement?
        get() = assembly.conversation.activeSnapshotRaw
        set(value) { assembly.conversation.activeSnapshotRaw = value }
    override var activeToolItems: Map<String, JsonElement>
        get() = assembly.conversation.activeToolItems
        set(value) { assembly.conversation.activeToolItems = value }
    override var activeTodoEntries: List<AapChecklistEntry>?
        get() = assembly.conversation.activeTodoEntries
        set(value) { assembly.conversation.activeTodoEntries = value }
    override var activeTodoLoading: Boolean
        get() = assembly.conversation.activeTodoLoading
        set(value) { assembly.conversation.activeTodoLoading = value }
    override var activeTodoError: String?
        get() = assembly.conversation.activeTodoError
        set(value) { assembly.conversation.activeTodoError = value }
    override var activeConversationStale: Boolean
        get() = assembly.conversation.activeConversationStale
        set(value) { assembly.conversation.activeConversationStale = value }
    override var activeConversationSyncPhase: ConversationSyncPhase
        get() = assembly.conversation.activeConversationSyncPhase
        set(value) { assembly.conversation.activeConversationSyncPhase = value }
    override var debugSyncPhaseOverride: ConversationSyncPhase?
        get() = assembly.conversation.debugSyncPhaseOverride
        set(value) { assembly.conversation.debugSyncPhaseOverride = value }
    override var activeConversationErrorBanner: String?
        get() = assembly.conversation.activeConversationErrorBanner
        set(value) { assembly.conversation.activeConversationErrorBanner = value }
    override var activeHasMore: Boolean
        get() = assembly.conversation.activeHasMore
        set(value) { assembly.conversation.activeHasMore = value }
    override var sasPairingSheet: SasPairingUiState?
        get() = assembly.navigation.sasPairingSheet
        set(value) { assembly.navigation.sasPairingSheet = value }

    override fun isDeviceKnownOffline(deviceId: String): Boolean =
        assembly.workspace.devices.firstOrNull { it.id == deviceId }?.let { it.presence != "online" } ?: false

    override fun isDeviceOnlineOrUnknown(deviceId: String): Boolean =
        assembly.workspace.devices.firstOrNull { it.id == deviceId }?.let { it.presence == "online" } ?: true

    override fun resolveDeviceName(deviceId: String): String = assembly.deviceTopology.resolveDeviceName(deviceId)

    override fun recordActiveSessionWatchUpdate(
        deviceId: String,
        previous: AapSession?,
        next: AapSession,
        isSnapshot: Boolean,
    ) {
        assembly.kernel.workspaceSyncEngine.recordActiveSessionWatchUpdate(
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
        assembly.kernel.notificationEngine.watchNotificationTracker.seedFromHistoryReplay(
            deviceId,
            sessionId,
            interactionIds,
        )
    }

    override fun sendToMainWeb(message: NativeToWebMessage) {
        assembly.webPool.main.send(message)
    }

    override fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        assembly.conversation.syncLiveUpdateFromActive(deviceId, sessionId)
    }

    override suspend fun openSessionWatchStream(deviceId: String, sessionId: String) =
        assembly.kernel.tunnels.openAapSessionWatchStream(deviceId, sessionId)

    override suspend fun openSlotWatchStream(deviceId: String, sessionId: String, slotId: String) =
        assembly.kernel.tunnels.withAapSessions(deviceId) { it.watchSlotRaw(sessionId, slotId) }

    override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
        assembly.kernel.tunnels.invalidate(deviceId, ifMatching = ifMatching)
    }
}

/** Production [ConversationActionHost] adapter backed by [AppShellAssembly]. */
internal class ShellConversationActionHost(
    private val assembly: AppShellAssembly,
    private val ioDispatcher: CoroutineDispatcher,
) : ConversationActionHost {
    override fun appScope(): Scope = assembly.kernel.appScope
    override fun accountScope(): Scope = assembly.kernel.accountScope
    override val debugDemoActive: Boolean get() = assembly.workspace.debugDemoActive
    override val destination: PrimaryDestination get() = assembly.navigation.destination

    override var activeSession: AapSession?
        get() = assembly.conversation.activeSession
        set(value) { assembly.conversation.activeSession = value }
    override var activeSnapshotRaw: JsonElement?
        get() = assembly.conversation.activeSnapshotRaw
        set(value) { assembly.conversation.activeSnapshotRaw = value }
    override var activeInteractions: List<AapInteraction>
        get() = assembly.conversation.activeInteractions
        set(value) { assembly.conversation.activeInteractions = value }
    override var activeQueued: List<AapQueuedMessage>
        get() = assembly.conversation.activeQueued
        set(value) { assembly.conversation.activeQueued = value }
    override var isSendingMessage: Boolean
        get() = assembly.conversation.isSendingMessage
        set(value) { assembly.conversation.isSendingMessage = value }
    override var isUploadingAttachment: Boolean
        get() = assembly.conversation.isUploadingAttachment
        set(value) { assembly.conversation.isUploadingAttachment = value }
    override var isContinuingWithProvider: Boolean
        get() = assembly.conversation.isContinuingWithProvider
        set(value) { assembly.conversation.isContinuingWithProvider = value }
    override var pendingRecalledDraft: RecalledQueuedDraft?
        get() = assembly.conversation.pendingRecalledDraft
        set(value) { assembly.conversation.pendingRecalledDraft = value }
    override var pendingRestoredDraft: PendingRestoredDraft?
        get() = assembly.conversation.pendingRestoredDraft
        set(value) { assembly.conversation.pendingRestoredDraft = value }
    override var newConversationOpen: Boolean
        get() = assembly.navigation.newConversationOpen
        set(value) { assembly.navigation.newConversationOpen = value }

    override fun isLanDevice(deviceId: String): Boolean = assembly.workspace.isLanDevice(deviceId)
    override fun resolveDeviceName(deviceId: String): String = assembly.deviceTopology.resolveDeviceName(deviceId)
    override fun clearManualInterrupt(deviceId: String, sessionId: String) {
        assembly.kernel.notificationEngine.manualInterrupts.clear(deviceId, sessionId)
    }
    override fun markManualInterrupted(deviceId: String, sessionId: String) {
        assembly.kernel.notificationEngine.manualInterrupts.markInterrupted(deviceId, sessionId)
    }
    override fun extendSendFollowToBottomIfActive() {
        assembly.webPool.main.extendSendFollowToBottomIfActive()
    }
    override fun cancelSendFollowToBottom() {
        assembly.webPool.main.cancelSendFollowToBottom()
    }
    override fun showToast(message: String, tone: String) {
        assembly.navigation.showToast(message, tone)
    }
    override fun recordFeatureUsed(feature: String) {
        if (!assembly.workspace.debugDemoActive) assembly.telemetry.recordFeatureUsed(feature)
    }
    override fun prependSessionAndPersist(deviceId: String, session: AapSession, previewTitle: String?) {
        assembly.kernel.workspaceSyncEngine.prependSession(deviceId, session, previewTitle = previewTitle)
    }
    override fun openConversation(deviceId: String, sessionId: String) {
        assembly.navigation.openConversation(deviceId, sessionId)
    }
    override fun openNewConversation(deviceId: String?, agentId: String?, cwd: String?) {
        assembly.navigation.openNewConversation(deviceId = deviceId, agentId = agentId, cwd = cwd)
    }

    override suspend fun uploadAttachment(
        input: AttachmentUploadInput,
        deviceId: String,
        sessionId: String?,
        cwd: String?,
        sourceDeviceName: String,
    ): AapContentPart = assembly.workspace.attachmentTransfer.upload(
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
    ): AapSession = assembly.kernel.tunnels.createAapSession(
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
        assembly.kernel.tunnels.sendAapMessage(deviceId = deviceId, sessionId = sessionId, parts = parts, delivery = delivery)
    }

    override suspend fun runAapSessionCommand(
        deviceId: String,
        sessionId: String,
        commandId: String,
        args: String?,
    ) {
        assembly.kernel.tunnels.runAapSessionCommand(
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
    ): JsonElement = assembly.kernel.tunnels.runAapSessionAction(
        deviceId = deviceId,
        sessionId = sessionId,
        actionId = actionId,
        input = input,
    )

    override suspend fun forkAapSession(deviceId: String, sessionId: String): AapSession =
        assembly.kernel.tunnels.forkAapSession(deviceId = deviceId, sessionId = sessionId)

    override suspend fun interruptAapSession(deviceId: String, sessionId: String) {
        assembly.kernel.tunnels.interruptAapSession(deviceId, sessionId)
    }

    override suspend fun interactAapSession(
        deviceId: String,
        sessionId: String,
        interactionId: String,
        actionId: String,
        input: JsonElement?,
    ) {
        assembly.kernel.tunnels.interactAapSession(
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
    ): List<AapSelection> = assembly.kernel.tunnels.withAapSessions(deviceId) {
        it.setSelections(sessionId, updates)
    }

    override suspend fun cancelQueued(deviceId: String, sessionId: String, queueId: String) {
        assembly.kernel.tunnels.withAapSessions(deviceId) { it.cancelQueued(sessionId, queueId) }
    }

    override suspend fun promoteQueued(deviceId: String, sessionId: String, queueId: String, mode: String) {
        assembly.kernel.tunnels.promoteQueuedAapMessage(deviceId, sessionId, queueId, mode)
    }

    override suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult = assembly.kernel.tunnels.exportSessionContext(
        deviceId = deviceId,
        sessionId = sessionId,
        maxTurns = maxTurns,
        filters = filters,
    )

    override suspend fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String): Boolean {
        val file = withContext(ioDispatcher) {
            FileIntentLauncher.writePreviewFile(
                assembly.app,
                artifact.fileName,
                artifact.content.toByteArray(Charsets.UTF_8),
            )
        }
        return FileIntentLauncher.shareFile(assembly.app, file, mimeType)
    }
}
