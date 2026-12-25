package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AccountSessionStateMachine
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.bridge.BridgeTerminalDuplex
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.DeviceTrustEvaluator
import dev.agentsanywhere.v3.core.security.DeviceTrustInput
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.PinnedTrustSnapshot
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ActiveConversationHandle
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.ConversationSyncStateMachine
import dev.agentsanywhere.v3.core.sync.WatchBackoffController
import dev.agentsanywhere.v3.core.sync.WatchErrorClassifier
import dev.agentsanywhere.v3.core.sync.WatchErrorKind
import dev.agentsanywhere.v3.core.sync.WatchRetryPolicy
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DeviceTopologyStateMachine
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.RelayedLanPeerInput
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Golden contract test locking Android `:core` Layer 4 state machines 1:1 against
 * `alpha/contracts/aa-v3/native-state-machines.json` (mirrored by iOS `NativeStateMachineContractTests.swift`).
 */
class NativeStateMachineContractTest {

    private fun loadContractRoot(): JsonObject {
        val propDir = System.getProperty("aa.contracts")
        val candidates = buildList {
            if (!propDir.isNullOrBlank()) {
                add(File(propDir, "native-state-machines.json"))
            }
            var dir: File? = File(System.getProperty("user.dir")).canonicalFile
            repeat(6) {
                val cur = dir
                if (cur != null) {
                    add(File(cur, "contracts/aa-v3/native-state-machines.json"))
                    add(File(cur, "alpha/contracts/aa-v3/native-state-machines.json"))
                    dir = cur.parentFile
                }
            }
        }
        val file = candidates.firstOrNull { it.isFile }
            ?: error("Could not locate native-state-machines.json from aa.contracts=$propDir user.dir=${System.getProperty("user.dir")}")
        return Json.parseToJsonElement(file.readText()).jsonObject
    }

