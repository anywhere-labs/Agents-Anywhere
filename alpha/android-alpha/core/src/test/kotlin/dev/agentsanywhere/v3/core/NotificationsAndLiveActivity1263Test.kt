package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapForkedFrom
import dev.agentsanywhere.v3.core.aap.AapPendingInteractionSummary
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.auth.PutPushPreferencesRequest
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.push.ChannelPolicyEvaluator
import dev.agentsanywhere.v3.core.push.ChannelPolicyInput
import dev.agentsanywhere.v3.core.push.E2eeNotificationRedaction
import dev.agentsanywhere.v3.core.push.LiveUpdateIncomingEvent
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.MultiClientPolicyTarget
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PendingPushDestinationQueue
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushPayloadParser
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * SSOT contract conformance & #1263 notification/live-activity regression suite.
 * Loads and asserts directly against `contracts/aa-v3/notifications-and-live-activity.json`.
 */
class NotificationsAndLiveActivity1263Test {

    private fun loadContract(): JsonObject {
        val contractsDir = File(System.getProperty("aa.contracts"))
        val file = File(contractsDir, "notifications-and-live-activity.json")
        assertTrue(file.exists(), "Expected SSOT contract at ${file.absolutePath}")
        return AAJson.parseToJsonElement(file.readText()).asObj!!
    }

    @Test
    fun contractEventTypesAndSpecsMatch1To1() {
        val contract = loadContract()
        assertEquals(1, contract["schema_version"].int)
        assertEquals("aa-v3/notifications-and-live-activity", contract["contract"].str)

        val eventTypesObj = contract["event_types"].asObj!!
        val expectedOrdered = eventTypesObj["ordered"].asArr!!.map { it.str!! }
        assertEquals(expectedOrdered, NotificationEventType.ordered.map { it.wire })

        val expectedLaOnly = eventTypesObj["live_activity_only"].asArr!!.map { it.str!! }.toSet()
        assertEquals(expectedLaOnly, NotificationEventType.liveActivityOnlyEvents.map { it.wire }.toSet())

        val expectedPts = eventTypesObj["push_to_start_triggers"].asArr!!.map { it.str!! }.toSet()
        assertEquals(expectedPts, NotificationEventType.pushToStartTriggers.map { it.wire }.toSet())

        val specs = eventTypesObj["specs"].asObj!!
        for (wire in expectedOrdered) {
            val spec = specs[wire].asObj!!
            val actual = assertNotNull(NotificationEventType.fromWire(wire), "Missing enum for $wire")
            assertEquals(spec["live_activity_only"].bool!!, actual.liveActivityOnly, "$wire.live_activity_only")
            assertEquals(spec["can_banner"].bool!!, actual.canBanner, "$wire.can_banner")
            assertEquals(spec["can_sound"].bool!!, actual.canSound, "$wire.can_sound")
            assertEquals(spec["triggers_push_to_start"].bool!!, actual.triggersPushToStart, "$wire.triggers_push_to_start")
            assertEquals(spec["preference_key"].str, actual.preferenceKey, "$wire.preference_key")
            assertEquals(spec["default_enabled"].bool!!, actual.defaultEnabled, "$wire.default_enabled")
            assertEquals(spec["default_sound"].bool!!, actual.defaultSound, "$wire.default_sound")
            assertEquals(spec["jpush_android_channel"].str, actual.jpushAndroidChannel, "$wire.jpush_android_channel")
            assertEquals(spec["jpush_android_priority"].int, actual.jpushAndroidPriority, "$wire.jpush_android_priority")
            assertEquals(spec["live_activity_phase"].str!!, actual.liveActivityPhase.wire, "$wire.live_activity_phase")
        }
    }

    @Test
    fun contractEventIdVectorsMatchByteForByte() {
        val contract = loadContract()
        val vectors = contract["event_id_rules"].asObj!!["vectors"].asArr!!
        assertTrue(vectors.isNotEmpty())
        for (vecEl in vectors) {
            val vec = vecEl.asObj!!
            val id = vec["id"].str!!
            val kind = vec["kind"].str!!
            val deviceId = vec["device_id"].str!!
            val sessionId = vec["session_id"].str!!
            val deviceSalt = vec["device_salt"].str!!
            val normal = when (kind) {
                "interaction" -> NotificationEventId.interactionEventId(
                    deviceId = deviceId,
                    sessionId = sessionId,
                    interactionId = vec["interaction_id"].str!!,
                )
                "turn" -> NotificationEventId.turnEventId(
                    deviceId = deviceId,
                    sessionId = sessionId,
                    turnKey = vec["turn_key"].str!!,
                    eventType = NotificationEventType.fromWire(vec["event_type"].str!!)!!,
                )
                else -> error("Unexpected vector kind: $kind")
            }
            assertEquals(vec["expected_normal_event_id"].str!!, normal, "$id normal event_id")
            val encrypted = NotificationEventId.encryptedEventId(deviceSalt, normal)
            assertEquals(vec["expected_encrypted_event_id"].str!!, encrypted, "$id encrypted event_id")
        }
    }

