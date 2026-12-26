package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonElement

/**
 * Host contract between [ConversationRuntimeController] and [dev.agentsanywhere.v3.AppShellAssembly].
 * Keeping this narrow interface decoupled from `Application` / `WebViewPool` enables
 * deterministic JVM unit tests for conversation Scope teardown and cross-session isolation.
 */
internal interface ConversationRuntimeHost {
    fun appScope(): Scope
    fun accountScope(): Scope
    val conversationSyncService: ConversationSyncDomain
    val isDebugBuild: Boolean
    val debugDemoActive: Boolean
    val destination: PrimaryDestination
    val normalDowngradeBlockedMsg: String

    var activeSession: AapSession?
    var activeLoadState: AapLoadState?
    var activeInteractions: List<AapInteraction>
    var activeQueued: List<AapQueuedMessage>
    var activeSlots: List<AapSlotSummary>
    var activeSnapshotRaw: JsonElement?
    var activeToolItems: Map<String, JsonElement>
    var activeTodoEntries: List<AapChecklistEntry>?
    var activeTodoLoading: Boolean
    var activeTodoError: String?
    var activeConversationStale: Boolean
    var activeConversationSyncPhase: ConversationSyncPhase
    var debugSyncPhaseOverride: ConversationSyncPhase?
    var activeConversationErrorBanner: String?
    var activeHasMore: Boolean
    var sasPairingSheet: SasPairingUiState?

    fun isDeviceKnownOffline(deviceId: String): Boolean
    fun isDeviceOnlineOrUnknown(deviceId: String): Boolean
    fun resolveDeviceName(deviceId: String): String
    fun recordActiveSessionWatchUpdate(deviceId: String, previous: AapSession?, next: AapSession, isSnapshot: Boolean)
    fun seedHistoryReplayNotifications(deviceId: String, sessionId: String, interactionIds: List<String>)
    fun sendToMainWeb(message: NativeToWebMessage)
    fun syncLiveUpdateFromActive(deviceId: String, sessionId: String)

    suspend fun openSessionWatchStream(deviceId: String, sessionId: String): Pair<String, Flow<AapRawWatchEnvelope>>
    suspend fun openSlotWatchStream(deviceId: String, sessionId: String, slotId: String): Flow<JsonElement>
    suspend fun invalidateTunnel(deviceId: String, ifMatching: String?)
}

/**
 * Host contract for active conversation user mutations ([ConversationActionExecutor]).
 */
internal interface ConversationActionHost {
    fun appScope(): Scope
    fun accountScope(): Scope
    val debugDemoActive: Boolean
    val destination: PrimaryDestination

    var activeSession: AapSession?
    var activeSnapshotRaw: JsonElement?
    var activeInteractions: List<AapInteraction>
    var activeQueued: List<AapQueuedMessage>
    var isSendingMessage: Boolean
    var isUploadingAttachment: Boolean
    var isContinuingWithProvider: Boolean
    var pendingRecalledDraft: RecalledQueuedDraft?
    var pendingRestoredDraft: PendingRestoredDraft?
    var newConversationOpen: Boolean

    fun isLanDevice(deviceId: String): Boolean
    fun resolveDeviceName(deviceId: String): String
    fun clearManualInterrupt(deviceId: String, sessionId: String)
    fun markManualInterrupted(deviceId: String, sessionId: String)
    fun extendSendFollowToBottomIfActive()
    fun cancelSendFollowToBottom()
    fun showToast(message: String, tone: String = "default")
    fun recordFeatureUsed(feature: String)
    fun prependSessionAndPersist(deviceId: String, session: AapSession, previewTitle: String? = null)
    fun openConversation(deviceId: String, sessionId: String)
    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null)

    suspend fun uploadAttachment(
        input: AttachmentUploadInput,
        deviceId: String,
        sessionId: String?,
        cwd: String?,
        sourceDeviceName: String,
    ): AapContentPart

    suspend fun createAapSession(
        deviceId: String,
        agent: String?,
        cwd: String?,
        selections: Map<String, AapSelectionUpdate>?,
        initialParts: List<AapContentPart>?,
    ): AapSession

    suspend fun sendAapMessage(deviceId: String, sessionId: String, parts: List<AapContentPart>, delivery: String)
    suspend fun runAapSessionCommand(deviceId: String, sessionId: String, commandId: String, args: String?)
    suspend fun runAapSessionAction(deviceId: String, sessionId: String, actionId: String, input: String? = null): JsonElement
    suspend fun forkAapSession(deviceId: String, sessionId: String): AapSession
    suspend fun interruptAapSession(deviceId: String, sessionId: String)
    suspend fun interactAapSession(
        deviceId: String,
        sessionId: String,
        interactionId: String,
        actionId: String,
        input: JsonElement?,
    )

    suspend fun setSelections(
        deviceId: String,
        sessionId: String,
        updates: Map<String, AapSelectionUpdate>,
    ): List<AapSelection>

    suspend fun cancelQueued(deviceId: String, sessionId: String, queueId: String)
    suspend fun promoteQueued(deviceId: String, sessionId: String, queueId: String, mode: String)

    suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult

    suspend fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String): Boolean
}
