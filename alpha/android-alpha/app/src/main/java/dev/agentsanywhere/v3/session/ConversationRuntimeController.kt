package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.i18n.l10n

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
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.ActiveConversationHandle
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.WatchRetryPolicy
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.random.Random

/**
 * Production Android shell bridge for the active conversation UI, delegating lifecycle scope
 * ownership, 3-stage sync state machine (`ConversationSyncStateMachine`), `ClockService`-driven
 * watch retry backoff & settle timers, and Todo slot streaming directly to Layer 4
 * [ConversationSyncService] / [ActiveConversationHandle].
 *
 * Supports multi-window / auxiliary controllers via [windowId] (defaults to
 * [ConversationSyncService.DEFAULT_WINDOW_ID]) so independent windows never cancel each other,
 * while switching conversations in the same window or rotating/disposing `accountScope` atomically
 * tears down watch streams, todo streams, settle timers, and in-flight selection updates.
 */
internal class ConversationRuntimeController(
    private val host: ConversationRuntimeHost,
    private val defaultDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val jitterMs: () -> Long = { Random.nextLong(0L, 350L) },
    private val syncSettleDelayMs: Long = ConversationSyncService.DEFAULT_SYNC_CLEAR_DELAY_MS,
    private val windowId: String = ConversationSyncService.DEFAULT_WINDOW_ID,
) {
    private val debugSyncPreviewSlot = ScopedTaskSlot()
    private var activeTodoSlotId: String? = null
    private var watchedConversationKey: String? = null

    @Volatile
    private var currentWatchScope: Scope? = null

    val conversationScope: Scope?
        get() = activeHandle()?.scope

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

    private fun activeHandle(): ActiveConversationHandle? =
        host.conversationSyncService.conversation(windowId)

    private fun ensureConversationHandle(deviceId: String, sessionId: String): ActiveConversationHandle? {
        val parentAccount = host.accountScope()
        if (parentAccount.isDisposed) {
            host.conversationSyncService.closeConversation(windowId)
            return null
        }
        val existing = activeHandle()
        if (existing != null &&
            existing.deviceId == deviceId &&
            existing.sessionId == sessionId &&
            existing.scope.parent === parentAccount
        ) {
            return existing
        }
        return host.conversationSyncService.openConversation(
            deviceId = deviceId,
            sessionId = sessionId,
            windowId = windowId,
        )
    }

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
        currentWatchScope = null
        host.conversationSyncService.closeConversation(windowId)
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
        activeHandle()?.resetToLive()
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
        activeHandle()?.resetToLive()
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
            val handle = ensureConversationHandle(conv.deviceId, conv.sessionId) ?: return
            host.activeConversationSyncPhase = handle.beginForegroundResume(
                hasExistingSnapshot = true,
                streamAlive = isConversationStreamLive,
            )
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
            val handle = ensureConversationHandle(deviceId, sessionId) ?: return
            host.activeConversationSyncPhase = handle.beginForegroundResume(
                hasExistingSnapshot = host.activeSnapshotRaw != null,
                streamAlive = false,
            )
            startWatch(deviceId, sessionId, resetState = false)
        } else if (
            !isConversationStreamLive ||
            (host.activeSnapshotRaw != null && awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS && !syncedSinceResume)
        ) {
            if (host.activeSnapshotRaw != null) {
                val handle = ensureConversationHandle(deviceId, sessionId) ?: return
                host.activeConversationSyncPhase = handle.beginForegroundResume(
                    hasExistingSnapshot = true,
                    streamAlive = isConversationStreamLive,
                )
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
            val handle = ensureConversationHandle(conv.deviceId, conv.sessionId) ?: return
            host.activeConversationSyncPhase = handle.beginManualReconnect(
                hasExistingSnapshot = host.activeSnapshotRaw != null,
            )
            startWatch(conv.deviceId, conv.sessionId, resetState = false)
        } else if (!isConversationWatchRunning || isConversationInRetryBackoff || host.activeConversationStale) {
            startWatch(conv.deviceId, conv.sessionId, resetState = false)
        }
    }

    fun startWatch(deviceId: String, sessionId: String, resetState: Boolean) {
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

        val handle = if (resetState) {
            host.conversationSyncService.openConversation(
                deviceId = deviceId,
                sessionId = sessionId,
                windowId = windowId,
            )
        } else {
            ensureConversationHandle(deviceId, sessionId)
        }
        if (handle == null) {
            currentWatchScope = null
            isConversationWatchRunning = false
            return
        }

        handle.syncClearSlot.clear()
        val launched = handle.watchSlot.replace(
            parent = handle.scope,
            name = "watch",
        ) { watchScope ->
            runWatchLoop(handle, watchScope, deviceId, sessionId)
        }
        if (launched == null) {
            currentWatchScope = null
            isConversationWatchRunning = false
            return
        }
        if (handle.watchSlot.currentScope === launched) {
            currentWatchScope = launched
            isConversationWatchRunning = true
        }
        launched.onAbort {
            if (currentWatchScope === launched) {
                currentWatchScope = null
                isConversationStreamLive = false
                isConversationWatchRunning = false
                isConversationInRetryBackoff = false
            }
        }

        if (preservedTodoSlotId != null) {
            startWatchingTodoSlot(preservedTodoSlotId)
        }
    }

    private suspend fun runWatchLoop(
        handle: ActiveConversationHandle,
        watchScope: Scope,
        deviceId: String,
        sessionId: String,
    ) {
        currentWatchScope = watchScope
        isConversationWatchRunning = true
        try {
            if (host.isDeviceKnownOffline(deviceId)) {
                if (watchScope.isDisposed || !handle.isLive) return
                if (!host.activeConversationStale) host.activeConversationStale = true
                val phase = handle.resetToLive()
                if (host.activeConversationSyncPhase != phase) {
                    host.activeConversationSyncPhase = phase
                }
                if (host.activeSession == null) {
                    host.activeLoadState = AapLoadState(
                        state = "failed",
                        error = AapDomainError(code = "device_offline", message = l10n("设备当前离线"), retryable = true),
                    )
                }
                return
            }

            val backoff = handle.makeWatchBackoff(
                policy = WatchRetryPolicy.Default,
                jitterProvider = { jitterMs() },
            )
            var consecutiveFailures = 0

            while (watchScope.coroutineScope.isActive && !watchScope.isDisposed && handle.isLive) {
                var openedTunnelId: String? = null
                try {
                    val (tunnelId, flow) = host.openSessionWatchStream(deviceId, sessionId)
                    openedTunnelId = tunnelId
                    if (watchScope.isDisposed || !handle.isLive) break
                    backoff.markStreamStarted()
                    isConversationStreamLive = true
                    if (host.activeConversationErrorBanner != null) host.activeConversationErrorBanner = null
                    // Transition Reconnecting -> Syncing(true) (or enter Syncing(false) on warm resync)
                    // and keep the capsule visible until the fresh snapshot actually arrives & settles.
                    val openedPhase = handle.handleStreamOpened(hasExistingSnapshot = host.activeSnapshotRaw != null)
                    if (host.activeConversationSyncPhase != openedPhase) {
                        host.activeConversationSyncPhase = openedPhase
                    }

                    flow.collect { env ->
                        if (watchScope.isDisposed || !handle.isLive) return@collect
                        backoff.reset()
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
                                if (!watchScope.isDisposed && handle.isLive) {
                                    host.activeToolItems = indexed
                                }
                            }
                            if (watchScope.isDisposed || !handle.isLive) return@collect
                            val loadState = env.snapshotMetadata?.load?.state ?: env.load?.state
                            if (handle.handleSnapshotReceived(loadState = loadState)) {
                                scheduleSyncPhaseClear(handle)
                            } else if (host.activeConversationSyncPhase != handle.currentPhase) {
                                host.activeConversationSyncPhase = handle.currentPhase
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
                                if (handle.handleLoadStateEvent(load.state)) {
                                    scheduleSyncPhaseClear(handle)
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
                    if (watchScope.isDisposed || !handle.isLive) break
                    isConversationStreamLive = false
                    // Clean EOF (e.g. tunnel recycled / router restarted): invalidate & immediately reconnect.
                    host.activeConversationSyncPhase = handle.handleTransportDropped(deviceOnline = true)
                    host.invalidateTunnel(deviceId, openedTunnelId)
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (watchScope.isDisposed || !handle.isLive) break
                    isConversationStreamLive = false
                    host.activeConversationSyncPhase = handle.resetToLive()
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
                    if (watchScope.isDisposed || !handle.isLive) break
                    isConversationStreamLive = false
                    consecutiveFailures += 1
                    if (isRetryableTransportError(err)) {
                        openedTunnelId?.let { host.invalidateTunnel(deviceId, it) }
                        if (watchScope.isDisposed || !handle.isLive) break
                    }
                    val deviceOnline = host.isDeviceOnlineOrUnknown(deviceId)
                    val droppedPhase = handle.handleTransportDropped(deviceOnline = deviceOnline)
                    if (host.activeSnapshotRaw != null) {
                        if (host.activeConversationStale != !deviceOnline) host.activeConversationStale = !deviceOnline
                        if (host.activeConversationSyncPhase != droppedPhase) {
                            host.activeConversationSyncPhase = droppedPhase
                        }
                        if (host.activeConversationErrorBanner != null) host.activeConversationErrorBanner = null
                    } else {
                        if (host.activeConversationSyncPhase != droppedPhase) {
                            host.activeConversationSyncPhase = droppedPhase
                        }
                        if (!deviceOnline || consecutiveFailures >= 2) {
                            host.activeConversationErrorBanner = err.message ?: l10n("连接对话失败")
                            if (host.activeSession == null) {
                                host.activeLoadState = AapLoadState(
                                    state = "failed",
                                    error = AapDomainError(
                                        code = "watch_failed",
                                        message = err.message ?: l10n("连接对话失败"),
                                        retryable = true,
                                    ),
                                )
                            }
                        }
                    }
                }

                if (watchScope.isDisposed || !handle.isLive) break
                isConversationInRetryBackoff = true
                handle.clock.sleep(backoff.nextDelayMs(), scope = watchScope)
                if (!watchScope.isDisposed && handle.isLive) {
                    isConversationInRetryBackoff = false
                }
            }
        } finally {
            handle.watchSlot.finish(watchScope)
            if (currentWatchScope === watchScope) {
                currentWatchScope = null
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
    private fun scheduleSyncPhaseClear(handle: ActiveConversationHandle) {
        handle.scheduleSyncClear(delayMs = syncSettleDelayMs) {
            if (activeHandle() === handle &&
                handle.isLive &&
                handle.currentPhase == ConversationSyncPhase.Live &&
                host.activeConversationSyncPhase != ConversationSyncPhase.Live
            ) {
                host.activeConversationSyncPhase = ConversationSyncPhase.Live
            }
        }
    }

    /** Debug-only helper mirroring iOS `AA_DEBUG_PREVIEW_SYNC_PHASE` (`reconnecting | syncing_reconnect | syncing_refresh | cycle`). */
    fun applyDebugSyncPhasePreview(mode: String?) {
        debugSyncPreviewSlot.clear()
        if (!host.isDebugBuild || mode.isNullOrBlank()) {
            host.debugSyncPhaseOverride = null
            return
        }
        val appScope = host.appScope()
        if (appScope.isDisposed) return
        val clock = host.conversationSyncService.clock
        debugSyncPreviewSlot.replace(parent = appScope, name = "debug-sync-preview") { previewScope ->
            when (mode) {
                "reconnecting" -> {
                    clock.sleep(600L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                }
                "syncing_reconnect" -> {
                    clock.sleep(600L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                }
                "syncing_refresh" -> {
                    clock.sleep(600L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = false)
                }
                "cycle" -> {
                    clock.sleep(800L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                    clock.sleep(1_600L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                    clock.sleep(1_600L, scope = previewScope)
                    host.debugSyncPhaseOverride = ConversationSyncPhase.Live
                    clock.sleep(200L, scope = previewScope)
                    host.debugSyncPhaseOverride = null
                }
                else -> host.debugSyncPhaseOverride = null
            }
        }
    }

    fun startWatchingTodoSlot(slotId: String) {
        if (host.debugDemoActive) return
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        activeTodoSlotId = slotId

        // Strictly bind todo slot streaming to a live ActiveConversationHandle (never fall back to
        // accountScope or Scope.root, so switching/exiting or disposed parent can never leak a slot).
        val handle = activeHandle()
        if (handle == null || !handle.isLive) {
            host.activeTodoLoading = false
            host.activeTodoError = null
            return
        }
        host.activeTodoLoading = true
        host.activeTodoError = null
        val launched = handle.todoWatchSlot.replace(
            parent = handle.scope,
            name = "todo-watch:$slotId",
        ) { todoScope ->
            try {
                val flow = host.openSlotWatchStream(conv.deviceId, conv.sessionId, slotId)
                flow.collect { raw ->
                    if (todoScope.isDisposed || !handle.isLive) return@collect
                    host.activeTodoLoading = false
                    host.activeTodoError = null
                    AapChecklistLogic.parseEntries(raw)?.let { host.activeTodoEntries = it }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (todoScope.isDisposed || !handle.isLive) return@replace
                host.activeTodoLoading = false
                host.activeTodoError = err.message ?: l10n("无法加载待办事项")
            } finally {
                handle.todoWatchSlot.finish(todoScope)
            }
        }
        if (launched == null) {
            host.activeTodoLoading = false
        }
    }

    fun stopWatchingTodoSlot() {
        activeTodoSlotId = null
        activeHandle()?.todoWatchSlot?.clear()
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
    }
}