    @Test
    fun contractDeduplicationVectorsAllPass() {
        val contract = loadContract()
        val vectors = contract["deduplication_vectors"].asArr!!
        assertEquals(5, vectors.size)

        for (vecEl in vectors) {
            val vec = vecEl.asObj!!
            when (val id = vec["id"].str!!) {
                "two_independent_approvals_2s_apart",
                "same_approval_retransmitted_5x",
                "legacy_without_event_id_uses_time_window" -> {
                    val windowSec = vec["window_seconds"].int!!
                    val dedup = NotificationEventDedup(
                        clockService = FakeClockService(initialNowMs = 1_000_000L),
                        eventIdTtlMs = 900_000L,
                        legacyWindowMs = windowSec * 1_000L,
                    )
                    val events = vec["events"].asArr!!
                    val deliveredIndices = mutableListOf<Int>()
                    events.forEachIndexed { idx, evEl ->
                        val ev = evEl.asObj!!
                        val tMs = (ev["t_seconds"].double!! * 1_000.0).toLong()
                        val eventType = NotificationEventType.fromWire(ev["event_type"].str!!)!!
                        val fallback = NotificationEventId.legacyFallbackKey(
                            ev["device_id"].str!!,
                            ev["session_id"].str,
                            eventType,
                        )
                        if (dedup.claim(eventId = ev["event_id"].str, fallbackKey = fallback, nowMs = 1_000_000L + tMs)) {
                            deliveredIndices += idx
                        }
                    }
                    assertEquals(vec["expected_delivered_count"].int!!, deliveredIndices.size, "$id count")
                    assertEquals(
                        vec["expected_delivered_indices"].asArr!!.map { it.int!! },
                        deliveredIndices,
                        "$id indices",
                    )
                }

                "reconnect_replay_and_fork_inherited_interaction_suppressed" -> {
                    val tracker = SessionWatchNotificationTracker()
                    val pending = listOf(
                        AapPendingInteractionSummary(id = "int_old", role = "question", blocking = false, title = "Old Q"),
                    )
                    // 1. snapshot_hydrate -> 0 alerts
                    val snapEmitted = tracker.onSessionsSnapshot(
                        "dev_1",
                        listOf(makeSession("s1", "running", pending = pending)),
                    )
                    assertEquals(0, snapEmitted.size)

                    // 2. history_replay -> 0 alerts even if upsert arrives after seeding
                    tracker.seedFromHistoryReplay("dev_1", "s2", listOf("int_hist"))
                    val replayEmitted = tracker.onSessionUpsert(
                        "dev_1",
                        makeSession(
                            "s2",
                            "running",
                            pending = listOf(AapPendingInteractionSummary(id = "int_hist", role = "question", blocking = false, title = "Replayed")),
                        ),
                    )
                    assertEquals(0, replayEmitted.size)

                    // 3. fork_inherited -> 0 alerts
                    val forkEmitted = tracker.onSessionUpsert(
                        "dev_1",
                        makeSession(
                            "s1_fork",
                            "running",
                            pending = pending,
                            forkedFrom = AapForkedFrom(sessionId = "s1"),
                        ),
                    )
                    assertEquals(0, forkEmitted.size)
                    assertEquals(vec["expected_delivered_count"].int!!, snapEmitted.size + replayEmitted.size + forkEmitted.size)
                }

                "manual_interrupt_suppresses_completion_and_error" -> {
                    val fakeClock = FakeClockService(initialNowMs = 5_000_000L)
                    val tracker = SessionWatchNotificationTracker()
                    val interrupts = ManualInterruptTracker(clock = fakeClock)

                    tracker.onSessionsSnapshot("dev_1", listOf(makeSession("s1", "running")))
                    interrupts.markInterrupted("dev_1", "s1")

                    val idleAlerts = tracker.onSessionUpsert(
                        deviceId = "dev_1",
                        session = makeSession("s1", "idle", lastInterruptedAt = "2026-12-19T10:00:00Z"),
                        locallyInterrupted = interrupts.consumeRecentInterrupt("dev_1", "s1"),
                    )
                    val errorAlerts = tracker.onSessionUpsert(
                        deviceId = "dev_1",
                        session = makeSession("s1", "error", lastInterruptedAt = "2026-12-19T10:00:01Z"),
                        locallyInterrupted = false,
                    )
                    val expectedAlerts = vec["expected_alert_events"].asArr!!.map { it.str!! }
                    assertEquals(expectedAlerts, (idleAlerts + errorAlerts).map { it.eventType.wire })
                }

                else -> error("Unhandled dedup vector: $id")
            }
        }
    }

