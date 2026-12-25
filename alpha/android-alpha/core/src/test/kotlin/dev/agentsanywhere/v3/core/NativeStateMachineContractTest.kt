package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AccountSessionStateMachine
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.DeviceTrustEvaluator
import dev.agentsanywhere.v3.core.security.DeviceTrustInput
import dev.agentsanywhere.v3.core.security.PinnedTrustSnapshot
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncStateMachine
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceTopologyStateMachine
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.RelayedLanPeerInput
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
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
}