    @Test
    fun `conversation_sync golden vectors match ConversationSyncStateMachine 1 to 1`() {
        val root = loadContractRoot()
        assertEquals(1, root.getValue("version").jsonPrimitive.int)
        val scenarios = root.getValue("conversation_sync").jsonArray
        assertTrue(scenarios.size >= 5, "Expected >= 5 conversation_sync scenarios, got ${scenarios.size}")

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val sm = ConversationSyncStateMachine()
            for ((index, stepEl) in steps.withIndex()) {
                val step = stepEl.jsonObject
                val event = step.getValue("event").jsonPrimitive.content
                val settled: Boolean = when (event) {
                    "begin_foreground_resume" -> {
                        sm.beginForegroundResume(
                            hasExistingSnapshot = step.getValue("has_existing_snapshot").jsonPrimitive.boolean,
                            streamAlive = step.getValue("stream_alive").jsonPrimitive.boolean,
                        )
                        false
                    }
                    "begin_manual_reconnect" -> {
                        sm.beginManualReconnect(
                            hasExistingSnapshot = step.getValue("has_existing_snapshot").jsonPrimitive.boolean,
                        )
                        false
                    }
                    "handle_stream_opened" -> {
                        sm.handleStreamOpened(
                            hasExistingSnapshot = step.getValue("has_existing_snapshot").jsonPrimitive.boolean,
                        )
                        false
                    }
                    "handle_snapshot_received" -> {
                        val lsEl = step["load_state"]
                        val loadState = if (lsEl == null || lsEl is JsonNull) null else lsEl.jsonPrimitive.content
                        sm.handleSnapshotReceived(loadState)
                    }
                    "handle_load_state_event" -> {
                        sm.handleLoadStateEvent(step.getValue("load_state").jsonPrimitive.content)
                    }
                    "handle_transport_dropped" -> {
                        sm.handleTransportDropped(
                            deviceOnline = step.getValue("device_online").jsonPrimitive.boolean,
                        )
                        false
                    }
                    "reset_to_live" -> {
                        sm.resetToLive()
                        false
                    }
                    else -> error("Unknown conversation_sync event: $event")
                }

                val expect = step.getValue("expect").jsonObject
                val label = "conversation_sync[$name]#$index($event)"
                val (phaseWire, afterReconnect) = when (val p = sm.phase) {
                    ConversationSyncPhase.Live -> "live" to false
                    ConversationSyncPhase.Reconnecting -> "reconnecting" to false
                    is ConversationSyncPhase.Syncing -> "syncing" to p.afterReconnect
                }
                assertEquals(expect.getValue("phase").jsonPrimitive.content, phaseWire, "$label phase")
                assertEquals(expect.getValue("after_reconnect").jsonPrimitive.boolean, afterReconnect, "$label after_reconnect")
                assertEquals(expect.getValue("awaiting_fresh_snapshot").jsonPrimitive.boolean, sm.awaitingFreshSnapshot, "$label awaiting_fresh_snapshot")
                assertEquals(expect.getValue("is_visible_banner").jsonPrimitive.boolean, sm.phase.isVisibleBanner, "$label is_visible_banner")
                assertEquals(expect.getValue("shows_retry_action").jsonPrimitive.boolean, sm.phase.showsRetryAction, "$label shows_retry_action")
                assertEquals(expect.getValue("settled").jsonPrimitive.boolean, settled, "$label settled")
            }
        }
    }

    @Test
    fun `device_topology_route golden vectors match DeviceTopologyStateMachine 1 to 1`() {
        val root = loadContractRoot()
        val scenarios = root.getValue("device_topology_route").jsonArray
        assertTrue(scenarios.size >= 3, "Expected >= 3 device_topology_route scenarios, got ${scenarios.size}")

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val sm = DeviceTopologyStateMachine()
            for ((index, stepEl) in steps.withIndex()) {
                val step = stepEl.jsonObject
                val event = step.getValue("event").jsonPrimitive.content
                val transition = when (event) {
                    "set_cloud_devices" -> sm.setCloudDevices(
                        step.getValue("devices").jsonArray.map { d ->
                            val o = d.jsonObject
                            CloudDeviceInput(
                                deviceId = o.getValue("device_id").jsonPrimitive.content,
                                online = o.getValue("online").jsonPrimitive.boolean,
                            )
                        },
                    )
                    "set_direct_lan_devices" -> sm.setDirectLanDevices(
                        step.getValue("devices").jsonArray.map { d ->
                            val o = d.jsonObject
                            DirectLanDeviceInput(
                                deviceId = o.getValue("device_id").jsonPrimitive.content,
                                reachable = o.getValue("reachable").jsonPrimitive.boolean,
                            )
                        },
                    )
                    "set_relayed_lan_peers" -> sm.setRelayedLanPeers(
                        step.getValue("peers").jsonArray.map { p ->
                            val o = p.jsonObject
                            RelayedLanPeerInput(
                                deviceId = o.getValue("device_id").jsonPrimitive.content,
                                relayHostId = o.getValue("relay_host_id").jsonPrimitive.content,
                                reachable = o.getValue("reachable").jsonPrimitive.boolean,
                            )
                        },
                    )
                    "set_anti_detour_blocked" -> sm.setAntiDetourBlocked(
                        deviceId = step.getValue("device_id").jsonPrimitive.content,
                        blocked = step.getValue("blocked").jsonPrimitive.boolean,
                    )
                    "reset_account" -> sm.resetAccount()
                    else -> error("Unknown device_topology_route event: $event")
                }

                val expect = step.getValue("expect").jsonObject
                val label = "device_topology_route[$name]#$index($event)"
                val expectedRoutes = expect.getValue("routes").jsonObject.mapValues { it.value.jsonPrimitive.content }
                val actualRoutes = transition.routes.mapValues { it.value.wireValue }
                assertEquals(expectedRoutes, actualRoutes, "$label routes")

                val expectedActive = expect.getValue("active_device_ids").jsonArray.map { it.jsonPrimitive.content }
                assertEquals(expectedActive, transition.activeDeviceIds.toList(), "$label active_device_ids")

                val expectedChanged = expect.getValue("changed_device_ids").jsonArray.map { it.jsonPrimitive.content }
                assertEquals(expectedChanged, transition.changedDeviceIds.toList(), "$label changed_device_ids")
            }
        }
    }

    @Test
    fun `account_session_lifecycle golden vectors match AccountSessionStateMachine 1 to 1`() {
        val root = loadContractRoot()
        val scenarios = root.getValue("account_session_lifecycle").jsonArray
        assertTrue(scenarios.size >= 5, "Expected >= 5 account_session_lifecycle scenarios, got ${scenarios.size}")

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val freshMarginMs = scenario.getValue("fresh_margin_ms").jsonPrimitive.long
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val sm = AccountSessionStateMachine(freshMarginMs = freshMarginMs)
            for ((index, stepEl) in steps.withIndex()) {
                val step = stepEl.jsonObject
                val event = step.getValue("event").jsonPrimitive.content
                val decision = when (event) {
                    "request_access_token" -> sm.requestAccessToken(
                        nowMs = step.getValue("now_ms").jsonPrimitive.long,
                        forceRefresh = step.getValue("force_refresh").jsonPrimitive.boolean,
                    )
                    "sign_in_succeeded" -> {
                        val actEl = step["activate_immediately"]
                        val activateImmediately = if (actEl == null || actEl is JsonNull) true else actEl.jsonPrimitive.boolean
                        sm.signInSucceeded(
                            serverUrl = step.getValue("server_url").jsonPrimitive.content,
                            userId = step.getValue("user_id").jsonPrimitive.content,
                            ttlMs = step.getValue("ttl_ms").jsonPrimitive.long,
                            nowMs = step.getValue("now_ms").jsonPrimitive.long,
                            activateImmediately = activateImmediately,
                        )
                    }
                    "enter_signed_in_workspace" -> sm.enterSignedInWorkspace()
                    "enter_lan_mode" -> sm.enterLanMode()
                    "exit_lan_mode" -> sm.exitLanMode()
                    "rotate_scope" -> sm.rotateScope(step.getValue("label").jsonPrimitive.content)
                    "refresh_succeeded" -> sm.refreshSucceeded(
                        ttlMs = step.getValue("ttl_ms").jsonPrimitive.long,
                        nowMs = step.getValue("now_ms").jsonPrimitive.long,
                    )
                    "refresh_failed" -> {
                        val codeEl = step["status_code"]
                        val statusCode = if (codeEl == null || codeEl is JsonNull) null else codeEl.jsonPrimitive.int
                        sm.refreshFailed(statusCode = statusCode)
                    }
                    "sign_out" -> sm.signOut()
                    else -> error("Unknown account_session_lifecycle event: $event")
                }

                val expect = step.getValue("expect").jsonObject
                val label = "account_session_lifecycle[$name]#$index($event)"
                assertEquals(expect.getValue("action").jsonPrimitive.content, decision.action.wireValue, "$label action")
                assertEquals(expect.getValue("status").jsonPrimitive.content, decision.snapshot.status.wireValue, "$label status")
                assertEquals(expect.getValue("account_epoch").jsonPrimitive.long, decision.snapshot.accountEpoch, "$label account_epoch")
                val expectedKeyEl = expect["account_scope_key"]
                val expectedKey = if (expectedKeyEl == null || expectedKeyEl is JsonNull) null else expectedKeyEl.jsonPrimitive.content
                assertEquals(expectedKey, decision.snapshot.accountScopeKey, "$label account_scope_key")
                assertEquals(expect.getValue("refresh_in_flight").jsonPrimitive.boolean, decision.snapshot.refreshInFlight, "$label refresh_in_flight")
            }
        }
    }

    @Test
    fun `device_trust_policy golden vectors match DeviceTrustEvaluator 1 to 1`() {
        val root = loadContractRoot()
        val cases = root.getValue("device_trust_policy").jsonArray
        assertTrue(cases.size >= 10, "Expected >= 10 device_trust_policy cases, got ${cases.size}")

        for (caseEl in cases) {
            val item = caseEl.jsonObject
            val name = item.getValue("name").jsonPrimitive.content
            val inputObj = item.getValue("input").jsonObject
            val expect = item.getValue("expect").jsonObject

            val modeHintEl = inputObj["mode_hint"]
            val modeHint = if (modeHintEl == null || modeHintEl is JsonNull) null else modeHintEl.jsonPrimitive.content
            val keyHintEl = inputObj["e2e_public_key_hint"]
            val keyHint = if (keyHintEl == null || keyHintEl is JsonNull) null else keyHintEl.jsonPrimitive.content
            val pinnedEl = inputObj["pinned_trust"]
            val pinned = if (pinnedEl == null || pinnedEl is JsonNull) {
                null
            } else {
                val pObj = pinnedEl.jsonObject
                PinnedTrustSnapshot(
                    devicePub = pObj.getValue("device_pub").jsonPrimitive.content,
                    requireE2ee = pObj.getValue("require_e2ee").jsonPrimitive.boolean,
                )
            }

            val decision = DeviceTrustEvaluator.evaluate(
                DeviceTrustInput(
                    deviceId = inputObj.getValue("device_id").jsonPrimitive.content,
                    presence = inputObj.getValue("presence").jsonPrimitive.content,
                    modeHint = modeHint,
                    e2ePublicKeyHint = keyHint,
                    connectionKind = DeviceTrustConnectionKind.fromWire(
                        inputObj.getValue("connection_kind").jsonPrimitive.content,
                    ),
                    lanDirectRevoked = inputObj.getValue("lan_direct_revoked").jsonPrimitive.boolean,
                    lanRelayHostAccessible = inputObj.getValue("lan_relay_host_accessible").jsonPrimitive.boolean,
                    pinnedTrust = pinned,
                ),
            )

            val label = "device_trust_policy[$name]"
            assertEquals(expect.getValue("paired").jsonPrimitive.boolean, decision.paired, "$label paired")
            assertEquals(expect.getValue("normal_downgraded").jsonPrimitive.boolean, decision.normalDowngraded, "$label normal_downgraded")
            assertEquals(expect.getValue("key_mismatch").jsonPrimitive.boolean, decision.keyMismatch, "$label key_mismatch")
            assertEquals(expect.getValue("downgraded").jsonPrimitive.boolean, decision.downgraded, "$label downgraded")
            assertEquals(expect.getValue("accessible").jsonPrimitive.boolean, decision.accessible, "$label accessible")
            assertEquals(expect.getValue("needs_pairing").jsonPrimitive.boolean, decision.needsPairing, "$label needs_pairing")
            assertEquals(expect.getValue("isolated_sidebar").jsonPrimitive.boolean, decision.isolatedSidebar, "$label isolated_sidebar")
        }
    }

    @Test
    fun `conversation_session_scope golden vectors match ConversationSyncService 1 to 1`() {
        val root = loadContractRoot()
        val scenarios = root.getValue("conversation_session_scope").jsonArray
        assertTrue(scenarios.size >= 3, "Expected >= 3 conversation_session_scope scenarios, got ${scenarios.size}")

        fun phaseWire(phase: ConversationSyncPhase): String = when (phase) {
            ConversationSyncPhase.Live -> "live"
            ConversationSyncPhase.Reconnecting -> "reconnecting"
            is ConversationSyncPhase.Syncing -> "syncing"
        }

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val appScope = Scope.root("contract-app-$name")
            val clock = FakeClockService()
            mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), clock)
            val accountSession = AccountSessionService.fromScope(appScope)
            val svc = ConversationSyncService(appScope, accountSession, clock)
            val refs = HashMap<String, ActiveConversationHandle?>()

            try {
                for ((index, stepEl) in steps.withIndex()) {
                    val step = stepEl.jsonObject
                    val event = step.getValue("event").jsonPrimitive.content
                    val expect = step.getValue("expect").jsonObject
                    val label = "conversation_session_scope[$name]#$index($event)"

                    when (event) {
                        "account_rotate" -> {
                            accountSession.rotateAccountScope(step.getValue("label").jsonPrimitive.content)
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "dispose_account_scope" -> {
                            accountSession.currentAccountScope?.disposeAsync()
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "dispose_app_scope" -> {
                            appScope.disposeAsync()
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "open_conversation" -> {
                            val windowId = step.getValue("window_id").jsonPrimitive.content
                            val handle = svc.openConversation(
                                deviceId = step.getValue("device_id").jsonPrimitive.content,
                                sessionId = step.getValue("session_id").jsonPrimitive.content,
                                windowId = windowId,
                            )
                            step["ref"]?.jsonPrimitive?.content?.let { refs[it] = handle }
                            assertEquals(expect.getValue("opened").jsonPrimitive.boolean, handle != null, "$label opened")
                            assertEquals(
                                expect.getValue("phase").jsonPrimitive.content,
                                phaseWire(handle?.currentPhase ?: ConversationSyncPhase.Live),
                                "$label phase",
                            )
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "begin_manual_reconnect" -> {
                            val windowId = step.getValue("window_id").jsonPrimitive.content
                            val phase = svc.conversation(windowId)
                                ?.beginManualReconnect(step.getValue("has_existing_snapshot").jsonPrimitive.boolean)
                                ?: ConversationSyncPhase.Live
                            assertEquals(expect.getValue("phase").jsonPrimitive.content, phaseWire(phase), "$label phase")
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "stale_handle_snapshot" -> {
                            val ref = step.getValue("ref").jsonPrimitive.content
                            val handle = requireNotNull(refs[ref]) { "$label missing ref $ref" }
                            val lsEl = step["load_state"]
                            val loadState = if (lsEl == null || lsEl is JsonNull) null else lsEl.jsonPrimitive.content
                            val settled = handle.handleSnapshotReceived(loadState)
                            val scheduled = handle.scheduleSyncClear {} != null
                            val checkWin = step.getValue("check_window_id").jsonPrimitive.content
                            assertEquals(expect.getValue("handle_live").jsonPrimitive.boolean, handle.isLive, "$label handle_live")
                            assertEquals(expect.getValue("settled").jsonPrimitive.boolean, settled, "$label settled")
                            assertEquals(expect.getValue("scheduled_clear").jsonPrimitive.boolean, scheduled, "$label scheduled_clear")
                            assertEquals(
                                expect.getValue("window_phase").jsonPrimitive.content,
                                phaseWire(svc.conversation(checkWin)?.currentPhase ?: ConversationSyncPhase.Live),
                                "$label window_phase",
                            )
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "close_conversation" -> {
                            val windowId = step.getValue("window_id").jsonPrimitive.content
                            val matchingRef = step["if_matching_ref"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
                            val matchingHandle = matchingRef?.let { refs[it] }
                            svc.closeConversation(windowId = windowId, ifMatching = matchingHandle)
                            assertEquals(expect.getValue("active_count").jsonPrimitive.int, svc.activeConversationCount, "$label active_count")
                            assertEquals(
                                expect.getValue("live_windows").jsonArray.map { it.jsonPrimitive.content },
                                svc.activeWindowIds.sorted(),
                                "$label live_windows",
                            )
                        }
                        "check_handle" -> {
                            val ref = step.getValue("ref").jsonPrimitive.content
                            val handle = requireNotNull(refs[ref]) { "$label missing ref $ref" }
                            assertEquals(expect.getValue("handle_live").jsonPrimitive.boolean, handle.isLive, "$label handle_live")
                            assertEquals(expect.getValue("phase").jsonPrimitive.content, phaseWire(handle.currentPhase), "$label phase")
                        }
                        else -> error("Unknown conversation_session_scope event: $event")
                    }
                }
            } finally {
                appScope.disposeAsync()
            }
        }
    }

    @Test
    fun `device_scope_lifecycle golden vectors match DeviceTopologyService and WorkspaceSyncService 1 to 1`() = runBlocking {
        val root = loadContractRoot()
        val scenarios = root.getValue("device_scope_lifecycle").jsonArray
        assertTrue(scenarios.size >= 3, "Expected >= 3 device_scope_lifecycle scenarios, got ${scenarios.size}")

        class ContractNoopRpc : MeshCallRpc {
            override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            override suspend fun unary(service: String, method: String, request: JsonElement, options: CallOptions): JsonElement =
                JsonObject(emptyMap())
            override fun serverStream(service: String, method: String, request: JsonElement, options: CallOptions): Flow<JsonElement> =
                emptyFlow()
            override suspend fun clientStream(
                service: String,
                method: String,
                request: JsonElement,
                items: Flow<JsonElement>,
                options: CallOptions,
            ): JsonElement = JsonObject(emptyMap())
            override suspend fun duplex(
                service: String,
                method: String,
                request: JsonElement,
                options: CallOptions,
            ): DuplexCall<JsonElement, JsonElement> = error("unused")
            override fun withOptions(options: CallOptions): MeshCallRpc = this
        }

        suspend fun awaitPendingSleeps(clock: FakeClockService, expected: Int) {
            withTimeout(3_000L) {
                while (clock.pendingSleepCount != expected) {
                    yield()
                }
            }
        }

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val appScope = Scope.root("contract-dev-$name")
            val clock = FakeClockService()
            mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), clock)
            val accountSession = AccountSessionService.fromScope(appScope)
            val topology = DeviceTopologyService(appScope, accountSession) { ContractNoopRpc() }
            val workspaceSync = WorkspaceSyncService(appScope, accountSession, topology, clock)
            val refs = HashMap<String, Scope>()
            val cacheSaveCompleted = AtomicInteger(0)

            try {
                for ((index, stepEl) in steps.withIndex()) {
                    val step = stepEl.jsonObject
                    val event = step.getValue("event").jsonPrimitive.content
                    val expect = step.getValue("expect").jsonObject
                    val label = "device_scope_lifecycle[$name]#$index($event)"

                    when (event) {
                        "account_rotate" -> {
                            accountSession.rotateAccountScope(step.getValue("label").jsonPrimitive.content)
                        }
                        "reconcile_topology" -> {
                            val cloud = step.getValue("cloud").jsonArray.map {
                                val obj = it.jsonObject
                                CloudDeviceInput(obj.getValue("device_id").jsonPrimitive.content, obj.getValue("online").jsonPrimitive.boolean)
                            }
                            val directLan = step.getValue("direct_lan").jsonArray.map {
                                val obj = it.jsonObject
                                DirectLanDeviceInput(obj.getValue("device_id").jsonPrimitive.content, obj.getValue("reachable").jsonPrimitive.boolean)
                            }
                            val relayedLan = step.getValue("relayed_lan").jsonArray.map {
                                val obj = it.jsonObject
                                RelayedLanPeerInput(
                                    deviceId = obj.getValue("device_id").jsonPrimitive.content,
                                    relayHostId = obj.getValue("relay_host_id").jsonPrimitive.content,
                                    reachable = obj.getValue("reachable").jsonPrimitive.boolean,
                                )
                            }
                            topology.reconcileTopology(cloud, directLan, relayedLan)
                            step["capture_ref"]?.jsonObject?.forEach { (devId, refEl) ->
                                val scope = requireNotNull(topology.deviceScope(devId)) { "$label missing deviceScope($devId)" }
                                refs[refEl.jsonPrimitive.content] = scope
                            }
                        }
                        "attach_slots" -> {
                            val devId = step.getValue("device_id").jsonPrimitive.content
                            val (devScope, slots) = requireNotNull(workspaceSync.ensureDeviceSlots(devId)) {
                                "$label missing ensureDeviceSlots($devId)"
                            }
                            if (step["session_watch"]?.jsonPrimitive?.boolean == true) {
                                slots.sessionWatch.replace(devScope, "sessions-watch:$devId") { s ->
                                    try { clock.sleep(60_000L, scope = s) } catch (_: CancellationException) {}
                                }
                            }
                            if (step["device_watch"]?.jsonPrimitive?.boolean == true) {
                                slots.deviceWatch.replace(devScope, "device-watch:$devId") { s ->
                                    try { clock.sleep(60_000L, scope = s) } catch (_: CancellationException) {}
                                }
                            }
                            step["cache_save_delay_ms"]?.jsonPrimitive?.long?.let { delayMs ->
                                slots.cacheSave.replace(devScope, "cache-save:$devId") { s ->
                                    try {
                                        clock.sleep(delayMs, scope = s)
                                        if (!s.isDisposed && !devScope.isDisposed) {
                                            cacheSaveCompleted.incrementAndGet()
                                        }
                                    } catch (_: CancellationException) {}
                                }
                            }
                        }
                        "pause_device_settings" -> workspaceSync.pauseDeviceSettingsWatchers()
                        "pause_all_watch_loops" -> workspaceSync.pauseAllWatchLoopsForBackground()
                        "advance_clock" -> {
                            clock.advanceBy(step.getValue("ms").jsonPrimitive.long)
                            yield()
                        }
                        else -> error("Unknown device_scope_lifecycle event: $event")
                    }

                    expect["pending_sleeps"]?.jsonPrimitive?.int?.let { expectedSleeps ->
                        awaitPendingSleeps(clock, expectedSleeps)
                        assertEquals(expectedSleeps, clock.pendingSleepCount, "$label pending_sleeps")
                    }
                    expect["active_scope_count"]?.jsonPrimitive?.int?.let {
                        assertEquals(it, topology.activeDeviceScopeCount, "$label active_scope_count")
                    }
                    expect["routes"]?.jsonObject?.forEach { (devId, routeEl) ->
                        assertEquals(routeEl.jsonPrimitive.content, topology.effectiveRoute(devId).wireValue, "$label route[$devId]")
                    }
                    expect["scope_live"]?.jsonObject?.forEach { (devId, liveEl) ->
                        assertEquals(liveEl.jsonPrimitive.boolean, topology.deviceScope(devId)?.isLive == true, "$label scope_live[$devId]")
                    }
                    expect["rpc_mounted"]?.jsonObject?.forEach { (devId, mountedEl) ->
                        assertEquals(mountedEl.jsonPrimitive.boolean, topology.deviceClient(devId) != null, "$label rpc_mounted[$devId]")
                    }
                    expect["ref_live"]?.jsonObject?.forEach { (ref, liveEl) ->
                        val scope = requireNotNull(refs[ref]) { "$label missing ref $ref" }
                        assertEquals(liveEl.jsonPrimitive.boolean, scope.isLive, "$label ref_live[$ref]")
                        if (!liveEl.jsonPrimitive.boolean) {
                            assertEquals(0, scope.abortListenerCountForTest, "$label ref abort leaks[$ref]")
                        }
                    }
                    expect["same_scope_as_ref"]?.jsonObject?.forEach { (devId, refEl) ->
                        val expectedScope = requireNotNull(refs[refEl.jsonPrimitive.content]) { "$label missing ref" }
                        assertSame(expectedScope, topology.deviceScope(devId), "$label same_scope_as_ref[$devId]")
                    }
                    expect["session_watch_active"]?.jsonObject?.forEach { (devId, activeEl) ->
                        assertEquals(activeEl.jsonPrimitive.boolean, workspaceSync.isSessionWatchActive(devId), "$label session_watch_active[$devId]")
                    }
                    expect["device_watch_active"]?.jsonObject?.forEach { (devId, activeEl) ->
                        assertEquals(activeEl.jsonPrimitive.boolean, workspaceSync.isDeviceWatchActive(devId), "$label device_watch_active[$devId]")
                    }
                    expect["cache_save_active"]?.jsonObject?.forEach { (devId, activeEl) ->
                        assertEquals(activeEl.jsonPrimitive.boolean, workspaceSync.isCacheSaveActive(devId), "$label cache_save_active[$devId]")
                    }
                    expect["cache_save_completed"]?.jsonPrimitive?.int?.let { expectedCompleted ->
                        withTimeout(3_000L) {
                            while (cacheSaveCompleted.get() < expectedCompleted) {
                                yield()
                            }
                        }
                        assertEquals(expectedCompleted, cacheSaveCompleted.get(), "$label cache_save_completed")
                    }
                }
            } finally {
                appScope.dispose()
                assertEquals(0, appScope.abortListenerCountForTest, "device_scope_lifecycle[$name] appScope abort leak")
            }
        }
    }

    @Test
    fun `bridge_transport_lifecycle golden vectors match BridgeTransportDispatcher 1 to 1`() = runBlocking {
        val root = loadContractRoot()
        val scenarios = root.getValue("bridge_transport_lifecycle").jsonArray
        assertTrue(scenarios.size >= 3, "Expected >= 3 bridge_transport_lifecycle scenarios, got ${scenarios.size}")

        suspend fun awaitUntil(predicate: () -> Boolean) {
            withTimeout(3_000L) {
                while (!predicate()) {
                    yield()
                }
            }
        }

        for (scenarioEl in scenarios) {
            val scenario = scenarioEl.jsonObject
            val name = scenario.getValue("name").jsonPrimitive.content
            val attachTerminal = scenario.getValue("attach_terminal").jsonPrimitive.boolean
            val steps = scenario.getValue("steps").jsonArray
            assertTrue(steps.isNotEmpty(), "Scenario $name must have steps")

            val bridgeScope = Scope.root("contract-bridge-$name")
            val emitted = Collections.synchronizedList(mutableListOf<NativeToWebMessage>())
            val unaryStarted = AtomicInteger(0)
            val unaryCancelled = AtomicInteger(0)
            val streamStarted = AtomicInteger(0)
            val streamCancelled = AtomicInteger(0)
            val httpStarted = AtomicInteger(0)
            val httpCancelled = AtomicInteger(0)
            val terminalsDisposed = AtomicInteger(0)
            val terminalAttached = CompletableDeferred<Unit>()

            val dispatcher = BridgeTransportDispatcher(
                bridgeScope = bridgeScope,
                sendToWeb = { emitted.add(it) },
                invokeUnary = { _, _, _, payload ->
                    unaryStarted.incrementAndGet()
                    val mode = (payload as? JsonObject)?.get("mode")?.jsonPrimitive?.content ?: "ok"
                    if (mode == "hang") {
                        try {
                            awaitCancellation()
                        } catch (e: CancellationException) {
                            unaryCancelled.incrementAndGet()
                            throw e
                        }
                    }
                    JsonObject(mapOf("ok" to JsonPrimitive(true)))
                },
                openStream = { _, _, _, _ ->
                    flow {
                        streamStarted.incrementAndGet()
                        try {
                            awaitCancellation()
                        } catch (e: CancellationException) {
                            streamCancelled.incrementAndGet()
                            throw e
                        }
                    }
                },
                proxyHttp = { _, _, headers, _ ->
                    httpStarted.incrementAndGet()
                    if (headers["x-mode"] == "hang") {
                        try {
                            awaitCancellation()
                        } catch (e: CancellationException) {
                            httpCancelled.incrementAndGet()
                            throw e
                        }
                    }
                    ProxiedHttpResponse(status = 200, headers = emptyMap(), body = ByteArray(0))
                },
                attachTerminal = {
                    terminalAttached.complete(Unit)
                    object : BridgeTerminalDuplex {
                        override val output: Flow<JsonElement> = flow { awaitCancellation() }
                        override suspend fun send(frame: JsonElement) {}
                        override suspend fun closeSend() {}
                        override fun cancel() {}
                    }
                },
                onActiveTerminalsChanged = { active ->
                    if (!active) terminalsDisposed.incrementAndGet()
                },
            )

            if (attachTerminal) {
                dispatcher.handle(
                    WebToNativeMessage.TermRaw(
                        type = "term.attach",
                        raw = JsonObject(
                            mapOf(
                                "terminal_id" to JsonPrimitive("term-1"),
                                "device_id" to JsonPrimitive("dev-1"),
                            ),
                        ),
                    ),
                )
                withTimeout(3_000L) { terminalAttached.await() }
            }

            try {
                for ((index, stepEl) in steps.withIndex()) {
                    val step = stepEl.jsonObject
                    val event = step.getValue("event").jsonPrimitive.content
                    val expect = step.getValue("expect").jsonObject
                    val label = "bridge_transport_lifecycle[$name]#$index($event)"

                    when (event) {
                        "rpc_unary_start" -> {
                            val mode = step["mode"]?.jsonPrimitive?.content ?: "ok"
                            dispatcher.handle(
                                WebToNativeMessage.RpcUnary(
                                    reqId = step.getValue("id").jsonPrimitive.content,
                                    deviceId = "dev-1",
                                    service = step.getValue("service").jsonPrimitive.content,
                                    method = step.getValue("method").jsonPrimitive.content,
                                    payload = JsonObject(mapOf("mode" to JsonPrimitive(mode))),
                                ),
                            )
                        }
                        "rpc_unary_cancel" -> {
                            dispatcher.handle(WebToNativeMessage.RpcUnaryCancel(step.getValue("id").jsonPrimitive.content))
                        }
                        "rpc_stream_open" -> {
                            dispatcher.handle(
                                WebToNativeMessage.RpcStreamOpen(
                                    streamId = step.getValue("id").jsonPrimitive.content,
                                    deviceId = "dev-1",
                                    service = step.getValue("service").jsonPrimitive.content,
                                    method = step.getValue("method").jsonPrimitive.content,
                                    payload = JsonObject(emptyMap()),
                                ),
                            )
                        }
                        "http_start" -> {
                            val mode = step["mode"]?.jsonPrimitive?.content ?: "ok"
                            dispatcher.handle(
                                WebToNativeMessage.HttpRequest(
                                    reqId = step.getValue("id").jsonPrimitive.content,
                                    method = "GET",
                                    path = step.getValue("path").jsonPrimitive.content,
                                    headers = mapOf("x-mode" to mode),
                                    bodyBase64 = null,
                                ),
                            )
                        }
                        "http_cancel" -> {
                            dispatcher.handle(WebToNativeMessage.HttpCancel(step.getValue("id").jsonPrimitive.content))
                        }
                        "reset_route_scope" -> dispatcher.resetRouteScope()
                        "dispose_bridge_scope" -> bridgeScope.dispose()
                        else -> error("Unknown bridge_transport_lifecycle event: $event")
                    }

                    expect["in_flight_unary"]?.jsonPrimitive?.int?.let { want ->
                        if (want > 0) awaitUntil { unaryStarted.get() >= want }
                        assertEquals(want, unaryStarted.get(), "$label in_flight_unary")
                    }
                    expect["cancelled_unary"]?.jsonPrimitive?.int?.let { want ->
                        awaitUntil { unaryCancelled.get() >= want }
                        assertEquals(want, unaryCancelled.get(), "$label cancelled_unary")
                    }
                    expect["in_flight_stream"]?.jsonPrimitive?.int?.let { want ->
                        if (want > 0) awaitUntil { streamStarted.get() >= want }
                        assertEquals(want, streamStarted.get(), "$label in_flight_stream")
                    }
                    expect["cancelled_stream"]?.jsonPrimitive?.int?.let { want ->
                        awaitUntil { streamCancelled.get() >= want }
                        assertEquals(want, streamCancelled.get(), "$label cancelled_stream")
                    }
                    expect["in_flight_http"]?.jsonPrimitive?.int?.let { want ->
                        if (want > 0) awaitUntil { httpStarted.get() >= want }
                        assertEquals(want, httpStarted.get(), "$label in_flight_http")
                    }
                    expect["cancelled_http"]?.jsonPrimitive?.int?.let { want ->
                        awaitUntil { httpCancelled.get() >= want }
                        assertEquals(want, httpCancelled.get(), "$label cancelled_http")
                    }
                    expect["emitted_count"]?.jsonPrimitive?.int?.let { want ->
                        if (want > 0) awaitUntil { emitted.size >= want }
                        assertEquals(want, emitted.size, "$label emitted_count")
                    }
                    expect["terminals_disposed_count"]?.jsonPrimitive?.int?.let { want ->
                        if (want > 0) awaitUntil { terminalsDisposed.get() >= want }
                        assertEquals(want, terminalsDisposed.get(), "$label terminals_disposed_count")
                    }
                    expect["bridge_disposed"]?.jsonPrimitive?.boolean?.let { want ->
                        assertEquals(want, bridgeScope.isDisposed, "$label bridge_disposed")
                    }
                    expect["abort_listener_leaks"]?.jsonPrimitive?.int?.let { want ->
                        assertEquals(want, bridgeScope.abortListenerCountForTest, "$label abort_listener_leaks")
                    }
                    expect["last_ok"]?.jsonPrimitive?.boolean?.let { want ->
                        val last = emitted.lastOrNull() as? NativeToWebMessage.RpcUnaryResult
                        assertEquals(want, last?.ok, "$label last_ok")
                    }
                    expect["last_error_code"]?.jsonPrimitive?.content?.let { want ->
                        val code = when (val last = emitted.lastOrNull()) {
                            is NativeToWebMessage.RpcUnaryResult -> last.errorCode
                            is NativeToWebMessage.RpcStreamClose -> last.errorCode
                            else -> null
                        }
                        assertEquals(want, code, "$label last_error_code")
                    }
                }
            } finally {
                bridgeScope.dispose()
                assertEquals(0, bridgeScope.abortListenerCountForTest, "bridge_transport_lifecycle[$name] abort leak")
            }
        }
    }

    @Test
    fun `watch_retry_and_error_classification golden vectors match WatchErrorClassifier and WatchBackoffController 1 to 1`() {
        val root = loadContractRoot()
        val section = root.getValue("watch_retry_and_error_classification").jsonObject
        val errorCases = section.getValue("error_classification").jsonArray
        assertTrue(errorCases.size >= 10, "Expected >= 10 error_classification cases, got ${errorCases.size}")

        fun kindWire(kind: WatchErrorKind): String = when (kind) {
            WatchErrorKind.Unsupported -> "unsupported"
            WatchErrorKind.Terminal -> "terminal"
            WatchErrorKind.Retryable -> "retryable"
        }

        for (caseEl in errorCases) {
            val item = caseEl.jsonObject
            val name = item.getValue("name").jsonPrimitive.content
            val errorKind = item.getValue("error_kind").jsonPrimitive.content
            val code = item.getValue("code").jsonPrimitive.content
            val expected = item.getValue("expect").jsonPrimitive.content
            val throwable: Throwable = when (errorKind) {
                "meshcall" -> when (code) {
                    "method_not_found" -> MethodNotFoundException("watch")
                    "permission_denied" -> PermissionDeniedException("denied")
                    "unavailable" -> UnavailableException("offline")
                    else -> error("Unknown meshcall code: $code")
                }
                "pairing" -> {
                    val pairingCode = PairingErrorCode.entries.first { it.wire == code }
                    PairingException(pairingCode, code)
                }
                "generic" -> IllegalStateException(code)
                else -> error("Unknown error_kind: $errorKind")
            }
            assertEquals(expected, kindWire(WatchErrorClassifier.classify(throwable)), "error_classification[$name]")
        }

        val backoffSeqs = section.getValue("backoff_sequences").jsonArray
        assertTrue(backoffSeqs.size >= 2, "Expected >= 2 backoff_sequences, got ${backoffSeqs.size}")
        for (seqEl in backoffSeqs) {
            val seq = seqEl.jsonObject
            val name = seq.getValue("name").jsonPrimitive.content
            val pObj = seq.getValue("policy").jsonObject
            val fixedJitter = seq.getValue("fixed_jitter_ms").jsonPrimitive.long
            val clock = FakeClockService()
            val controller = WatchBackoffController(
                clock = clock,
                policy = WatchRetryPolicy(
                    initialBackoffMs = pObj.getValue("initial_backoff_ms").jsonPrimitive.long,
                    maxBackoffMs = pObj.getValue("max_backoff_ms").jsonPrimitive.long,
                    healthyResetMs = pObj.getValue("healthy_reset_ms").jsonPrimitive.long,
                    maxJitterMs = pObj.getValue("max_jitter_ms").jsonPrimitive.long,
                ),
                jitterProvider = { fixedJitter },
            )
            for ((idx, stepEl) in seq.getValue("steps").jsonArray.withIndex()) {
                val step = stepEl.jsonObject
                val event = step.getValue("event").jsonPrimitive.content
                when (event) {
                    "mark_stream_started" -> controller.markStreamStarted()
                    "advance_clock" -> clock.advanceBy(step.getValue("ms").jsonPrimitive.long)
                    "on_event_received" -> controller.onEventReceived()
                    "reset" -> controller.reset()
                    "next_delay_ms" -> assertEquals(
                        step.getValue("expect").jsonPrimitive.long,
                        controller.nextDelayMs(),
                        "backoff_sequences[$name]#$idx",
                    )
                    else -> error("Unknown backoff event: $event")
                }
            }
        }
    }
}