    @Test
    fun contractChannelPolicyVectorsAllPass() {
        val contract = loadContract()
        val vectors = contract["channel_policy_vectors"].asArr!!
        assertEquals(8, vectors.size)

        for (vecEl in vectors) {
            val vec = vecEl.asObj!!
            val id = vec["id"].str!!
            val input = vec["input"].asObj!!
            val expected = vec["expected"].asObj!!
            val eventType = NotificationEventType.fromWire(input["event_type"].str!!)!!

            when {
                input["clients"] != null -> {
                    val clients = input["clients"].asArr!!.map { cEl ->
                        val c = cEl.asObj!!
                        MultiClientPolicyTarget(
                            clientId = c["client_id"].str!!,
                            platform = c["platform"].str!!,
                            hasActiveExpandingLa = c["has_active_expanding_la"].bool!!,
                            notificationsEnabled = c["notifications_enabled"].bool!!,
                            categoryEnabled = c["category_enabled"].bool!!,
                        )
                    }
                    val outcome = ChannelPolicyEvaluator.evaluateMultiClient(eventType, clients)
                    assertEquals(expected["live_activity_alert_clients"].asArr!!.map { it.str!! }, outcome.liveActivityAlertClients, id)
                    assertEquals(expected["normal_push_clients"].asArr!!.map { it.str!! }, outcome.normalPushClients, id)
                    assertEquals(expected["fallback_attached_for_clients"].asArr!!.map { it.str!! }, outcome.fallbackAttachedForClients, id)
                }

                input["la_delivery_failed"] != null -> {
                    val fallback = ChannelPolicyEvaluator.shouldFallbackOnLiveActivityFailure(
                        eventType = eventType,
                        laDeliveryFailed = input["la_delivery_failed"].bool!!,
                        notificationsEnabled = input["notifications_enabled"].bool!!,
                        categoryEnabled = input["category_enabled"].bool!!,
                    )
                    assertEquals(expected["fallback_normal_push"].bool!!, fallback, id)
                }

                else -> {
                    val decision = ChannelPolicyEvaluator.evaluate(
                        ChannelPolicyInput(
                            eventType = eventType,
                            appInForeground = input["app_in_foreground"].bool!!,
                            viewingTargetSession = input["viewing_target_session"].bool!!,
                            onlyWhenBackground = input["only_when_background"].bool!!,
                            notificationsEnabled = input["notifications_enabled"].bool!!,
                            categoryEnabled = input["category_enabled"].bool!!,
                            soundEnabled = input["sound_enabled"].bool!!,
                            questionSoundEnabled = input["question_sound_enabled"].bool ?: false,
                            hasActiveLiveActivity = input["has_active_live_activity"].bool!!,
                            liveActivityExpandEnabled = input["live_activity_expand_enabled"].bool!!,
                        ),
                    )
                    assertEquals(expected["show_banner"].bool!!, decision.showBanner, "$id.show_banner")
                    assertEquals(expected["play_sound"].bool!!, decision.playSound, "$id.play_sound")
                    assertEquals(expected["expand_live_activity"].bool!!, decision.expandLiveActivity, "$id.expand_live_activity")
                    assertEquals(expected["allow_silent_status_update"].bool!!, decision.allowSilentStatusUpdate, "$id.allow_silent_status_update")
                    expected["fallback_normal_push"].bool?.let {
                        assertEquals(it, decision.fallbackNormalPush, "$id.fallback_normal_push")
                    }
                }
            }
        }
    }

