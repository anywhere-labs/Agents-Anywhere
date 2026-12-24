package dev.agentsanywhere.v3.state

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapDomainError
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncStateMachine
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.random.Random

/**
 * Owns active conversation AAP watch streaming, 3-stage `ConversationSyncStateMachine`
 * lifecycle (`Live` -> `Reconnecting` -> `Syncing` -> `Live`), older timeline hydration,
 * and Todo checklist slot watching.
 */
@Stable
class ConversationStreamCoordinator(
    private val webPool: WebViewPool,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val tunnelPool: DeviceTunnelPool
        val destination: PrimaryDestination
        val devices: List<ListDevicesResponseDeviceRecord>
        fun resolveDeviceName(deviceId: String): String
        fun onRecordActiveSessionWatchUpdate(deviceId: String, previous: AapSession?, next: AapSession, isSnapshot: Boolean)
        fun onSeedWatchReplayInteractions(deviceId: String, sessionId: String, ids: List<String>)
        fun onSyncLiveUpdateFromActive(deviceId: String, sessionId: String)
        fun onOpenSasPairingReady(deviceId: String, deviceName: String)
        fun onActiveConversationCleared()
        fun showToast(message: String, tone: String = "default")
    }

    var activeSession by mutableStateOf<AapSession?>(null)
        private set
    var activeLoadState by mutableStateOf<AapLoadState?>(null)
        private set
    var activeInteractions by mutableStateOf<List<AapInteraction>>(emptyList())
        private set
    var activeQueued by mutableStateOf<List<AapQueuedMessage>>(emptyList())
        private set
    var activeSlots by mutableStateOf<List<AapSlotSummary>>(emptyList())
        private set
    var activeSnapshotRaw by mutableStateOf<JsonElement?>(null)
        private set
    var activeToolItems by mutableStateOf<Map<String, JsonElement>>(emptyMap())
        private set
    var activeTodoEntries by mutableStateOf<List<AapChecklistEntry>?>(null)
        private set
    var activeTodoLoading by mutableStateOf(false)
        private set
    var activeTodoError by mutableStateOf<String?>(null)
        private set
    var activeConversationStale by mutableStateOf(false)
        private set
    var activeConversationSyncPhase by mutableStateOf<ConversationSyncPhase>(ConversationSyncPhase.Live)
        private set
    var debugSyncPhaseOverride by mutableStateOf<ConversationSyncPhase?>(null)
        private set
    var activeConversationErrorBanner by mutableStateOf<String?>(null)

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

    private var activeHasMore: Boolean = false
    private var sessionWatchJob: Job? = null
    private var todoWatchJob: Job? = null
    private var syncClearJob: Job? = null
    private var debugSyncPreviewJob: Job? = null
    private val syncStateMachine = ConversationSyncStateMachine()
    private var conversationWatchGeneration: Long = 0L
    private var watchedConversationKey: String? = null
    @Volatile private var isConversationStreamLive = false
    @Volatile private var isConversationWatchRunning = false
    @Volatile private var isConversationInRetryBackoff = false
    private var lastSnapshotReceivedAtMs: Long? = null
    private var lastForegroundResumeAtMs: Long? = null

    fun updateActiveSession(next: AapSession?) {
        activeSession = next
    }

    fun updateActiveInteractionsForDebug(transform: (List<AapInteraction>) -> List<AapInteraction>) {
        activeInteractions = transform(activeInteractions)
    }

    fun updateActiveQueuedForDebug(transform: (List<AapQueuedMessage>) -> List<AapQueuedMessage>) {
        activeQueued = transform(activeQueued)
    }

    fun openOrReconnectWatch(deviceId: String, sessionId: String) {
        val targetKey = "$deviceId:$sessionId"
        if (watchedConversationKey == targetKey) {
            reconnectActiveConversation(force = false)
        } else {
            startConversationWatch(deviceId, sessionId, resetState = true)
        }
    }

    fun stopConversationWatch(clearState: Boolean) {
        conversationWatchGeneration += 1L
        sessionWatchJob?.cancel()
        sessionWatchJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        syncClearJob?.cancel()
        syncClearJob = null
        isConversationStreamLive = false
        isConversationWatchRunning = false
        isConversationInRetryBackoff = false
        if (clearState) {
            watchedConversationKey = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
    }

    fun stopForBackgroundSocketClose() {
        conversationWatchGeneration += 1L
        sessionWatchJob?.cancel()
        sessionWatchJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        isConversationStreamLive = false
        isConversationWatchRunning = false
        isConversationInRetryBackoff = false
    }

    fun clearActiveConversation() {
        syncClearJob?.cancel()
        syncClearJob = null
        syncStateMachine.resetToLive()
        activeSession = null
        activeLoadState = null
        activeInteractions = emptyList()
        activeQueued = emptyList()
        activeSlots = emptyList()
        activeSnapshotRaw = null
        activeToolItems = emptyMap()
        activeTodoEntries = null
        activeTodoLoading = false
        activeTodoError = null
        activeConversationStale = false
        activeConversationSyncPhase = ConversationSyncPhase.Live
        activeConversationErrorBanner = null
        activeHasMore = false
        host.onActiveConversationCleared()
    }

    fun markOfflineStaleIfWatching(deviceId: String) {
        val conv = host.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.resetToLive()
            activeConversationSyncPhase = ConversationSyncPhase.Live
            activeConversationStale = true
        }
    }

    /** Surfaces Reconnecting / Syncing feedback immediately on foreground wake BEFORE the 4s tunnel probe finishes. */
    fun prepareForForegroundResume(awayDurationMs: Long) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        lastForegroundResumeAtMs = System.currentTimeMillis()
        if (activeSnapshotRaw == null) return
        val deviceOnline = host.devices.firstOrNull { it.id == conv.deviceId }?.let { it.presence == "online" } ?: true
        if (!deviceOnline) return
        if (!isConversationStreamLive || awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginForegroundResume(
                hasExistingSnapshot = true,
                streamAlive = isConversationStreamLive,
            )
            activeConversationSyncPhase = syncStateMachine.phase
        }
    }

    /** Coordinates active conversation recovery once `recoverConnections` finishes probing live tunnels. */
    fun handleConnectivityRecovery(
        deviceId: String,
        sessionId: String,
        deviceTunnelPruned: Boolean,
        awayDurationMs: Long,
    ) {
        val syncedSinceResume = isConversationStreamLive &&
            lastSnapshotReceivedAtMs != null &&
            lastForegroundResumeAtMs != null &&
            lastSnapshotReceivedAtMs!! >= lastForegroundResumeAtMs!!

        if (deviceTunnelPruned) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginForegroundResume(
                hasExistingSnapshot = activeSnapshotRaw != null,
                streamAlive = false,
            )
            activeConversationSyncPhase = syncStateMachine.phase
            startConversationWatch(deviceId, sessionId, resetState = false)
        } else if (
            !isConversationStreamLive ||
            (activeSnapshotRaw != null && awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS && !syncedSinceResume)
        ) {
            if (activeSnapshotRaw != null) {
                syncClearJob?.cancel()
                syncClearJob = null
                syncStateMachine.beginForegroundResume(
                    hasExistingSnapshot = true,
                    streamAlive = isConversationStreamLive,
                )
                activeConversationSyncPhase = syncStateMachine.phase
            }
            startConversationWatch(deviceId, sessionId, resetState = false)
        }
    }

    /**
     * Immediately wakes and restarts the active conversation watch stream when user taps Retry,
     * connectivity recovers, or the target device transitions back online.
     */
    fun reconnectActiveConversation(force: Boolean = true) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        if (force) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginManualReconnect(hasExistingSnapshot = activeSnapshotRaw != null)
            activeConversationSyncPhase = syncStateMachine.phase
            startConversationWatch(conv.deviceId, conv.sessionId, resetState = false)
        } else if (!isConversationWatchRunning || isConversationInRetryBackoff || activeConversationStale) {
            startConversationWatch(conv.deviceId, conv.sessionId, resetState = false)
        }
    }

    fun reconnectIfViewingDevice(deviceId: String, force: Boolean = false) {
        val conv = host.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            reconnectActiveConversation(force = force)
        }
    }

    /**
     * Waits briefly (~50ms) after sync settles so WebView finishes painting the freshly dispatched
     * `aap.snapshot` right as the syncing pill lifts away (mirrors iOS `scheduleSyncPhaseClear`).
     */
    private fun scheduleSyncPhaseClear() {
        syncClearJob?.cancel()
        syncClearJob = scope.launch {
            delay(SYNC_SETTLE_CLEAR_DELAY_MS)
            if (syncStateMachine.phase == ConversationSyncPhase.Live &&
                activeConversationSyncPhase != ConversationSyncPhase.Live
            ) {
                activeConversationSyncPhase = ConversationSyncPhase.Live
            }
            syncClearJob = null
        }
    }

    private fun startConversationWatch(deviceId: String, sessionId: String, resetState: Boolean) {
        conversationWatchGeneration += 1L
        val generation = conversationWatchGeneration
        sessionWatchJob?.cancel()
        syncClearJob?.cancel()
        syncClearJob = null
        watchedConversationKey = "$deviceId:$sessionId"
        if (resetState) {
            todoWatchJob?.cancel()
            todoWatchJob = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
        isConversationStreamLive = false
        isConversationWatchRunning = true
        isConversationInRetryBackoff = false

        sessionWatchJob = scope.launch {
            try {
                val knownOffline = host.devices.firstOrNull { it.id == deviceId }?.let { it.presence != "online" } ?: false
                if (knownOffline) {
                    if (!activeConversationStale) activeConversationStale = true
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.resetToLive()
                    if (activeConversationSyncPhase != ConversationSyncPhase.Live) {
                        activeConversationSyncPhase = ConversationSyncPhase.Live
                    }
                    if (activeSession == null) {
                        activeLoadState = AapLoadState(
                            state = "failed",
                            error = AapDomainError(code = "device_offline", message = "设备当前离线", retryable = true),
                        )
                    }
                    return@launch
                }

                var backoffMs = 1_000L
                var consecutiveFailures = 0

                while (isActive && conversationWatchGeneration == generation) {
                    var openedTunnelId: String? = null
                    try {
                        val (tunnelId, flow) = host.tunnelPool.openAapSessionWatchStream(deviceId, sessionId)
                        openedTunnelId = tunnelId
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = true
                        if (activeConversationErrorBanner != null) activeConversationErrorBanner = null
                        // Transition Reconnecting -> Syncing(true) (or enter Syncing(false) on warm resync)
                        // and keep the capsule visible until the fresh snapshot actually arrives & settles.
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleStreamOpened(hasExistingSnapshot = activeSnapshotRaw != null)
                        if (activeConversationSyncPhase != syncStateMachine.phase) {
                            activeConversationSyncPhase = syncStateMachine.phase
                        }

                        flow.collect { env ->
                            if (!isActive || conversationWatchGeneration != generation) return@collect
                            backoffMs = 1_000L
                            consecutiveFailures = 0
                            if (activeConversationStale) activeConversationStale = false

                            env.session?.let { incoming ->
                                val prevActive = activeSession
                                activeSession = incoming
                                host.onRecordActiveSessionWatchUpdate(
                                    deviceId = deviceId,
                                    previous = prevActive,
                                    next = incoming,
                                    isSnapshot = env.type == "snapshot",
                                )
                            }
                            env.load?.let { activeLoadState = it }
                            env.queued?.let { activeQueued = it }
                            env.interactions?.let { activeInteractions = it }

                            if (env.type == "snapshot") {
                                env.snapshotMetadata?.let { meta -> activeSlots = meta.slots }
                                val replayIds = buildList {
                                    env.interactions.orEmpty().forEach { add(it.id) }
                                    env.session?.pendingInteractions.orEmpty().forEach { add(it.id) }
                                }
                                if (replayIds.isNotEmpty()) {
                                    host.onSeedWatchReplayInteractions(deviceId, sessionId, replayIds)
                                }
                                val rawSnapshot = (env.raw as? JsonObject)?.get("snapshot")
                                if (rawSnapshot != null) {
                                    activeSnapshotRaw = rawSnapshot
                                    activeHasMore = (rawSnapshot as? JsonObject)?.get("has_more")?.bool ?: false
                                    lastSnapshotReceivedAtMs = System.currentTimeMillis()
                                    webPool.main.send(NativeToWebMessage.AapSnapshot(deviceId, sessionId, rawSnapshot))
                                    val indexed = withContext(Dispatchers.Default) {
                                        InteractionToolContext.indexToolItems(rawSnapshot)
                                    }
                                    if (isActive && conversationWatchGeneration == generation) {
                                        activeToolItems = indexed
                                    }
                                }
                                val loadState = env.snapshotMetadata?.load?.state ?: env.load?.state
                                if (syncStateMachine.handleSnapshotReceived(loadState = loadState)) {
                                    scheduleSyncPhaseClear()
                                } else if (activeConversationSyncPhase != syncStateMachine.phase) {
                                    activeConversationSyncPhase = syncStateMachine.phase
                                }
                            } else {
                                env.slotSummary?.let { updated ->
                                    activeSlots = if (activeSlots.any { it.id == updated.id }) {
                                        activeSlots.map { if (it.id == updated.id) updated else it }
                                    } else {
                                        activeSlots + updated
                                    }
                                }
                                env.deletedSlotId?.let { id ->
                                    activeSlots = activeSlots.filterNot { it.id == id }
                                }
                                val rawObj = env.raw as? JsonObject
                                if (rawObj?.get("type")?.let { (it as? JsonPrimitive)?.content } == "item_upsert") {
                                    val item = rawObj["item"]
                                    val itemObj = item as? JsonObject
                                    if ((itemObj?.get("type") as? JsonPrimitive)?.content == "tool") {
                                        val id = (itemObj["id"] as? JsonPrimitive)?.content
                                        if (!id.isNullOrEmpty()) {
                                            activeToolItems = activeToolItems + (id to item)
                                        }
                                    }
                                }
                                webPool.main.send(NativeToWebMessage.AapEvent(deviceId, sessionId, env.raw))
                                env.load?.let { load ->
                                    if (syncStateMachine.handleLoadStateEvent(load.state)) {
                                        scheduleSyncPhaseClear()
                                    }
                                }
                            }
                            if (env.type == "snapshot" ||
                                env.session != null ||
                                env.interactions != null ||
                                env.slotSummary != null ||
                                env.deletedSlotId != null
                            ) {
                                host.onSyncLiveUpdateFromActive(deviceId, sessionId)
                            }
                        }
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        // Clean EOF (e.g. tunnel recycled / router restarted): invalidate & immediately reconnect.
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleTransportDropped(deviceOnline = true)
                        activeConversationSyncPhase = syncStateMachine.phase
                        host.tunnelPool.invalidate(deviceId, ifMatching = openedTunnelId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: PairingException) {
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.resetToLive()
                        activeConversationSyncPhase = ConversationSyncPhase.Live
                        when (err.code) {
                            PairingErrorCode.E2E_NOT_PAIRED -> {
                                host.onOpenSasPairingReady(deviceId, host.resolveDeviceName(deviceId))
                            }
                            PairingErrorCode.TUNNEL_REVOKED -> Unit
                            PairingErrorCode.E2E_REQUIRED_LOCALLY -> {
                                activeConversationErrorBanner = AppState.NORMAL_DOWNGRADE_BLOCKED_MSG
                            }
                            else -> {
                                activeConversationErrorBanner = err.message
                            }
                        }
                        return@launch
                    } catch (err: Throwable) {
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        consecutiveFailures += 1
                        if (DeviceSync.isRetryableTransportError(err)) {
                            openedTunnelId?.let { host.tunnelPool.invalidate(deviceId, ifMatching = it) }
                            if (!isActive || conversationWatchGeneration != generation) break
                        }
                        val deviceOnline = host.devices.firstOrNull { it.id == deviceId }?.let { it.presence == "online" } ?: true
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleTransportDropped(deviceOnline = deviceOnline)
                        if (activeSnapshotRaw != null) {
                            if (activeConversationStale != !deviceOnline) activeConversationStale = !deviceOnline
                            if (activeConversationSyncPhase != syncStateMachine.phase) {
                                activeConversationSyncPhase = syncStateMachine.phase
                            }
                            if (activeConversationErrorBanner != null) activeConversationErrorBanner = null
                        } else {
                            if (activeConversationSyncPhase != syncStateMachine.phase) {
                                activeConversationSyncPhase = syncStateMachine.phase
                            }
                            if (!deviceOnline || consecutiveFailures >= 2) {
                                activeConversationErrorBanner = err.message ?: "连接对话失败"
                                if (activeSession == null) {
                                    activeLoadState = AapLoadState(
                                        state = "failed",
                                        error = AapDomainError(
                                            code = "watch_failed",
                                            message = err.message ?: "连接对话失败",
                                            retryable = true,
                                        ),
                                    )
                                }
                            }
                        }
                    }

                    if (!isActive || conversationWatchGeneration != generation) break
                    isConversationInRetryBackoff = true
                    delay(backoffMs + Random.nextLong(0L, 350L))
                    if (conversationWatchGeneration == generation) {
                        isConversationInRetryBackoff = false
                    }
                    backoffMs = (backoffMs * 2L).coerceAtMost(15_000L)
                }
            } finally {
                if (conversationWatchGeneration == generation) {
                    isConversationStreamLive = false
                    isConversationWatchRunning = false
                    isConversationInRetryBackoff = false
                }
            }
        }
    }

    fun loadOlderTimeline(bridge: NativeWebViewBridge, msg: WebToNativeMessage.AapLoadOlder) {
        scope.launch {
            try {
                val slice = host.tunnelPool.withAapSessions(msg.deviceId) {
                    it.getTimelineRaw(
                        sessionId = msg.sessionId,
                        beforeTurnSeq = msg.beforeTurnSeq,
                        epoch = msg.epoch,
                    )
                }
                val liveConv = host.destination as? PrimaryDestination.Conversation
                if (liveConv?.deviceId == msg.deviceId && liveConv.sessionId == msg.sessionId) {
                    (slice as? JsonObject)?.get("has_more")?.bool?.let { activeHasMore = it }
                }
                bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, slice))
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                // Release WebView's `loadingOlder` spinner on error / epoch_mismatch
                // while preserving the last known `has_more` state instead of forcing `true`.
                val fallback = buildJsonObject {
                    put("epoch", msg.epoch.orEmpty())
                    put("turns", JsonArray(emptyList()))
                    put("has_more", activeHasMore)
                }
                bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, fallback))
                host.showToast(err.message ?: "加载历史消息失败", "danger")
            }
        }
    }

    /** Debug-only helper mirroring iOS `AA_DEBUG_PREVIEW_SYNC_PHASE` (`reconnecting | syncing_reconnect | syncing_refresh | cycle`). */
    fun applyDebugSyncPhasePreview(mode: String?) {
        debugSyncPreviewJob?.cancel()
        debugSyncPreviewJob = null
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) {
            debugSyncPhaseOverride = null
            return
        }
        debugSyncPreviewJob = scope.launch {
            when (mode) {
                "reconnecting" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                }
                "syncing_reconnect" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                }
                "syncing_refresh" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = false)
                }
                "cycle" -> {
                    delay(800L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                    delay(1_600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                    delay(1_600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Live
                    delay(200L)
                    debugSyncPhaseOverride = null
                }
                else -> debugSyncPhaseOverride = null
            }
        }
    }

    fun startWatchingTodoSlot(slotId: String) {
        if (host.isDebugDemoActive) return
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        todoWatchJob?.cancel()
        activeTodoLoading = true
        activeTodoError = null
        todoWatchJob = scope.launch {
            try {
                val flow = host.tunnelPool.withAapSessions(conv.deviceId) { it.watchSlotRaw(conv.sessionId, slotId) }
                flow.collect { raw ->
                    activeTodoLoading = false
                    activeTodoError = null
                    AapChecklistLogic.parseEntries(raw)?.let { activeTodoEntries = it }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                activeTodoLoading = false
                activeTodoError = err.message ?: "无法加载待办事项"
            }
        }
    }

    fun stopWatchingTodoSlot() {
        todoWatchJob?.cancel()
        todoWatchJob = null
    }

    fun toolContextFor(interaction: AapInteraction): InteractionToolContext {
        val itemId = interaction.itemId ?: return InteractionToolContext.EMPTY
        return InteractionToolContext.extract(activeToolItems[itemId], interaction.title)
    }

    internal fun applyDebugStreamState(
        session: AapSession? = activeSession,
        interactions: List<AapInteraction> = activeInteractions,
        queued: List<AapQueuedMessage> = activeQueued,
        slots: List<AapSlotSummary> = activeSlots,
        todoEntries: List<AapChecklistEntry>? = activeTodoEntries,
        snapshotRaw: JsonElement? = activeSnapshotRaw,
        toolItems: Map<String, JsonElement> = activeToolItems,
    ) {
        activeSession = session
        activeInteractions = interactions
        activeQueued = queued
        activeSlots = slots
        activeTodoEntries = todoEntries
        activeSnapshotRaw = snapshotRaw
        activeToolItems = toolItems
    }

    companion object {
        private const val FOREGROUND_RESYNC_THRESHOLD_MS = 5_000L
        private const val SYNC_SETTLE_CLEAR_DELAY_MS = 50L
    }
}
