package dev.agentsanywhere.v3.stores

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import kotlinx.serialization.json.JsonElement

/**
 * Pure UI reactive Store owning the active conversation's AAP metadata, todo checklist,
 * composer send/draft states, active terminal indicators, and notification context sync.
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/Stores/ConversationStore.swift`.
 *
 * Invariants:
 * - Zero business state machines; delegates live conversation streaming to `ConversationRuntimeController`
 *   and Core `AppKernel.conversationSync` / `AppKernel.notificationEngine`.
 * - Independent `@Stable` Compose snapshot state so active conversation updates never invalidate
 *   [NavigationStore] or [SettingsStore].
 * - Zero `Application`/`AppShellAssembly` dependency — can be mounted headlessly against a Fake `AppKernel`.
 */
@Stable
class ConversationStore(
    val kernel: AppKernel,
) {
    private var keepAliveActiveProvider: () -> Boolean = { false }
    private var conversationScopeProvider: () -> Scope? = { null }

    @Volatile private var _isAppForegrounded: Boolean = true
    var isAppForegrounded: Boolean
        get() = _isAppForegrounded
        set(value) {
            _isAppForegrounded = value
            kernel.notificationEngine.setForegroundOverride(value)
        }

    private val _activeSession = mutableStateOf<AapSession?>(null)
    var activeSession: AapSession?
        get() = _activeSession.value
        set(value) {
            _activeSession.value = value
            pushActiveNotificationContext()
        }

    var activeLoadState by mutableStateOf<AapLoadState?>(null)

    private val _activeInteractions = mutableStateOf<List<AapInteraction>>(emptyList())
    var activeInteractions: List<AapInteraction>
        get() = _activeInteractions.value
        set(value) {
            _activeInteractions.value = value
            pushActiveNotificationContext()
        }

    var activeQueued by mutableStateOf<List<AapQueuedMessage>>(emptyList())
    var activeSlots by mutableStateOf<List<AapSlotSummary>>(emptyList())
    var activeSnapshotRaw by mutableStateOf<JsonElement?>(null)
    var activeToolItems by mutableStateOf<Map<String, JsonElement>>(emptyMap())
    var activeTodoEntries by mutableStateOf<List<AapChecklistEntry>?>(null)
    var activeTodoLoading by mutableStateOf(false)
    var activeTodoError by mutableStateOf<String?>(null)
    var activeConversationStale by mutableStateOf(false)
    var activeConversationSyncPhase by mutableStateOf<ConversationSyncPhase>(ConversationSyncPhase.Live)
    var debugSyncPhaseOverride by mutableStateOf<ConversationSyncPhase?>(null)
    var activeConversationErrorBanner by mutableStateOf<String?>(null)
    var activeHasMore: Boolean = false

    var isSendingMessage by mutableStateOf(false)
    var isUploadingAttachment by mutableStateOf(false)
    var isContinuingWithProvider by mutableStateOf(false)
    var pendingRecalledDraft by mutableStateOf<RecalledQueuedDraft?>(null)
    var pendingRestoredDraft by mutableStateOf<PendingRestoredDraft?>(null)
    var pendingPickedAttachments by mutableStateOf<List<LocalDraftAttachment>>(emptyList())

    private val _mainHasActiveTerminals = mutableStateOf(false)
    var mainHasActiveTerminals: Boolean
        get() = _mainHasActiveTerminals.value
        set(value) {
            _mainHasActiveTerminals.value = value
            syncTerminalState()
        }

    private val _sheetHasActiveTerminals = mutableStateOf(false)
    var sheetHasActiveTerminals: Boolean
        get() = _sheetHasActiveTerminals.value
        set(value) {
            _sheetHasActiveTerminals.value = value
            syncTerminalState()
        }

    val conversationScope: Scope?
        get() = conversationScopeProvider()

    val primaryChecklistSlot: AapSlotSummary?
        get() = AapChecklistLogic.selectPrimarySlot(activeSlots)

    val checklistProgress: AapChecklistProgress?
        get() = primaryChecklistSlot?.let { AapChecklistLogic.readProgress(it, activeTodoEntries) }

    val showsTodoPill: Boolean
        get() = AapChecklistLogic.shouldDisplayPill(
            sessionRunning = activeSession?.status == "running" || activeSession?.status == "waiting_interaction",
            slot = primaryChecklistSlot,
            progress = checklistProgress,
            entries = activeTodoEntries,
        )

    fun bindPlatformProviders(
        keepAliveActive: () -> Boolean,
        conversationScope: () -> Scope?,
    ) {
        keepAliveActiveProvider = keepAliveActive
        conversationScopeProvider = conversationScope
    }

    fun syncTerminalState(keepAliveOverride: Boolean? = null) {
        kernel.notificationEngine.setTerminalAndKeepAliveState(
            hasActiveTerminal = _mainHasActiveTerminals.value || _sheetHasActiveTerminals.value,
            keepAliveServiceActive = keepAliveOverride ?: keepAliveActiveProvider(),
        )
    }

    fun pushActiveNotificationContext() {
        kernel.notificationEngine.updateActiveContext { prev ->
            prev.copy(
                activeSession = _activeSession.value,
                activeInteractions = _activeInteractions.value,
                checklistProgress = checklistProgress,
            )
        }
    }

    fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        pushActiveNotificationContext()
        kernel.notificationEngine.syncLiveUpdateFromActive(deviceId, sessionId)
    }

    fun syncLiveUpdateFromMerged() {
        pushActiveNotificationContext()
        kernel.notificationEngine.syncLiveUpdateFromMerged()
    }

    fun resetSendingFlags() {
        isSendingMessage = false
        isUploadingAttachment = false
        isContinuingWithProvider = false
    }

    fun resetTerminalsForSignOut() {
        mainHasActiveTerminals = false
        sheetHasActiveTerminals = false
    }
}