    @Test
    fun contractLiveActivityMultiSessionVectorsAllPass() {
        val contract = loadContract()
        val la = contract["live_activity"].asObj!!
        assertEquals(LiveUpdatePlanner.MAX_VISIBLE_ROWS, la["max_visible_rows"].int!!)
        assertEquals(LiveUpdatePlanner.MAX_TRACKED_SESSIONS, la["max_tracked_sessions"].int!!)
        assertEquals(LiveUpdatePlanner.PRIORITY_TIERS, la["priority_tiers"].asArr!!.map { it.str!! })

        val vectors = la["multi_session_vectors"].asArr!!
        assertEquals(3, vectors.size)

        // Vector 1: 5-tier priority + overflow count + alert_focus
        val v1 = vectors[0].asObj!!
        assertEquals("priority_5_tiers_and_overflow_count", v1["id"].str)
        val v1Sessions = v1["sessions"].asArr!!.map { parseEntry(it.asObj!!) }
        val v1Ordered = LiveUpdatePlanner.orderSessions(
            sessions = v1Sessions,
            pinnedDeviceId = v1["pinned_device_id"].str,
            pinnedSessionId = v1["pinned_session_id"].str,
        )
        assertEquals(v1["expected_visible_keys"].asArr!!.map { it.str!! }, v1Ordered.visibleSessions.map { it.canonicalKey })
        assertEquals(v1["expected_total_active_count"].int!!, v1Ordered.totalActiveCount)
        assertEquals(v1["expected_overflow_count"].int!!, v1Ordered.overflowCount)
        assertEquals(v1["expected_alert_focus_key"].str!!, v1Ordered.alertFocus?.canonicalKey)
        assertEquals("另有 2 个对话运行中", v1Ordered.overflowLineZh())
        assertEquals("2 more conversations running", v1Ordered.overflowLineEn())

        // Vector 2: Pinned A + B approval -> alertFocus=B & A progress intact -> B resolves -> alertFocus=null & A intact
        val v2 = vectors[1].asObj!!
        assertEquals("pinned_a_plus_b_approval_and_resolve", v2["id"].str)
        var tracked2 = v2["initial_sessions"].asArr!!.map { parseEntry(it.asObj!!) }
        val pinDev2 = v2["pinned_device_id"].str
        val pinSess2 = v2["pinned_session_id"].str
        for (stepEl in v2["steps"].asArr!!) {
            val step = stepEl.asObj!!
            val ev = parseIncomingEvent(step["event"].asObj!!)
            val res = LiveUpdatePlanner.mergeEvent(
                trackedSessions = tracked2,
                event = ev,
                pinnedDeviceId = pinDev2,
                pinnedSessionId = pinSess2,
            )
            tracked2 = res.state.trackedSessions
            assertEquals(step["expected_apns_event"].str!!, res.lifecycleEvent)
            assertEquals(step["expected_visible_keys"].asArr!!.map { it.str!! }, res.state.visibleSessions.map { it.canonicalKey })
            assertEquals(step["expected_slot0_todo_done"].int!!, res.state.visibleSessions[0].todoDone)
            assertEquals(step["expected_slot0_todo_total"].int!!, res.state.visibleSessions[0].todoTotal)
            val expFocus = step["expected_alert_focus"].asObj
            if (expFocus == null) {
                assertNull(res.state.alertFocus)
            } else {
                val actualFocus = assertNotNull(res.state.alertFocus)
                assertEquals(expFocus["device_id"].str!!, actualFocus.deviceId)
                assertEquals(expFocus["session_id"].str, actualFocus.sessionId)
                assertEquals(expFocus["event_type"].str!!, actualFocus.eventType)
                assertEquals(expFocus["encrypted"].bool!!, actualFocus.encrypted)
            }
        }

        // Vector 3: single session finish & interrupt keep live update alive until last finishes
        val v3 = vectors[2].asObj!!
        assertEquals("single_session_finish_and_interrupt_keep_island_alive_until_last", v3["id"].str)
        var tracked3 = v3["initial_sessions"].asArr!!.map { parseEntry(it.asObj!!) }
        for (stepEl in v3["steps"].asArr!!) {
            val step = stepEl.asObj!!
            val ev = parseIncomingEvent(step["event"].asObj!!)
            val res = LiveUpdatePlanner.mergeEvent(trackedSessions = tracked3, event = ev)
            tracked3 = res.state.trackedSessions
            assertEquals(step["expected_apns_event"].str!!, res.lifecycleEvent)
            assertEquals(step["expected_remaining_count"].int!!, res.state.totalActiveCount)
            assertEquals(step["expected_visible_keys"].asArr!!.map { it.str!! }, res.state.visibleSessions.map { it.canonicalKey })
        }
    }

