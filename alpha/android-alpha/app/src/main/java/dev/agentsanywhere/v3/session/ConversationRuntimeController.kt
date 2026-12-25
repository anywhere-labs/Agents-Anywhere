package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.aap.AapDomainError
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncStateMachine
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.random.Random

/**
 * Owns the active conversation `conversationScope` (child of `accountScope`), AAP `watchSession`
 * streaming + exponential retry backoff, 3-stage sync capsule state machine (`8c18f8eca`),
 * checklist todo slot subscription, and tool interaction context lookup.
 *
 * Switching, closing, or signing out atomically disposes the active [conversationScope],
 * cancelling watch streams, todo streams, settle timers, and in-flight selection updates in a single
 * deterministic step — eliminating manual generation-counter patches against cross-session leaks.
 */
internal class ConversationRuntimeController(
    private val host: ConversationRuntimeHost,
    private val defaultDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val jitterMs: () -> Long = { Random.nextLong(0L, 350L) },
    private val syncSettleDelayMs: Long = SYNC_SETTLE_CLEAR_DELAY_MS,
) {
    private val syncStateMachine = ConversationSyncStateMachine()

    @Volatile
    var conversationScope: Scope? = null
        private set

    private var syncClearJob: Job? = null
    private var todoWatchJob: Job? = null
    private var activeTodoSlotId: String? = null
    private var debugSyncPreviewJob: Job? = null

    private var watchedConversationKey: String? = null

    @Volatile
    var isConversationStreamLive: Boolean = false
        private set

    @Volatile
    var isConversationWatchRunning: Boolean = false
        private set

    @Volatile
    var isConversationInRetryBackoff: Boolean = false
        private set

    private var lastSnapshotReceivedAtMs: Long? = null
    private var lastForegroundResumeAtMs: Long? = null
    private var selectionUpdateSeq: Long = 0L

    fun currentConversationScope(): Scope? = conversationScope

    fun nextSelectionSeq(): Long {
        selectionUpdateSeq += 1L
        return selectionUpdateSeq
    }

    fun currentSelectionSeq(): Long = selectionUpdateSeq

    fun openOrReconnect(deviceId: String, sessionId: String) {
        val targetKey = "$deviceId:$sessionId"
        if (watchedConversationKey == targetKey) {
            reconnectActiveConversation(force = false)
        } else {
            startWatch(deviceId, sessionId, resetState = true)
        }
    }

    fun stopWatch(clearState: Boolean) {
        syncClearJob?.cancel()
        syncClearJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        val previous = conversationScope
        conversationScope = null
        previous?.disposeAsync()
        isConversationStreamLive = false
        isConversationWatchRunning = false
        isConversationInRetryBackoff = false
        if (clearState) {
            activeTodoSlotId = null
            watchedConversationKey = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
    }

    fun clearActiveConversation() {
        syncClearJob?.cancel()
        syncClearJob = null
        syncStateMachine.resetToLive()
        host.activeSession = null
        host.activeLoadState = null
        host.activeInteractions = emptyList()
        host.activeQueued = emptyList()
        host.activeSlots = emptyList()
        host.activeSnapshotRaw = null
        host.activeToolItems = emptyMap()
        host.activeTodoEntries = null
        host.activeTodoLoading = false
        host.activeTodoError = null
        host.activeConversationStale = false
        host.activeConversationSyncPhase = ConversationSyncPhase.Live
        host.activeConversationErrorBanner = null
        host.activeHasMore = false
        selectionUpdateSeq += 1L
    }

    fun onDeviceWentOffline(deviceId: String) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        if (conv.deviceId != deviceId) return
        syncClearJob?.cancel()
        syncClearJob = null
        syncStateMachine.resetToLive()
        host.activeConversationSyncPhase = ConversationSyncPhase.Live
        host.activeConversationStale = true
    }

    /** Surfaces Reconnecting / Syncing feedback immediately on foreground wake BEFORE the 4s tunnel probe finishes. */
    fun prepareForForegroundResume(awayDurationMs: Long) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        lastForegroundResumeAtMs = nowMs()
        if (host.activeSnapshotRaw == null) return
        if (!host.isDeviceOnlineOrUnknown(conv.deviceId)) return
        if (!isConversationStreamLive || awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginForegroundResume(
                hasExistingSnapshot = true,
                streamAlive = isConversationStreamLive,
            )
            host.activeConversationSyncPhase = syncStateMachine.phase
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
                hasExistingSnapshot = host.activeSnapshotRaw != null,
                streamAlive = false,
            )
            host.activeConversationSyncPhase = syncStateMachine.phase
            startWatch(deviceId, sessionId, resetState = false)
        } else if (
            !isConversationStreamLive ||
            (host.activeSnapshotRaw != null && awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS && !syncedSinceResume)
        ) {
            if (host.activeSnapshotRaw != null) {
                syncClearJob?.cancel()
                syncClearJob = null
                syncStateMachine.beginForegroundResume(
                    hasExistingSnapshot = true,
                    streamAlive = isConversationStreamLive,
                )
                host.activeConversationSyncPhase = syncStateMachine.phase
            }
            startWatch(deviceId, sessionId, resetState = false)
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
            syncStateMachine.beginManualReconnect(hasExistingSnapshot = host.activeSnapshotRaw != null)
            host.activeConversationSyncPhase = syncStateMachine.phase
            startWatch(conv.deviceId, conv.sessionId, resetState = false)
        } else if (!isConversationWatchRunning || isConversationInRetryBackoff || host.activeConversationStale) {
            startWatch(conv.deviceId, conv.sessionId, resetState = false)
        }
    }

    fun startWatch(deviceId: String, sessionId: String, resetState: Boolean) {
        syncClearJob?.cancel()
        syncClearJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        val previous = conversationScope
        conversationScope = null
        previous?.disposeAsync()

        val preservedTodoSlotId = if (resetState) null else activeTodoSlotId
        watchedConversationKey = "$deviceId:$sessionId"
        if (resetState) {
            activeTodoSlotId = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
        isConversationStreamLive = false
        isConversationInRetryBackoff = false

        val parentAccount = host.accountScope()
        if (parentAccount.isDisposed) {
            isConversationWatchRunning = false
            return
        }
        val convScope = try {
            parentAccount.fork("conversation:$deviceId:$sessionId")
        } catch (_: ScopeDisposedException) {
            isConversationWatchRunning = false
            return
        }
        conversationScope = convScope
        isConversationWatchRunning = true

        convScope.launch {
            runWatchLoop(convScope, deviceId, sessionId)
        }

        if (preservedTodoSlotId != null) {
            startWatchingTodoSlot(preservedTodoSlotId)
        }
    }

    private suspend fun runWatchLoop(convScope: Scope, deviceId: String, sessionId: String) {
        try {
            if (host.isDeviceKnownOffline(deviceId)) {
                if (convScope.isDisposed) return
                if (!host.activeConversationStale) host.activeConversationStale = true
                syncClearJob?.cancel()
                syncClearJob = null
                syncStateMachine.resetToLive()
                if (host.activeConversationSyncPhase != ConversationSyncPhase.Live) {
                    host.activeConversationSyncPhase = ConversationSyncPhase.Live
                }
                if (host.activeSession == null) {
                    host.activeLoadState = AapLoadState(
                        state = "failed",
                        error = AapDomainError(code = "device_offline", message = "设备当前离线", retryable = true),
                    )
                }
                return
            }

            var backoffMs = 1_000L
            var consecutiveFailures = 0

            while (convScope.coroutineScope.isActive && !convScope.isDisposed) {
                var openedTunnelId: String? = null
                try {
                    val (tunnelId, flow) = host.openSessionWatchStream(deviceId, sessionId)
                    openedTunnelId = tunnelId
                    if (convScope.isDisposed) break
                    isConversationStreamLive = true
                    if (host.activeConversationErrorBanner != null) host.activeConversationErrorBanner = null
                    // Transition Reconnecting -> Syncing(true) (or enter Syncing(false) on warm resync)
                    // and keep the capsule visible until the fresh snapshot actually arrives & settles.
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.handleStreamOpened(hasExistingSnapshot = host.activeSnapshotRaw != null)
                    if (host.activeConversationSyncPhase != syncStateMachine.phase) {
                        host.activeConversationSyncPhase = syncStateMachine.phase
                    }

                    flow.collect { env ->
                        if (convScope.isDisposed) return@collect
                        backoffMs = 1_000L
                        consecutiveFailures = 0
                        if (host.activeConversationStale) host.activeConversationStale = false

                        env.session?.let { incoming ->
                            val prevActive = host.activeSession
                            host.activeSession = incoming
                            host.recordActiveSessionWatchUpdate(
                                deviceId = deviceId,
                                previous = prevActive,
                                next = incoming,
                                isSnapshot = env.type == "snapshot",
                            )
                        }
                        env.load?.let { host.activeLoadState = it }
                        env.queued?.let { host.activeQueued = it }
                        env.interactions?.let { host.activeInteractions = it }

                        if (env.type == "snapshot") {
                            env.snapshotMetadata?.let { meta -> host.activeSlots = meta.slots }
                            val replayIds = buildList {
                                env.interactions.orEmpty().forEach { add(it.id) }
                                env.session?.pendingInteractions.orEmpty().forEach { add(it.id) }
                            }
                            if (replayIds.isNotEmpty()) {
                                host.seedHistoryReplayNotifications(deviceId, sessionId, replayIds)
                            }
                            val rawSnapshot = (env.raw as? JsonObject)?.get("snapshot")
                            if (rawSnapshot != null) {
                                host.activeSnapshotRaw = rawSnapshot
                                host.activeHasMore = (rawSnapshot as? JsonObject)?.get("has_more")?.bool ?: false
                                lastSnapshotReceivedAtMs = nowMs()
                                host.sendToMainWeb(NativeToWebMessage.AapSnapshot(deviceId, sessionId, rawSnapshot))
                                val indexed = withContext(defaultDispatcher) {
                                    InteractionToolContext.indexToolItems(rawSnapshot)
                                }
                                if (!convScope.isDisposed) {
                                    host.activeToolItems = indexed
                                }
                            }
                            if (convScope.isDisposed) return@collect
                            val loadState = env.snapshotMetadata?.load?.state ?: env.load?.state
                            if (syncStateMachine.handleSnapshotReceived(loadState = loadState)) {
                                scheduleSyncPhaseClear(convScope)
                            } else if (host.activeConversationSyncPhase != syncStateMachine.phase) {
                                host.activeConversationSyncPhase = syncStateMachine.phase
                            }
                        } else {
                            env.slotSummary?.let { updated ->
                                host.activeSlots = if (host.activeSlots.any { it.id == updated.id }) {
                                    host.activeSlots.map { if (it.id == updated.id) updated else it }
                                } else {
                                    host.activeSlots + updated
                                }
                            }
                            env.deletedSlotId?.let { id ->
                                host.activeSlots = host.activeSlots.filterNot { it.id == id }
                            }
                            val rawObj = env.raw as? JsonObject
                            if (rawObj?.get("type")?.let { (it as? JsonPrimitive)?.content } == "item_upsert") {
                                val item = rawObj["item"]
                                val itemObj = item as? JsonObject
                                if ((itemObj?.get("type") as? JsonPrimitive)?.content == "tool") {
                                    val id = (itemObj["id"] as? JsonPrimitive)?.content
                                    if (!id.isNullOrEmpty()) {
                                        host.activeToolItems = host.activeToolItems + (id to item)
                                    }
                                }
                            }
                            host.sendToMainWeb(NativeToWebMessage.AapEvent(deviceId, sessionId, env.raw))
                            env.load?.let { load ->
                                if (syncStateMachine.handleLoadStateEvent(load.state)) {
                                    scheduleSyncPhaseClear(convScope)
                                }
                            }
                        }
                        if (env.type == "snapshot" ||
                            env.session != null ||
                            env.interactions != null ||
                            env.slotSummary != null ||
                            env.deletedSlotId != null
                        ) {
                            host.syncLiveUpdateFromActive(deviceId, sessionId)
                        }
                    }
                    if (convScope.isDisposed) break
                    isConversationStreamLive = false
                    // Clean EOF (e.g. tunnel recycled / router restarted): invalidate & immediately reconnect.
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.handleTransportDropped(deviceOnline = true)
                    host.activeConversationSyncPhase = syncStateMachine.phase
                    host.invalidateTunnel(deviceId, openedTunnelId)
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (convScope.isDisposed) break
                    isConversationStreamLive = false
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.resetToLive()
                    host.activeConversationSyncPhase = ConversationSyncPhase.Live
                    when (err.code) {
                        PairingErrorCode.E2E_NOT_PAIRED -> {
                            host.sasPairingSheet = SasPairingUiState.Ready(deviceId, host.resolveDeviceName(deviceId))
                        }
                        PairingErrorCode.TUNNEL_REVOKED -> {
                            // `onClientRevokedFromTunnel` already purged local pin/cache, toasted, and opened re-pairing.
                        }
                        PairingErrorCode.E2E_REQUIRED_LOCALLY -> {
                            host.activeConversationErrorBanner = host.normalDowngradeBlockedMsg
                        }
                        else -> {
                            host.activeConversationErrorBanner = err.message
                        }
                    }
                    return
                } catch (err: Throwable) {
                    if (convScope.isDisposed) break
                    isConversationStreamLive = false
                    consecutiveFailures += 1
                    if (isRetryableTransportError(err)) {
                        openedTunnelId?.let { host.invalidateTunnel(deviceId, it) }
                        if (convScope.isDisposed) break
                    }
                    val deviceOnline = host.isDeviceOnlineOrUnknown(deviceId)
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.handleTransportDropped(deviceOnline = deviceOnline)
                    if (host.activeSnapshotRaw != null) {
                        if (host.activeConversationStale != !deviceOnline) host.activeConversationStale = !deviceOnline
                        if (host.activeConversationSyncPhase != syncStateMachine.phase) {
                            host.activeConversationSyncPhase = syncStateMachine.phase
                        }
                        if (host.activeConversationErrorBanner != null) host.activeConversationErrorBanner = null
                    } else {
                        if (host.activeConversationSyncPhase != syncStateMachine.phase) {
                            host.activeConversationSyncPhase = syncStateMachine.phase
                        }
                        if (!deviceOnline || consecutiveFailures >= 2) {
                            host.activeConversationErrorBanner = err.message ?: "连接对话失败"
                            if (host.activeSession == null) {
                                host.activeLoadState = AapLoadState(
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

                if (convScope.isDisposed) break
                isConversationInRetryBackoff = true
                delay(backoffMs + jitterMs())
                if (!convScope.isDisposed) {
                    isConversationInRetryBackoff = false
                }
                backoffMs = (backoffMs * 2L).coerceAtMost(15_000L)
            }
        } finally {
            if (conversationScope === convScope) {
                isConversationStreamLive = false
                isConversationWatchRunning = false
                isConversationInRetryBackoff = false
            }
        }
    }

    /**
     * Waits briefly (~50ms) after sync settles so WebView finishes painting the freshly dispatched
     * `aap.snapshot` right as the syncing pill lifts away (mirrors iOS `scheduleSyncPhaseClear`).
     */
    private fun scheduleSyncPhaseClear(convScope: Scope) {
        syncClearJob?.cancel()
        if (convScope.isDisposed) return
        syncClearJob = try {
            convScope.launch {
                delay(syncSettleDelayMs)
                if (convScope.isDisposed) return@launch
                if (syncStateMachine.phase == ConversationSyncPhase.Live &&
                    host.activeConversationSyncPhase != ConversationSyncPhase.Live
                ) {
                    host.activeConversationSyncPhase = ConversationSyncPhase.Live
                }
                syncClearJob = null
            }
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    /** Debug-only helper mirroring iOS `AA_DEBUG_PREVIEW_SYNC_PHASE` (`reconnecting | syncing_reconnect | syncing_refresh | cycle`). */
    fun applyDebugSyncPhasePreview(mode: String?) {
        debugSyncPreviewJob?.cancel()
        debugSyncPreviewJob = null
        if (!host.isDebugBuild || mode.isNullOrBlank()) {
            host.debugSyncPhaseOverride = null
            return
        }
        val appScope = host.appScope()
        if (appScope.isDisposed) return
        debugSyncPreviewJob = appScope.launch {
            when (mode) {
                "reconnecting" -> {
                    delay(600L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                }
                "syncing_reconnect" -> {
                    delay(600L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                }
                "syncing_refresh" -> {
                    delay(600L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = false)
                }
                "cycle" -> {
                    delay(800L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                    delay(1_600L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                    delay(1_600L)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Live
                    delay(200L)
                    host.debugSyncPhaseOverride = null
                }
                else -> host.debugSyncPhaseOverride = null
            }
        }
    }

    fun startWatchingTodoSlot(slotId: String) {
        if (host.debugDemoActive) return
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        todoWatchJob?.cancel()
        todoWatchJob = null
        activeTodoSlotId = slotId

        // Strictly bind todo slot streaming to a live conversationScope (never fall back to accountScope,
        // so switching or exiting a conversation can never leak a slot stream until sign-out).
        val targetScope = conversationScope?.takeIf { it.isLive }
        if (targetScope == null) {
            host.activeTodoLoading = false
            host.activeTodoError = null
            return
        }
        host.activeTodoLoading = true
        host.activeTodoError = null
        todoWatchJob = try {
            targetScope.launch {
                try {
                    val flow = host.openSlotWatchStream(conv.deviceId, conv.sessionId, slotId)
                    flow.collect { raw ->
                        if (targetScope.isDisposed) return@collect
                        host.activeTodoLoading = false
                        host.activeTodoError = null
                        AapChecklistLogic.parseEntries(raw)?.let { host.activeTodoEntries = it }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    if (targetScope.isDisposed) return@launch
                    host.activeTodoLoading = false
                    host.activeTodoError = err.message ?: "无法加载待办事项"
                }
            }
        } catch (_: ScopeDisposedException) {
            host.activeTodoLoading = false
            null
        }
    }

    fun stopWatchingTodoSlot() {
        activeTodoSlotId = null
        todoWatchJob?.cancel()
        todoWatchJob = null
    }

    fun toolContextFor(interaction: AapInteraction): InteractionToolContext {
        val itemId = interaction.itemId ?: return InteractionToolContext.EMPTY
        return InteractionToolContext.extract(host.activeToolItems[itemId], interaction.title)
    }

    private fun isRetryableTransportError(err: Throwable): Boolean = when (err) {
        is UnauthenticatedException, is UnavailableException, is DeadlineExceededException -> true
        is MeshCallException -> false
        else -> true
    }

    companion object {
        private const val FOREGROUND_RESYNC_THRESHOLD_MS = 5_000L
        private const val SYNC_SETTLE_CLEAR_DELAY_MS = 50L
    }
}
