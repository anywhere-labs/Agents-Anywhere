package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.PushConfigResponse
import dev.agentsanywhere.v3.core.push.AndroidPushRoute
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushPayloadParser
import dev.agentsanywhere.v3.core.push.PushTokenProvider
import dev.agentsanywhere.v3.core.push.PushTokenRegistrar
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PushCoordinatorTest {

    @Test
    fun respectsPrivacyConsentGatingServerRouteAndDeduplication() = runTest {
        var configResponse: () -> PushConfigResponse = { PushConfigResponse(iosRoute = "apns", androidRoute = "jpush") }
        val uploaded = mutableListOf<Pair<String, String>>()
        val deleted = mutableListOf<String>()
        var sdkActivated = 0

        val registrar = object : PushTokenRegistrar {
            override suspend fun fetchPushConfig(): PushConfigResponse = configResponse()
            override suspend fun putPushToken(clientId: String, token: String, label: String?) {
                uploaded += clientId to token
            }

            override suspend fun deletePushToken(clientId: String) {
                deleted += clientId
            }
        }
        val provider = object : PushTokenProvider {
            override val isConfigured: Boolean = true
            override fun activateAfterConsent(): String {
                sdkActivated += 1
                return "jpush-reg-123"
            }

            override fun currentRegistrationId(): String = "jpush-reg-123"
        }

        val coordinator = PushCoordinator(registrar, provider)

        // Before privacy consent: SDK MUST NOT activate, and server token is unregistered.
        coordinator.syncRegistration(clientId = "cid-1", enabledByUser = true, privacyConsented = false)
        assertEquals(0, sdkActivated)
        assertTrue(uploaded.isEmpty())
        assertEquals(listOf("cid-1"), deleted)

        // After privacy consent with server android_route = jpush: SDK activates and uploads once.
        val s1 = coordinator.syncRegistration(clientId = "cid-1", enabledByUser = true, privacyConsented = true)
        assertEquals(1, sdkActivated)
        assertEquals(AndroidPushRoute.JPUSH, s1.activeRoute)
        assertEquals("jpush-reg-123", s1.registeredToken)
        assertEquals(listOf("cid-1" to "jpush-reg-123"), uploaded)

        // Duplicate sync with same token does not re-upload.
        coordinator.syncRegistration(clientId = "cid-1", enabledByUser = true, privacyConsented = true)
        assertEquals(1, uploaded.size)

        // Server disables Android push -> route becomes disabled without error.
        configResponse = { PushConfigResponse(androidRoute = "disabled") }
        val sDisabled = coordinator.syncRegistration(clientId = "cid-1", enabledByUser = true, privacyConsented = true)
        assertEquals(AndroidPushRoute.DISABLED, sDisabled.activeRoute)
        assertNull(sDisabled.registeredToken)

        // Older server returns 404 on /push/config -> falls back to jpush route.
        configResponse = { throw ControlHttpException(404, "not_found", "Not Found") }
        val sFallback = coordinator.syncRegistration(clientId = "cid-1", enabledByUser = true, privacyConsented = true)
        assertEquals(AndroidPushRoute.JPUSH, sFallback.activeRoute)
        assertEquals("jpush-reg-123", sFallback.registeredToken)

        // Opt-out deletes token.
        coordinator.syncRegistration(clientId = "cid-1", enabledByUser = false, privacyConsented = true)
        assertEquals(2, deleted.size)
        assertNull(coordinator.state.value.registeredToken)
    }

    @Test
    fun payloadParserHandlesJPushPrefixedExtrasAndEnforcesEncryptedPrivacyInvariant() {
        // Normal device JPush extras (`aa_*` prefix per server-v3/aa_control/infra/push/payload.py)
        val normal = assertNotNull(
            PushPayloadParser.parse(
                mapOf(
                    "aa_v" to 1,
                    "aa_event_type" to "approval",
                    "aa_device_id" to "dev-norm",
                    "aa_session_id" to "claude:s42",
                    "aa_encrypted" to false,
                ),
            ),
        )
        assertEquals("dev-norm", normal.deviceId)
        assertEquals("claude:s42", normal.sessionId)
        assertEquals("approval", normal.eventType)
        assertFalse(normal.encryptedDevice)

        // Encrypted device MUST strip session_id even if malformed payload carried one!
        val encrypted = assertNotNull(
            PushPayloadParser.parse(
                mapOf(
                    "aa_event_type" to "approval",
                    "aa_device_id" to "dev-enc",
                    "aa_session_id" to "leaked-session",
                    "aa_encrypted" to "true",
                ),
            ),
        )
        assertEquals("dev-enc", encrypted.deviceId)
        assertNull(encrypted.sessionId, "Encrypted device notification must never expose session_id")
        assertTrue(encrypted.encryptedDevice)

        // Nested `aa` dictionary format also supported
        val nested = assertNotNull(
            PushPayloadParser.parse(
                mapOf(
                    "aa" to mapOf(
                        "device_id" to "dev-2",
                        "session_id" to "codex:s9",
                        "event_type" to "error",
                        "encrypted" to false,
                    ),
                ),
            ),
        )
        assertEquals("dev-2", nested.deviceId)
        assertEquals("codex:s9", nested.sessionId)
        assertEquals("error", nested.eventType)

        // Missing device_id returns null
        assertNull(PushPayloadParser.parse(mapOf("aa_event_type" to "activity")))
    }
}