    @Test
    fun contractE2eeRedactionAndCollaboratorIsolationVectorsAllPass() {
        val contract = loadContract()
        val e2ee = contract["e2ee_redaction"].asObj!!
        assertEquals(e2ee["push_title"].str!!, E2eeNotificationRedaction.PUSH_TITLE)
        assertEquals(e2ee["live_activity_title"].str!!, E2eeNotificationRedaction.LIVE_ACTIVITY_TITLE)

        val genericAlerts = e2ee["generic_alerts"].asObj!!
        for ((evWire, msgEl) in genericAlerts) {
            val evType = NotificationEventType.fromWire(evWire)!!
            assertEquals(msgEl.str!!, E2eeNotificationRedaction.genericAlertFor(evType), "generic_alerts[$evWire]")
        }

        for (vecEl in e2ee["vectors"].asArr!!) {
            val vec = vecEl.asObj!!
            when (val id = vec["id"].str!!) {
                "cloud_e2ee_approval_redaction", "cloud_e2ee_question_redaction" -> {
                    val input = vec["input"].asObj!!
                    val expected = vec["expected"].asObj!!
                    val evType = NotificationEventType.fromWire(input["event_type"].str!!)!!
                    val redacted = E2eeNotificationRedaction.redactPush(
                        deviceId = input["device_id"].str!!,
                        eventType = evType,
                        rawEventId = input["raw_event_id"].str!!,
                        deviceSalt = input["device_salt"].str!!,
                    )
                    assertEquals(expected["push_title"].str!!, redacted.pushTitle, id)
                    assertEquals(expected["push_body"].str!!, redacted.pushBody, id)
                    assertEquals(expected["live_activity_title"].str!!, redacted.liveActivityTitle, id)
                    assertEquals(expected["event_id"].str!!, redacted.eventId, id)
                    assertEquals(expected["deep_link_scope"].str!!, redacted.deepLinkScope, id)
                    assertNull(redacted.sessionId, id)

                    val serialized = listOfNotNull(
                        redacted.pushTitle,
                        redacted.pushBody,
                        redacted.liveActivityTitle,
                        redacted.eventId,
                        redacted.deviceId,
                    ).joinToString(" | ")
                    for (forbidden in expected["forbidden_substrings"].asArr!!.map { it.str!! }) {
                        assertFalse(serialized.contains(forbidden), "$id leaked forbidden substring '$forbidden'")
                    }
                }

                "collaborator_isolation" -> {
                    for (caseEl in vec["cases"].asArr!!) {
                        val c = caseEl.asObj!!
                        val allowed = !NotificationPolicy.shouldSuppressForSharedPreference(
                            notifySharedActivity = c["notify_shared_activity"].bool!!,
                            isSharedDevice = false,
                            lastActorRole = c["actor_role"].str,
                        )
                        assertEquals(c["expected_allowed"].bool!!, allowed)
                    }
                }

                else -> error("Unhandled E2EE vector: $id")
            }
        }
    }

