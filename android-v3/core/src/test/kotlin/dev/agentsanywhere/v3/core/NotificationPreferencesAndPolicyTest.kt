package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import kotlinx.coroutines.test.runTest
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NotificationPreferencesAndPolicyTest {
    private lateinit var server: MockWebServer

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @AfterTest
    fun tearDown() {
        server.close()
    }

    private fun baseUrl(): String = server.url("/").toString().trimEnd('/')

    @Test
    fun pushPreferencesHttpSyncAndLegacyServer404And405Fallback() = runTest {
        var mode = "ok"
        var lastPutBody: String? = null
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.target != "/push/preferences") return MockResponse(code = 404)
                return when (mode) {
                    "ok" -> {
                        if (request.method == "PUT") {
                            lastPutBody = request.body?.utf8()
                            MockResponse(
                                code = 200,
                                body = """{"notify_shared_activity":true,"future_extra_key":"ignored"}""",
                            )
                        } else {
                            MockResponse(
                                code = 200,
                                body = """{"notify_shared_activity":false}""",
                            )
                        }
                    }
                    "404" -> MockResponse(code = 404, body = """{"detail":"Not Found"}""")
                    "405" -> MockResponse(code = 405, body = """{"detail":"Method Not Allowed"}""")
                    else -> MockResponse(code = 500, body = """{"detail":"Internal Error"}""")
                }
            }
        }

        val client = ControlHttpClient(baseUrl(), httpService = OkHttpService())

        // 1. Happy path GET & PUT (including unknown forward-compat field ignored)
        val fetched = client.getPushPreferences("tok-1")
        assertNotNull(fetched)
        assertFalse(fetched.notifySharedActivity)

        val updated = client.putPushPreferences("tok-1", notifySharedActivity = true)
        assertNotNull(updated)
        assertTrue(updated.notifySharedActivity)
        assertTrue(lastPutBody.orEmpty().contains("\"notify_shared_activity\":true"))

        // 2. Old server returning 404 degrades silently to null without throwing
        mode = "404"
        assertNull(client.getPushPreferences("tok-1"))
        assertNull(client.putPushPreferences("tok-1", notifySharedActivity = true))

        // 3. Old server returning 405 degrades silently to null without throwing
        mode = "405"
        assertNull(client.getPushPreferences("tok-1"))
        assertNull(client.putPushPreferences("tok-1", notifySharedActivity = false))

        // 4. Real server 500 still throws so caller can roll back optimistic toggle
        mode = "500"
        assertFailsWith<ControlHttpException> {
            client.putPushPreferences("tok-1", notifySharedActivity = true)
        }

        // 5. Missing field defaults to false
        val emptyDecoded = AAJson.decodeFromString(PushPreferencesResponse.serializer(), "{}")
        assertFalse(emptyDecoded.notifySharedActivity)
    }

    @Test
    fun sharedActivityFilterSilencesSharedAndCollaboratorSessionsWhenToggleOffAndPreservesOldConnectors() {
        // Shared device (ownership == "shared"): suppressed when toggle OFF, allowed when ON
        assertTrue(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = false,
                isSharedDevice = true,
            ),
        )
        assertFalse(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = true,
                isSharedDevice = true,
            ),
        )

        // Owned device with collaborator actor role
        assertTrue(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = false,
                isSharedDevice = false,
                lastActorRole = "collaborator",
                lastActorUserId = "u-collab",
                currentUserId = "u-owner",
            ),
        )
        assertFalse(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = true,
                isSharedDevice = false,
                lastActorRole = "collaborator",
                lastActorUserId = "u-collab",
                currentUserId = "u-owner",
            ),
        )

        // Owned device with distinct lastActorUserId even if role omitted
        assertTrue(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = false,
                isSharedDevice = false,
                lastActorRole = null,
                lastActorUserId = "u-other",
                currentUserId = "u-owner",
            ),
        )

        // Owned device where owner triggered the turn -> never suppressed
        assertFalse(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = false,
                isSharedDevice = false,
                lastActorRole = "owner",
                lastActorUserId = "u-owner",
                currentUserId = "u-owner",
            ),
        )

        // Backward compatibility: older Connector omits aa/last_actor_role & aa/last_actor_user_id -> NOT suppressed
        assertFalse(
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = false,
                isSharedDevice = false,
                lastActorRole = null,
                lastActorUserId = null,
                currentUserId = "u-owner",
            ),
        )
    }

    @Test
    fun manualInterruptTrackerAndRemoteInterruptedAtSuppressCompletionAndErrorNotifications() {
        val fakeClock = FakeClockService(initialNowMs = 1_000_000L)
        val tracker = ManualInterruptTracker(clock = fakeClock)

        // 1. Mark interrupted -> within 15s suppresses complete/error
        tracker.markInterrupted("dev-1", "sess-1")
        fakeClock.advanceBy(5_000L)
        assertTrue(tracker.isRecentlyInterrupted("dev-1", "sess-1"))
        val consumed = tracker.consumeRecentInterrupt("dev-1", "sess-1")
        assertTrue(consumed)
        assertFalse(
            NotificationPolicy.shouldDeliverLocalNotification(
                notificationsEnabled = true,
                notifySharedActivity = false,
                kind = LocalSessionNotificationKind.COMPLETE,
                isAppForegrounded = false,
                isViewingTarget = false,
                isSharedDevice = false,
                locallyInterrupted = consumed,
            ),
        )

        // 2. Second consume returns false (single-use)
        assertFalse(tracker.consumeRecentInterrupt("dev-1", "sess-1"))

        // 3. Expired after 15s window -> does not suppress
        tracker.markInterrupted("dev-1", "sess-2")
        fakeClock.advanceBy(NotificationPolicy.MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS)
        assertFalse(tracker.consumeRecentInterrupt("dev-1", "sess-2"))

        // 4. Sending a new message clears local interrupt marker immediately
        tracker.markInterrupted("dev-1", "sess-3")
        tracker.clear("dev-1", "sess-3")
        assertFalse(tracker.consumeRecentInterrupt("dev-1", "sess-3"))

        // 5. Cross-device remote `aa/last_interrupted_at` suppresses COMPLETE and ERROR, but not APPROVAL
        assertFalse(
            NotificationPolicy.shouldDeliverLocalNotification(
                notificationsEnabled = true,
                notifySharedActivity = false,
                kind = LocalSessionNotificationKind.COMPLETE,
                isAppForegrounded = false,
                isViewingTarget = false,
                isSharedDevice = false,
                lastInterruptedAt = "2026-12-14T09:00:00Z",
            ),
        )
        assertFalse(
            NotificationPolicy.shouldDeliverLocalNotification(
                notificationsEnabled = true,
                notifySharedActivity = false,
                kind = LocalSessionNotificationKind.ERROR,
                isAppForegrounded = false,
                isViewingTarget = false,
                isSharedDevice = false,
                lastInterruptedAt = "2026-12-14T09:00:00Z",
            ),
        )
        assertTrue(
            NotificationPolicy.shouldDeliverLocalNotification(
                notificationsEnabled = true,
                notifySharedActivity = false,
                kind = LocalSessionNotificationKind.APPROVAL,
                isAppForegrounded = false,
                isViewingTarget = false,
                isSharedDevice = false,
                lastInterruptedAt = "2026-12-14T09:00:00Z",
            ),
        )

        // 6. State transition detection
        assertEquals(
            LocalSessionNotificationKind.COMPLETE,
            NotificationPolicy.detectSessionTransition("running", "idle"),
        )
        assertEquals(
            LocalSessionNotificationKind.COMPLETE,
            NotificationPolicy.detectSessionTransition("waiting_interaction", "idle"),
        )
        assertEquals(
            LocalSessionNotificationKind.APPROVAL,
            NotificationPolicy.detectSessionTransition("running", "waiting_interaction"),
        )
        assertEquals(
            LocalSessionNotificationKind.ERROR,
            NotificationPolicy.detectSessionTransition("running", "error"),
        )
        assertNull(NotificationPolicy.detectSessionTransition("idle", "idle"))
        assertNull(NotificationPolicy.detectSessionTransition(null, "idle"))
    }

    @Test
    fun aapSessionAndMergedSummaryDecodeWithAndWithoutNewOptionalExtFields() {
        // Legacy AapSession payload (older Connector missing all 3 new ext keys)
        val legacySessionJson = """
            {
              "id": "codex:s-old",
              "agent": { "id": "codex", "title": "Codex" },
              "title": "Legacy session",
              "status": "idle",
              "created_at": "2026-12-10T00:00:00Z",
              "updated_at": "2026-12-10T01:00:00Z",
              "ext": { "aa/unread": true }
            }
        """.trimIndent()
        val legacySession = AAJson.decodeFromString(AapSession.serializer(), legacySessionJson)
        assertNull(legacySession.lastActorRole)
        assertNull(legacySession.lastActorUserId)
        assertNull(legacySession.lastInterruptedAt)
        val legacySummary = SessionMerge.fromAapSession("dev-1", legacySession)
        assertNull(legacySummary.lastActorRole)
        assertNull(legacySummary.lastActorUserId)
        assertNull(legacySummary.lastInterruptedAt)

        // Legacy cached MergedSessionSummary JSON without new optional fields
        val legacyCachedJson = """
            {
              "id": "codex:s-old",
              "title": "Cached",
              "agent": "codex",
              "device_id": "dev-1",
              "updated_at": "2026-12-10T01:00:00Z"
            }
        """.trimIndent()
        val cached = AAJson.decodeFromString(MergedSessionSummary.serializer(), legacyCachedJson)
        assertNull(cached.lastActorRole)
        assertNull(cached.lastActorUserId)
        assertNull(cached.lastInterruptedAt)

        // New Connector payload carrying all 3 ext keys
        val newSessionJson = """
            {
              "id": "codex:s-new",
              "agent": { "id": "codex", "title": "Codex" },
              "title": "Collab session",
              "status": "idle",
              "created_at": "2026-12-14T00:00:00Z",
              "updated_at": "2026-12-14T01:00:00Z",
              "ext": {
                "aa/last_actor_role": "collaborator",
                "aa/last_actor_user_id": "user-guest-1",
                "aa/last_interrupted_at": "2026-12-14T00:59:55Z"
              }
            }
        """.trimIndent()
        val newSession = AAJson.decodeFromString(AapSession.serializer(), newSessionJson)
        assertEquals("collaborator", newSession.lastActorRole)
        assertEquals("user-guest-1", newSession.lastActorUserId)
        assertEquals("2026-12-14T00:59:55Z", newSession.lastInterruptedAt)
        val newSummary = SessionMerge.fromAapSession("dev-1", newSession)
        assertEquals("collaborator", newSummary.lastActorRole)
        assertEquals("user-guest-1", newSummary.lastActorUserId)
        assertEquals("2026-12-14T00:59:55Z", newSummary.lastInterruptedAt)
    }

    @Test
    fun deviceShareMemberViewDecodesLegacyPayloadWithoutConnectedFieldsAndNewPayloadWithLiveStatus() {
        // Legacy server response omitting connected / active_connections
        val legacyJson = """
            {
              "device_id": "dev-1",
              "shares": [
                {
                  "share_id": "sh-1",
                  "device_id": "dev-1",
                  "guest_user_id": "u-2",
                  "guest_display_name": "Alice",
                  "created_at": "2026-12-12T00:00:00Z"
                }
              ],
              "invites": []
            }
        """.trimIndent()
        val legacyResp = AAJson.decodeFromString(DeviceSharesListResponse.serializer(), legacyJson)
        assertEquals(1, legacyResp.shares.size)
        assertNull(legacyResp.shares.first().connected)
        assertNull(legacyResp.shares.first().activeConnections)

        // New server response with live connection status + forward-compat unknown field
        val newJson = """
            {
              "share_id": "sh-2",
              "device_id": "dev-1",
              "guest_user_id": "u-3",
              "guest_display_name": "Bob",
              "connected": true,
              "active_connections": 2,
              "future_field": "ok"
            }
        """.trimIndent()
        val member = AAJson.decodeFromString(DeviceShareMemberView.serializer(), newJson)
        assertEquals(true, member.connected)
        assertEquals(2, member.activeConnections)
    }
}
