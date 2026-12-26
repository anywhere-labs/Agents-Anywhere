package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeState
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.SystemClockService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Deterministic unit tests for [ConversationRuntimeController] and [ConversationActionExecutor]
 * verifying `conversationScope` isolation on rapid A -> B conversation switches, `accountScope`
 * sign-out cascade teardown, and foreground connectivity recovery (zero wall-clock sleeps).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationRuntimeControllerTest {

    private inner class FakeHost(dispatcher: CoroutineDispatcher) : ConversationRuntimeHost, ConversationActionHost {
        val rootScope: Scope = Scope.root("app", dispatcher = dispatcher)
        val clock: ClockService = SystemClockService()
        val accountSessionService: AccountSessionService
        override val conversationSyncService: ConversationSyncService

        init {
            mountPeripheralServices(
                rootScope,
                http = MockHttpService(),
                secretStore = InMemorySecretStoreService(),
                clock = clock,
            )
            accountSessionService = AccountSessionService.fromScope(rootScope)
            accountSessionService.rotateAccountScope("cloud:u1")
            conversationSyncService = ConversationSyncService(rootScope, accountSessionService, clock)
        }

        val currentAccountScope: Scope
            get() = accountSessionService.currentAccountScope ?: rootScope

        override fun appScope(): Scope = rootScope
        override fun accountScope(): Scope = currentAccountScope
        override val isDebugBuild: Boolean = true
        override var debugDemoActive: Boolean = false
        override var destination: PrimaryDestination = PrimaryDestination.NewSession()
        override val normalDowngradeBlockedMsg: String = "blocked"

        override var activeSession: AapSession? = null
        override var activeLoadState: AapLoadState? = null
        override var activeInteractions: List<AapInteraction> = emptyList()
        override var activeQueued: List<AapQueuedMessage> = emptyList()
        override var activeSlots: List<AapSlotSummary> = emptyList()
        override var activeSnapshotRaw: JsonElement? = null
        override var activeToolItems: Map<String, JsonElement> = emptyMap()
        override var activeTodoEntries: List<AapChecklistEntry>? = null
        override var activeTodoLoading: Boolean = false
        override var activeTodoError: String? = null
        override var activeConversationStale: Boolean = false
        override var activeConversationSyncPhase: ConversationSyncPhase = ConversationSyncPhase.Live
        override var debugSyncPhaseOverride: ConversationSyncPhase? = null
        override var activeConversationErrorBanner: String? = null
        override var activeHasMore: Boolean = false
        override var sasPairingSheet: SasPairingUiState? = null

        override var isSendingMessage: Boolean = false
        override var isUploadingAttachment: Boolean = false
        override var isContinuingWithProvider: Boolean = false
        override var pendingRecalledDraft: RecalledQueuedDraft? = null
        override var pendingRestoredDraft: PendingRestoredDraft? = null
        override var newConversationOpen: Boolean = false

        val offlineDevices = mutableSetOf<String>()
        val sentWebMessages = mutableListOf<NativeToWebMessage>()
        val invalidatedTunnels = mutableListOf<Pair<String, String?>>()
        val toasts = mutableListOf<Pair<String, String>>()

        var onOpenWatch: suspend (String, String) -> Pair<String, Flow<AapRawWatchEnvelope>> = { _, _ ->
            "tun-default" to flow {}
        }
        var onOpenSlotWatch: suspend (String, String, String) -> Flow<JsonElement> = { _, _, _ -> flow {} }
        var onSetSelections: suspend (String, String, Map<String, AapSelectionUpdate>) -> List<AapSelection> =
            { _, _, _ -> emptyList() }
        var onSendAapMessage: suspend (String, String, List<AapContentPart>, String) -> Unit = { _, _, _, _ -> }
        var onRunAapSessionAction: suspend (String, String, String, String?) -> JsonElement = { _, _, _, _ ->
            buildJsonObject {}
        }
        var onUploadAttachment: suspend (AttachmentUploadInput, String, String?) -> AapContentPart =
            { input, _, _ -> AapContentPart.fileRef(path = "/tmp/${input.filename}", label = input.filename) }

        override fun isDeviceKnownOffline(deviceId: String): Boolean = deviceId in offlineDevices
        override fun isDeviceOnlineOrUnknown(deviceId: String): Boolean = deviceId !in offlineDevices
        override fun resolveDeviceName(deviceId: String): String = "Device($deviceId)"
        override fun recordActiveSessionWatchUpdate(
            deviceId: String,
            previous: AapSession?,
            next: AapSession,
            isSnapshot: Boolean,
        ) = Unit

        override fun seedHistoryReplayNotifications(deviceId: String, sessionId: String, interactionIds: List<String>) =
            Unit

        override fun sendToMainWeb(message: NativeToWebMessage) {
            sentWebMessages += message
        }

        override fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) = Unit

        override suspend fun openSessionWatchStream(
            deviceId: String,
            sessionId: String,
        ): Pair<String, Flow<AapRawWatchEnvelope>> = onOpenWatch(deviceId, sessionId)

        override suspend fun openSlotWatchStream(
            deviceId: String,
            sessionId: String,
            slotId: String,
        ): Flow<JsonElement> = onOpenSlotWatch(deviceId, sessionId, slotId)

        override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
            invalidatedTunnels += deviceId to ifMatching
        }

        override fun isLanDevice(deviceId: String): Boolean = false
        override fun clearManualInterrupt(deviceId: String, sessionId: String) = Unit
        override fun markManualInterrupted(deviceId: String, sessionId: String) = Unit
        override fun extendSendFollowToBottomIfActive() = Unit
        override fun cancelSendFollowToBottom() = Unit
        override fun showToast(message: String, tone: String) {
            toasts += message to tone
        }

        override fun recordFeatureUsed(feature: String) = Unit
        override fun prependSessionAndPersist(deviceId: String, session: AapSession, previewTitle: String?) = Unit
        override fun openConversation(deviceId: String, sessionId: String) {
            destination = PrimaryDestination.Conversation(deviceId, sessionId)
        }

        override fun openNewConversation(deviceId: String?, agentId: String?, cwd: String?) {
            destination = PrimaryDestination.NewSession(deviceId, agentId, cwd)
        }

        override suspend fun uploadAttachment(
            input: AttachmentUploadInput,
            deviceId: String,
            sessionId: String?,
            cwd: String?,
            sourceDeviceName: String,
        ): AapContentPart = onUploadAttachment(input, deviceId, sessionId)

        override suspend fun createAapSession(
            deviceId: String,
            agent: String?,
            cwd: String?,
            selections: Map<String, AapSelectionUpdate>?,
            initialParts: List<AapContentPart>?,
        ): AapSession = makeSession("created")

        override suspend fun sendAapMessage(
            deviceId: String,
            sessionId: String,
            parts: List<AapContentPart>,
            delivery: String,
        ) = onSendAapMessage(deviceId, sessionId, parts, delivery)

        override suspend fun runAapSessionCommand(deviceId: String, sessionId: String, commandId: String, args: String?) =
            Unit

        override suspend fun runAapSessionAction(
            deviceId: String,
            sessionId: String,
            actionId: String,
            input: String?,
        ): JsonElement = onRunAapSessionAction(deviceId, sessionId, actionId, input)

        override suspend fun forkAapSession(deviceId: String, sessionId: String): AapSession = makeSession("forked")
        override suspend fun interruptAapSession(deviceId: String, sessionId: String) = Unit
        override suspend fun interactAapSession(
            deviceId: String,
            sessionId: String,
            interactionId: String,
            actionId: String,
            input: JsonElement?,
        ) = Unit

        override suspend fun setSelections(
            deviceId: String,
            sessionId: String,
            updates: Map<String, AapSelectionUpdate>,
        ): List<AapSelection> = onSetSelections(deviceId, sessionId, updates)

        override suspend fun cancelQueued(deviceId: String, sessionId: String, queueId: String) = Unit
        override suspend fun promoteQueued(deviceId: String, sessionId: String, queueId: String, mode: String) = Unit
        override suspend fun exportSessionContext(
            deviceId: String,
            sessionId: String,
            maxTurns: Int?,
            filters: ExportContextFilters,
        ): ExportSessionContextCallResult = error("unused in unit test")

        override suspend fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String): Boolean = true
    }

    @Test
    fun rapidConversationSwitchDisposesScopeAAndBlocksStaleEvents() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        var now = 1_000L
        val controller = ConversationRuntimeController(
            host = host,
            defaultDispatcher = dispatcher,
            nowMs = { now },
            jitterMs = { 0L },
        )

        val streamA = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        val streamB = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        val streamACancelled = AtomicBoolean(false)

        host.onOpenWatch = { _, sessionId ->
            if (sessionId == "sess-A") {
                "tun-A" to flow {
                    try {
                        streamA.receiveAsFlow().collect { emit(it) }
                    } catch (e: CancellationException) {
                        streamACancelled.set(true)
                        throw e
                    }
                }
            } else {
                "tun-B" to streamB.receiveAsFlow()
            }
        }

        // Open A and emit its initial snapshot.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-A")
        controller.openOrReconnect("dev-1", "sess-A")
        val scopeA = controller.conversationScope
        assertNotNull(scopeA)
        streamA.send(makeSnapshotEnvelope("sess-A", "Session A Title"))
        runCurrent()
        assertEquals("sess-A", host.activeSession?.id)
        assertTrue(controller.isConversationStreamLive)

        // Rapidly switch A -> B.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-B")
        controller.openOrReconnect("dev-1", "sess-B")
        val scopeB = controller.conversationScope
        assertNotNull(scopeB)
        assertTrue(scopeA!!.isDisposed)
        assertTrue(scopeB!!.isLive)
        assertNull(host.activeSession)

        // Attempt to emit stale event on A after switch, plus valid snapshot on B.
        streamA.trySend(makeSnapshotEnvelope("sess-A", "STALE_A_OVERWRITE"))
        streamB.send(makeSnapshotEnvelope("sess-B", "Session B Title"))
        runCurrent()

        assertTrue(streamACancelled.get())
        assertEquals(ScopeState.DISPOSED, scopeA.state)
        assertEquals("sess-B", host.activeSession?.id)
        assertEquals("Session B Title", host.activeSession?.title)
        val webSnapshots = host.sentWebMessages.filterIsInstance<NativeToWebMessage.AapSnapshot>()
        assertEquals(listOf("sess-A", "sess-B"), webSnapshots.map { it.sessionId })

        controller.stopWatch(clearState = true)
        host.rootScope.dispose()
    }

    @Test
    fun inFlightUpdateSelectionOnACancelsOnSwitchToBAndNeverCorruptsB() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })
        val actions = ConversationActionExecutor(host, controller)

        val streamA = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        val streamB = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        host.onOpenWatch = { _, sid ->
            if (sid == "sess-A") "tun-A" to streamA.receiveAsFlow() else "tun-B" to streamB.receiveAsFlow()
        }

        val selectionGateA = CompletableDeferred<List<AapSelection>>()
        val selectionACancelled = AtomicBoolean(false)
        host.onSetSelections = { _, sid, _ ->
            assertEquals("sess-A", sid)
            try {
                selectionGateA.await()
            } catch (e: CancellationException) {
                selectionACancelled.set(true)
                throw e
            }
        }

        // Open A and trigger selection update (stays in-flight on selectionGateA).
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-A")
        controller.openOrReconnect("dev-1", "sess-A")
        streamA.send(makeSnapshotEnvelope("sess-A", "A", modelValue = "model-a-old"))
        runCurrent()

        actions.updateSelection("model", AapSelectionUpdate.Text("model-a-new"))
        runCurrent()
        assertEquals("model-a-new", (host.activeSession?.selections?.first()?.value as? JsonPrimitive)?.content)

        // Switch A -> B BEFORE A's selection RPC completes.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-B")
        controller.openOrReconnect("dev-1", "sess-B")
        streamB.send(makeSnapshotEnvelope("sess-B", "B", modelValue = "model-b"))
        runCurrent()

        selectionGateA.complete(listOf(makeModelSelection("model-a-server")))
        advanceUntilIdle()

        assertTrue(selectionACancelled.get())
        assertEquals("sess-B", host.activeSession?.id)
        assertEquals("model-b", (host.activeSession?.selections?.first()?.value as? JsonPrimitive)?.content)
        assertTrue(host.toasts.isEmpty())

        controller.stopWatch(clearState = true)
        host.rootScope.dispose()
    }

    @Test
    fun accountScopeDisposalCascadesToConversationWatchAndTodoSlot() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })

        val watchCancelled = AtomicBoolean(false)
        val todoCancelled = AtomicBoolean(false)
        val watchEntered = CompletableDeferred<Unit>()
        val todoEntered = CompletableDeferred<Unit>()

        host.onOpenWatch = { _, _ ->
            "tun-1" to flow {
                watchEntered.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    watchCancelled.set(true)
                    throw e
                }
            }
        }
        host.onOpenSlotWatch = { _, _, _ ->
            flow {
                todoEntered.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    todoCancelled.set(true)
                    throw e
                }
            }
        }

        host.destination = PrimaryDestination.Conversation("dev-1", "sess-1")
        controller.openOrReconnect("dev-1", "sess-1")
        controller.startWatchingTodoSlot("todos")
        runCurrent()

        assertTrue(watchEntered.isCompleted)
        assertTrue(todoEntered.isCompleted)
        val convScope = controller.conversationScope!!
        assertTrue(convScope.isLive)

        // Account sign-out disposes accountScope directly without needing manual job bookkeeping.
        host.currentAccountScope.disposeAsync()
        assertTrue(convScope.isDisposed)
        advanceUntilIdle()

        assertTrue(watchCancelled.get())
        assertTrue(todoCancelled.get())
        assertEquals(ScopeState.DISPOSED, convScope.state)
        assertFalse(controller.isConversationWatchRunning)
        assertFalse(controller.isConversationStreamLive)

        host.rootScope.dispose()
    }

    @Test
    fun foregroundPrunedTunnelRecoveryTransitionsSyncPhaseAndSettlesToLive() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        var now = 10_000L
        val controller = ConversationRuntimeController(
            host = host,
            defaultDispatcher = dispatcher,
            nowMs = { now },
            jitterMs = { 0L },
            syncSettleDelayMs = 50L,
        )

        val stream1 = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        val stream2 = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        var openCount = 0
        host.onOpenWatch = { _, _ ->
            openCount += 1
            if (openCount == 1) "tun-1" to stream1.receiveAsFlow() else "tun-2" to stream2.receiveAsFlow()
        }

        host.destination = PrimaryDestination.Conversation("dev-1", "sess-1")
        controller.openOrReconnect("dev-1", "sess-1")
        stream1.send(makeSnapshotEnvelope("sess-1", "Initial"))
        runCurrent()
        assertEquals(ConversationSyncPhase.Live, host.activeConversationSyncPhase)

        // Return from background > 5s with pruned tunnel.
        now = 20_000L
        controller.prepareForForegroundResume(awayDurationMs = 8_000L)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = false), host.activeConversationSyncPhase)

        controller.handleConnectivityRecovery(
            deviceId = "dev-1",
            sessionId = "sess-1",
            deviceTunnelPruned = true,
            awayDurationMs = 8_000L,
        )
        assertEquals(ConversationSyncPhase.Reconnecting, host.activeConversationSyncPhase)

        runCurrent()
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), host.activeConversationSyncPhase)

        // Fresh snapshot arrives -> settles to Live after 50ms.
        now = 20_500L
        stream2.send(makeSnapshotEnvelope("sess-1", "Synced"))
        runCurrent()
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), host.activeConversationSyncPhase)

        advanceTimeBy(50L)
        runCurrent()
        assertEquals(ConversationSyncPhase.Live, host.activeConversationSyncPhase)

        controller.stopWatch(clearState = true)
        host.rootScope.dispose()
    }

    @Test
    fun sendMessageSurvivesConversationSwitchButCancelsOnAccountSignOut() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })
        val actions = ConversationActionExecutor(host, controller)

        val sendGate = CompletableDeferred<Unit>()
        val sendStarted = CompletableDeferred<Unit>()
        val sendCancelled = AtomicBoolean(false)
        val sendCompleted = AtomicBoolean(false)

        host.onSendAapMessage = { _, _, _, _ ->
            sendStarted.complete(Unit)
            try {
                sendGate.await()
                sendCompleted.set(true)
            } catch (e: CancellationException) {
                sendCancelled.set(true)
                throw e
            }
        }

        // Start sending on A, then immediately navigate away to B.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-A")
        controller.openOrReconnect("dev-1", "sess-A")
        actions.sendMessage("hello")
        runCurrent()
        assertTrue(sendStarted.isCompleted)

        host.destination = PrimaryDestination.Conversation("dev-1", "sess-B")
        controller.openOrReconnect("dev-1", "sess-B")
        runCurrent()

        // Navigating to B did NOT cancel the in-flight send on accountScope.
        assertFalse(sendCancelled.get())

        // Signing out (disposing accountScope) DOES cancel the in-flight send immediately.
        host.currentAccountScope.disposeAsync()
        advanceUntilIdle()
        assertTrue(sendCancelled.get())
        assertFalse(sendCompleted.get())

        host.rootScope.dispose()
    }

    @Test
    fun todoSlotWatchDoesNotLeakToAccountScopeWhenConversationNotLiveAndCancelsOnSwitch() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })

        var slotWatchOpens = 0
        val slotWatchCancelled = AtomicBoolean(false)
        val slotWatchStarted = CompletableDeferred<Unit>()
        host.onOpenWatch = { _, _ -> "tun-1" to flow { CompletableDeferred<Unit>().await() } }
        host.onOpenSlotWatch = { _, _, _ ->
            slotWatchOpens += 1
            flow {
                slotWatchStarted.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    slotWatchCancelled.set(true)
                    throw e
                }
            }
        }

        // Before conversationScope is live, requesting todo slot watch MUST NOT launch on accountScope.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-A")
        controller.startWatchingTodoSlot("todos")
        runCurrent()
        assertEquals(0, slotWatchOpens)
        assertFalse(host.activeTodoLoading)

        // When warm reconnect creates a live conversationScope (resetState = false), preserved todo slot auto-attaches.
        controller.startWatch("dev-1", "sess-A", resetState = false)
        runCurrent()
        assertEquals(1, slotWatchOpens)
        assertTrue(slotWatchStarted.isCompleted)

        // Switching to conversation B cancels A's todo watch cleanly without leaking onto accountScope.
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-B")
        controller.openOrReconnect("dev-1", "sess-B")
        runCurrent()
        assertTrue(slotWatchCancelled.get())
        assertEquals(1, slotWatchOpens)

        controller.stopWatch(clearState = true)
        host.rootScope.dispose()
    }

    @Test
    fun crossAccountSwitchFinallyDoesNotClobberNewAccountsInFlightSendOrContinueFlags() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })
        val actions = ConversationActionExecutor(host, controller)

        val accountAUploadGate = CompletableDeferred<AapContentPart>()
        val accountAUploadEntered = CompletableDeferred<Unit>()
        val accountAContinueGate = CompletableDeferred<JsonElement>()
        val accountAContinueEntered = CompletableDeferred<Unit>()
        val accountBUploadGate = CompletableDeferred<AapContentPart>()
        val accountBContinueGate = CompletableDeferred<JsonElement>()

        host.onUploadAttachment = { input, _, sessionId ->
            if (sessionId == "sess-A") {
                accountAUploadEntered.complete(Unit)
                accountAUploadGate.await()
            } else {
                accountBUploadGate.await()
            }
        }
        host.onRunAapSessionAction = { _, sessionId, _, _ ->
            if (sessionId == "sess-A") {
                accountAContinueEntered.complete(Unit)
                accountAContinueGate.await()
            } else {
                accountBContinueGate.await()
            }
        }

        // Account A starts both sendMessage (with attachment upload) and continueActiveSessionWithProvider.
        host.destination = PrimaryDestination.Conversation("dev-a", "sess-A")
        actions.sendMessage(
            text = "from A",
            attachments = listOf(LocalDraftAttachment(filename = "a.txt", bytes = byteArrayOf(1, 2, 3))),
        )
        actions.continueActiveSessionWithProvider("prov-a", "Provider A")
        runCurrent()
        assertTrue(accountAUploadEntered.isCompleted)
        assertTrue(accountAContinueEntered.isCompleted)
        assertTrue(host.isSendingMessage)
        assertTrue(host.isUploadingAttachment)
        assertTrue(host.isContinuingWithProvider)

        // Switch Account A -> Account B (mirrors AccountLifecycleEngine -> AccountSessionService.rotateAccountScope).
        val accountAScope = host.currentAccountScope
        host.isSendingMessage = false
        host.isUploadingAttachment = false
        host.isContinuingWithProvider = false
        host.accountSessionService.rotateAccountScope("cloud:u2")

        // Account B immediately starts its own sendMessage & continueActiveSessionWithProvider BEFORE A drains.
        host.destination = PrimaryDestination.Conversation("dev-b", "sess-B")
        actions.sendMessage(
            text = "from B",
            attachments = listOf(LocalDraftAttachment(filename = "b.txt", bytes = byteArrayOf(4, 5, 6))),
        )
        actions.continueActiveSessionWithProvider("prov-b", "Provider B")
        runCurrent()

        // Account A's cancelled coroutines have now executed `finally` blocks, yet Account B's flags remain intact.
        assertEquals(ScopeState.DISPOSED, accountAScope.state)
        assertTrue(host.isSendingMessage)
        assertTrue(host.isUploadingAttachment)
        assertTrue(host.isContinuingWithProvider)

        // Complete Account B cleanly -> flags reset to false.
        accountBUploadGate.complete(AapContentPart.fileRef(path = "/tmp/b.txt", label = "b.txt"))
        accountBContinueGate.complete(buildJsonObject {})
        advanceUntilIdle()
        assertFalse(host.isSendingMessage)
        assertFalse(host.isUploadingAttachment)
        assertFalse(host.isContinuingWithProvider)

        host.rootScope.dispose()
    }

    @Test
    fun disposedAccountScopeRefusesConversationOpenAndCreatesZeroOrphanScopesOrTasks() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        val controller = ConversationRuntimeController(host, defaultDispatcher = dispatcher, jitterMs = { 0L })

        var watchOpens = 0
        var todoOpens = 0
        host.onOpenWatch = { _, _ ->
            watchOpens += 1
            "tun-orphan" to flow { CompletableDeferred<Unit>().await() }
        }
        host.onOpenSlotWatch = { _, _, _ ->
            todoOpens += 1
            flow { CompletableDeferred<Unit>().await() }
        }

        // Dispose accountScope before opening any conversation -> controller MUST stay inert (zero orphan Scope.root!).
        host.currentAccountScope.disposeAsync()
        host.destination = PrimaryDestination.Conversation("dev-1", "sess-orphan")
        controller.openOrReconnect("dev-1", "sess-orphan")
        controller.startWatchingTodoSlot("todos")
        controller.reconnectActiveConversation(force = true)
        runCurrent()

        assertNull(controller.conversationScope)
        assertEquals(0, host.conversationSyncService.activeConversationCount)
        assertFalse(controller.isConversationWatchRunning)
        assertFalse(controller.isConversationStreamLive)
        assertEquals(0, watchOpens)
        assertEquals(0, todoOpens)

        host.rootScope.dispose()
    }

    @Test
    fun multiWindowControllersIsolateSwitchesAndCascadeTogetherOnAccountRotation() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val hostPrimary = FakeHost(dispatcher)
        val controllerPrimary = ConversationRuntimeController(
            host = hostPrimary,
            defaultDispatcher = dispatcher,
            jitterMs = { 0L },
            windowId = ConversationSyncService.DEFAULT_WINDOW_ID,
        )
        // Secondary window shares the SAME AccountSessionService + ConversationSyncService under appScope.
        val controllerAux = ConversationRuntimeController(
            host = hostPrimary,
            defaultDispatcher = dispatcher,
            jitterMs = { 0L },
            windowId = "window-2",
        )

        val primaryACancelled = AtomicBoolean(false)
        val auxBCancelled = AtomicBoolean(false)
        val primaryAEntered = CompletableDeferred<Unit>()
        val auxBEntered = CompletableDeferred<Unit>()

        hostPrimary.onOpenWatch = { _, sessionId ->
            when (sessionId) {
                "sess-A" -> "tun-A" to flow {
                    primaryAEntered.complete(Unit)
                    try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                        primaryACancelled.set(true); throw e
                    }
                }
                "sess-B" -> "tun-B" to flow {
                    auxBEntered.complete(Unit)
                    try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                        auxBCancelled.set(true); throw e
                    }
                }
                else -> "tun-C" to flow { CompletableDeferred<Unit>().await() }
            }
        }

        controllerPrimary.openOrReconnect("dev-1", "sess-A")
        controllerAux.openOrReconnect("dev-2", "sess-B")
        runCurrent()
        assertTrue(primaryAEntered.isCompleted)
        assertTrue(auxBEntered.isCompleted)
        assertEquals(setOf("primary", "window-2"), hostPrimary.conversationSyncService.activeWindowIds)

        val scopeA = controllerPrimary.conversationScope!!
        val scopeB = controllerAux.conversationScope!!

        // Switching primary A -> C disposes ONLY A; window-2 (B) remains live untouched!
        controllerPrimary.openOrReconnect("dev-1", "sess-C")
        runCurrent()
        assertTrue(scopeA.isDisposed)
        assertTrue(primaryACancelled.get())
        assertTrue(scopeB.isLive)
        assertFalse(auxBCancelled.get())
        assertTrue(controllerAux.isConversationWatchRunning)

        val scopeC = controllerPrimary.conversationScope!!
        assertTrue(scopeC.isLive)

        // Account rotation cascades teardown to BOTH primary (C) and window-2 (B) atomically.
        hostPrimary.accountSessionService.rotateAccountScope("cloud:u2")
        advanceUntilIdle()
        assertTrue(scopeC.isDisposed)
        assertTrue(scopeB.isDisposed)
        assertTrue(auxBCancelled.get())
        assertEquals(0, hostPrimary.conversationSyncService.activeConversationCount)
        assertFalse(controllerPrimary.isConversationWatchRunning)
        assertFalse(controllerAux.isConversationWatchRunning)

        hostPrimary.rootScope.dispose()
    }

    @Test
    fun accountSessionRotationCancelsPendingSyncClearTimerWatchAndTodoSlot() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeHost(dispatcher)
        var now = 10_000L
        val controller = ConversationRuntimeController(
            host = host,
            defaultDispatcher = dispatcher,
            nowMs = { now },
            jitterMs = { 0L },
            syncSettleDelayMs = 50L,
        )

        val stream = Channel<AapRawWatchEnvelope>(Channel.UNLIMITED)
        val todoCancelled = AtomicBoolean(false)
        host.onOpenWatch = { _, _ -> "tun-1" to stream.receiveAsFlow() }
        host.onOpenSlotWatch = { _, _, _ ->
            flow {
                try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                    todoCancelled.set(true); throw e
                }
            }
        }

        host.destination = PrimaryDestination.Conversation("dev-1", "sess-1")
        controller.openOrReconnect("dev-1", "sess-1")
        stream.send(makeSnapshotEnvelope("sess-1", "Initial"))
        controller.startWatchingTodoSlot("todos")
        runCurrent()

        // Enter manual reconnect -> snapshot arrives -> 50ms sync-clear timer is pending.
        controller.reconnectActiveConversation(force = true)
        runCurrent()
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), host.activeConversationSyncPhase)
        stream.send(makeSnapshotEnvelope("sess-1", "Fresh"))
        runCurrent()
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), host.activeConversationSyncPhase)

        // Rotate account before 50ms elapses -> cancels watch, todo, AND pending sync-clear timer cleanly.
        val convScope = controller.conversationScope!!
        host.accountSessionService.rotateAccountScope("signed_out")
        // Sentinel phase proves the cancelled 50ms sync-clear timer NEVER fires late after rotation.
        host.activeConversationSyncPhase = ConversationSyncPhase.Reconnecting
        advanceTimeBy(100L)
        advanceUntilIdle()

        assertTrue(convScope.isDisposed)
        assertTrue(todoCancelled.get())
        assertEquals(ScopeState.DISPOSED, convScope.state)
        assertNull(controller.conversationScope)
        assertFalse(controller.isConversationWatchRunning)
        assertEquals(ConversationSyncPhase.Reconnecting, host.activeConversationSyncPhase)

        host.rootScope.dispose()
    }

    private fun makeModelSelection(value: String): AapSelection = AapSelection(
        id = "model",
        kind = "single",
        role = "model",
        label = "模型",
        value = JsonPrimitive(value),
        options = listOf(
            AapSelectionOption("model-a-old", "A Old"),
            AapSelectionOption("model-a-new", "A New"),
            AapSelectionOption("model-b", "B"),
        ),
    )

    private fun makeSession(id: String, title: String = "Title", modelValue: String = "model-a-old"): AapSession =
        AapSession(
            id = id,
            agent = AapAgentRef("claude", "Claude Code"),
            title = title,
            cwd = "/work",
            status = "idle",
            createdAt = "2026-12-25T00:00:00Z",
            updatedAt = "2026-12-25T00:00:00Z",
            selections = listOf(makeModelSelection(modelValue)),
        )

    private fun makeSnapshotEnvelope(
        sessionId: String,
        title: String,
        modelValue: String = "model-a-old",
    ): AapRawWatchEnvelope {
        val raw = buildJsonObject {
            put("type", "snapshot")
            put(
                "snapshot",
                buildJsonObject {
                    put("has_more", false)
                    put("turns", JsonArray(emptyList()))
                },
            )
        }
        return AapRawWatchEnvelope(
            type = "snapshot",
            raw = raw,
            session = makeSession(sessionId, title, modelValue),
            load = AapLoadState(state = "ready"),
        )
    }
}