    @Test
    fun pendingInteractionsParsingBackToBackApprovalsNonBlockingQuestionAndLegacyCompat() {
        // 1. Legacy AapSession without ext["aa/pending_interactions"] decodes cleanly
        val legacyJson = """
            {
              "id": "claude:old",
              "agent": { "id": "claude", "title": "Claude Code" },
              "title": "Legacy",
              "status": "running",
              "created_at": "2026-12-19T00:00:00Z",
              "updated_at": "2026-12-19T00:00:05Z"
            }
        """.trimIndent()
        val legacy = AAJson.decodeFromString(AapSession.serializer(), legacyJson)
        assertTrue(legacy.pendingInteractions.isEmpty())
        assertTrue(SessionMerge.fromAapSession("dev-1", legacy).pendingInteractions.isEmpty())

        // Legacy cached MergedSessionSummary JSON without pending_interactions decodes cleanly
        val legacyMerged = AAJson.decodeFromString(
            MergedSessionSummary.serializer(),
            """{"id":"claude:old","title":"Legacy","agent":"claude","device_id":"dev-1","updated_at":"2026-12-19T00:00:05Z"}""",
        )
        assertTrue(legacyMerged.pendingInteractions.isEmpty())

        // 2. New Connector payload with ext["aa/pending_interactions"]
        val withPendingJson = """
            {
              "id": "codex:s9",
              "agent": { "id": "codex", "title": "Codex" },
              "title": "Refactor Push",
              "status": "running",
              "created_at": "2026-12-19T00:00:00Z",
              "updated_at": "2026-12-19T00:01:00Z",
              "ext": {
                "aa/pending_interactions": [
                  { "id": "q1", "role": "question", "blocking": false, "title": "Prefer Gradle Kotlin DSL?", "created_at": "2026-12-19T00:01:00Z" }
                ]
              }
            }
        """.trimIndent()
        val withPending = AAJson.decodeFromString(AapSession.serializer(), withPendingJson)
        assertEquals(1, withPending.pendingInteractions.size)
        assertEquals("q1", withPending.pendingInteractions[0].id)
        assertFalse(withPending.pendingInteractions[0].blocking)
        assertEquals(LiveUpdatePhase.WAITING_QUESTION, LiveUpdatePlanner.resolvePhase(withPending.status, withPending.pendingInteractions))

        // 3. Tracker emits non-blocking question + back-to-back blocking approvals with distinct IDs
        val tracker = SessionWatchNotificationTracker()
        tracker.onSessionsSnapshot("dev-1", listOf(makeSession("s1", "running")))

        val qAlerts = tracker.onSessionUpsert(
            "dev-1",
            makeSession(
                "s1",
                "running",
                pending = listOf(AapPendingInteractionSummary("q1", "question", blocking = false, title = "Which branch?")),
            ),
        )
        assertEquals(1, qAlerts.size)
        assertEquals(NotificationEventType.QUESTION, qAlerts[0].eventType)
        assertEquals("int:dev-1:s1:q1", qAlerts[0].eventId)

        // Back-to-back approvals int_1 and int_2 while status remains waiting_interaction -> BOTH fire!
        val a1 = tracker.onSessionUpsert(
            "dev-1",
            makeSession(
                "s1",
                "waiting_interaction",
                pending = listOf(AapPendingInteractionSummary("int_1", "permission", blocking = true, title = "Run tests?")),
            ),
        )
        assertEquals(1, a1.size)
        assertEquals(NotificationEventType.APPROVAL, a1[0].eventType)
        assertEquals("int:dev-1:s1:int_1", a1[0].eventId)

        val a2 = tracker.onSessionUpsert(
            "dev-1",
            makeSession(
                "s1",
                "waiting_interaction",
                pending = listOf(AapPendingInteractionSummary("int_2", "permission", blocking = true, title = "Push tag?")),
            ),
        )
        assertEquals(1, a2.size)
        assertEquals(NotificationEventType.APPROVAL, a2[0].eventType)
        assertEquals("int:dev-1:s1:int_2", a2[0].eventId)

        // Duplicate upsert with same int_2 -> 0 alerts
        val a2Dup = tracker.onSessionUpsert(
            "dev-1",
            makeSession(
                "s1",
                "waiting_interaction",
                pending = listOf(AapPendingInteractionSummary("int_2", "permission", blocking = true, title = "Push tag?")),
            ),
        )
        assertTrue(a2Dup.isEmpty())

        // Legacy connector without pending_interactions still fires status-based approval fallback
        tracker.onSessionsSnapshot("dev-legacy", listOf(makeSession("s_old", "running")))
        val legacyApproval = tracker.onSessionUpsert("dev-legacy", makeSession("s_old", "waiting_interaction"))
        assertEquals(1, legacyApproval.size)
        assertEquals(NotificationEventType.APPROVAL, legacyApproval[0].eventType)
        assertNull(legacyApproval[0].eventId)
    }

    @Test
    fun httpPreferencesAndTokenSyncWithLegacy422FallbackAndOptionalDecoding() = runTest {
        // Legacy PushPreferencesResponse omitting new fields defaults cleanly
        val legacyPrefs = AAJson.decodeFromString(PushPreferencesResponse.serializer(), """{"notify_shared_activity":true}""")
        assertTrue(legacyPrefs.notifySharedActivity)
        assertTrue(legacyPrefs.notifyOnApproval)
        assertTrue(legacyPrefs.notifyOnQuestion)
        assertTrue(legacyPrefs.notifyOnComplete)
        assertTrue(legacyPrefs.notifyOnError)
        assertTrue(legacyPrefs.notifySound)

        val server = MockWebServer()
        server.start()
        try {
            val recordedBodies = mutableListOf<String>()
            var rejectExtendedWith422 = false
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = request.body?.utf8().orEmpty()
                    recordedBodies += "${request.method} ${request.target} $body"
                    return when (request.target) {
                        "/push/preferences" -> {
                            if (rejectExtendedWith422 && body.contains("notify_on_question")) {
                                MockResponse(code = 422, body = """{"detail":"Extra inputs are not permitted"}""")
                            } else {
                                MockResponse(
                                    code = 200,
                                    body = """{"notify_shared_activity":true,"notify_on_approval":true,"notify_on_question":false,"notify_on_complete":true,"notify_on_error":true,"notify_sound":false}""",
                                )
                            }
                        }
                        "/push/token" -> {
                            if (rejectExtendedWith422 && body.contains("notify_on_question")) {
                                MockResponse(code = 422, body = """{"detail":"Extra inputs are not permitted"}""")
                            } else {
                                MockResponse(code = 200, body = """{"ok":true,"client_id":"cid-1","platform":"android"}""")
                            }
                        }
                        else -> MockResponse(code = 404)
                    }
                }
            }

            val client = ControlHttpClient(server.url("/").toString().trimEnd('/'), httpService = OkHttpService())

            // 1. Modern server accepts full preferences on both /push/preferences and /push/token
            val updated = assertNotNull(
                client.putPushPreferences(
                    "tok-1",
                    PutPushPreferencesRequest(
                        notifySharedActivity = true,
                        notifyOnApproval = true,
                        notifyOnQuestion = false,
                        notifyOnComplete = true,
                        notifyOnError = true,
                        notifySound = false,
                    ),
                ),
            )
            assertFalse(updated.notifyOnQuestion)
            assertFalse(updated.notifySound)

            val tokenResp = client.putMobilePushToken(
                accessToken = "tok-1",
                clientId = "cid-1",
                pushToken = "reg-abc",
                notificationsEnabled = true,
                notifyOnApproval = true,
                notifyOnQuestion = false,
                notifyOnComplete = true,
                notifyOnError = true,
                notifySound = false,
                questionSoundEnabled = false,
                notifySharedActivity = true,
            )
            assertEquals("cid-1", tokenResp.clientId)

            // 2. Legacy server returning 422 triggers automatic field stripping & single retry
            rejectExtendedWith422 = true
            recordedBodies.clear()
            val legacyPrefRes = client.putPushPreferences(
                "tok-1",
                PutPushPreferencesRequest(notifySharedActivity = true, notifyOnQuestion = false),
            )
            assertNotNull(legacyPrefRes)
            assertEquals(2, recordedBodies.size)
            assertFalse(recordedBodies[1].contains("notify_on_question"))
            assertTrue(recordedBodies[1].contains("notify_shared_activity"))

            recordedBodies.clear()
            val legacyTokRes = client.putMobilePushToken(
                accessToken = "tok-1",
                clientId = "cid-1",
                pushToken = "reg-abc",
                notifyOnQuestion = false,
                notifySound = false,
            )
            assertEquals("cid-1", legacyTokRes.clientId)
            assertEquals(2, recordedBodies.size)
            assertFalse(recordedBodies[1].contains("notify_on_question"))
            assertTrue(recordedBodies[1].contains("reg-abc"))
        } finally {
            server.close()
        }
    }

    @Test
    fun pendingPushDestinationQueueLanVsCloudE2eeRedactionAndPayloadParserExtras() {
        // 1. Cold-launch destination queue holds taps until canEnterWorkspace == true
        val queue = PendingPushDestinationQueue()
        val destA = PushNotificationDestination(deviceId = "d1", sessionId = "s1", eventType = "approval", encryptedDevice = false)
        val destB = PushNotificationDestination(deviceId = "d2", sessionId = "s2", eventType = "question", encryptedDevice = false, silent = true)
        queue.enqueue(destA)
        queue.enqueue(destA) // consecutive duplicate ignored
        assertEquals(1, queue.size())
        assertTrue(queue.drainIfReady(canEnterWorkspace = false).isEmpty())
        assertEquals(1, queue.size())
        queue.enqueue(destB)
        val drained = queue.drainIfReady(canEnterWorkspace = true)
        assertEquals(listOf(destA, destB), drained)
        assertEquals(0, queue.size())

        // 2. LAN direct vs Cloud E2EE redaction split
        assertFalse(
            NotificationPolicy.requiresCloudE2eeRedaction(
                isLanDirect = true,
                isLocalLanRelay = false,
                requiresTunnelE2ee = true,
            ),
            "LAN direct local notifications MUST stay unredacted even though LAN tunnel uses Noise_IK",
        )
        assertFalse(
            NotificationPolicy.requiresCloudE2eeRedaction(
                isLanDirect = false,
                isLocalLanRelay = true,
                requiresTunnelE2ee = true,
            ),
        )
        assertTrue(
            NotificationPolicy.requiresCloudE2eeRedaction(
                isLanDirect = false,
                isLocalLanRelay = false,
                requiresTunnelE2ee = true,
            ),
            "Cloud E2EE devices MUST enforce strict zero-plaintext redaction",
        )
        assertFalse(
            NotificationPolicy.requiresCloudE2eeRedaction(
                isLanDirect = false,
                isLocalLanRelay = false,
                requiresTunnelE2ee = false,
            ),
        )

        // 3. PushPayloadParser JSON extras parsing + E2EE stripping
        val parsedQuestion = assertNotNull(
            PushPayloadParser.parseJsonExtras(
                """{"aa_device_id":"dev-1","aa_session_id":"codex:s9","aa_event_type":"question","aa_event_id":"int:dev-1:codex:s9:q1","aa_silent":"1","aa_actor_role":"owner","aa_interaction_id":"q1","aa_blocking":false}""",
            ),
        )
        assertEquals("dev-1", parsedQuestion.deviceId)
        assertEquals("codex:s9", parsedQuestion.sessionId)
        assertEquals("int:dev-1:codex:s9:q1", parsedQuestion.eventId)
        assertTrue(parsedQuestion.silent)
        assertEquals("owner", parsedQuestion.actorRole)
        assertEquals("q1", parsedQuestion.interactionId)
        assertEquals(false, parsedQuestion.blocking)

        val parsedEnc = assertNotNull(
            PushPayloadParser.parseJsonExtras(
                """{"aa_device_id":"dev-enc","aa_session_id":"secret","aa_event_type":"approval","aa_event_id":"enc:314b105b938cda699829c95d","aa_encrypted":true,"aa_interaction_id":"secret_int","aa_agent_id":"claude"}""",
            ),
        )
        assertTrue(parsedEnc.encryptedDevice)
        assertNull(parsedEnc.sessionId)
        assertNull(parsedEnc.agentId)
        assertNull(parsedEnc.interactionId)
        assertEquals("enc:314b105b938cda699829c95d", parsedEnc.eventId)

        // 4. NotificationPreferences defaults & server merge
        val prefs = NotificationPreferences()
        assertTrue(prefs.isCategoryEnabled(NotificationEventType.APPROVAL))
        assertTrue(prefs.isCategoryEnabled(NotificationEventType.QUESTION))
        assertTrue(prefs.isCategoryEnabled(NotificationEventType.ACTIVITY))
        assertTrue(prefs.isCategoryEnabled(NotificationEventType.ERROR))
        assertFalse(prefs.isCategoryEnabled(NotificationEventType.STARTED))
        assertFalse(prefs.questionSoundEnabled)
    }

    private fun parseEntry(obj: JsonObject): LiveUpdateSessionEntry = LiveUpdateSessionEntry(
        deviceId = obj["device_id"].str!!,
        sessionId = obj["session_id"].str,
        deviceName = obj["device_name"].str ?: "工作设备",
        deviceColor = obj["device_color"].str,
        title = obj["title"].str.orEmpty(),
        detail = obj["detail"].str,
        phase = LiveUpdatePhase.fromWire(obj["phase"].str),
        todoDone = obj["todo_done"].int ?: 0,
        todoTotal = obj["todo_total"].int ?: 0,
        startedAtEpoch = obj["started_at_epoch"].double ?: 0.0,
        updatedAtEpoch = obj["updated_at_epoch"].double ?: 0.0,
        lastOpenedAtEpoch = obj["last_opened_at_epoch"].double,
        encrypted = obj["encrypted"].bool ?: false,
    )

    private fun parseIncomingEvent(obj: JsonObject): LiveUpdateIncomingEvent = LiveUpdateIncomingEvent(
        deviceId = obj["device_id"].str!!,
        deviceName = obj["device_name"].str ?: "工作设备",
        deviceColor = obj["device_color"].str,
        sessionId = obj["session_id"].str,
        eventType = obj["event_type"].str!!,
        title = obj["title"].str,
        detail = obj["detail"].str,
        agentId = obj["agent_id"].str,
        agentName = obj["agent_name"].str,
        todoDone = obj["todo_done"].int,
        todoTotal = obj["todo_total"].int,
        encrypted = obj["encrypted"].bool ?: false,
        nowEpoch = obj["now_epoch"].double ?: 0.0,
    )

    private fun makeSession(
        id: String,
        status: String,
        pending: List<AapPendingInteractionSummary> = emptyList(),
        forkedFrom: AapForkedFrom? = null,
        lastInterruptedAt: String? = null,
    ): AapSession {
        val extMap = buildMap<String, kotlinx.serialization.json.JsonElement> {
            if (lastInterruptedAt != null) {
                put("aa/last_interrupted_at", JsonPrimitive(lastInterruptedAt))
            }
            if (pending.isNotEmpty()) {
                val arr: JsonArray = buildJsonArray {
                    for (p in pending) {
                        add(
                            buildJsonObject {
                                put("id", p.id)
                                put("role", p.role)
                                put("blocking", p.blocking)
                                put("title", p.title)
                                put("created_at", p.createdAt)
                            },
                        )
                    }
                }
                put("aa/pending_interactions", arr)
            }
        }
        return AapSession(
            id = id,
            agent = AapAgentRef(id = "codex", title = "Codex"),
            title = "Session $id",
            status = status,
            createdAt = "2026-12-19T00:00:00Z",
            updatedAt = "2026-12-19T00:01:00Z",
            forkedFrom = forkedFrom,
            ext = extMap.ifEmpty { null },
        )
    }
}
