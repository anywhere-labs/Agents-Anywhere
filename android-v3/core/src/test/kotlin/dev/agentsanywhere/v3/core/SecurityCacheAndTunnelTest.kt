package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
import dev.agentsanywhere.v3.core.cache.CachedAapSnapshot
import dev.agentsanywhere.v3.core.cache.InMemoryCacheStore
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.TunnelIssuer
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SecurityCacheAndTunnelTest {

    @Test
    fun tunnelPoolEnforcesStrictE2eeAntiDowngradeAndServiceAllowlist() = runTest {
        val secure = InMemorySecureStore()
        val identity = ClientIdentityStore(secure)
        val trust = TrustStore(secure, "acct")
        val pinnedPub = Base64Url.encode(ByteArray(32) { (it + 1).toByte() })
        val otherPub = Base64Url.encode(ByteArray(32) { (it + 77).toByte() })

        var nextGrant = OpenTunnelResponse(
            routerUrl = "wss://router.example",
            credential = "mtun_plain_token",
            tunnelId = "tun-1",
            expiresAt = "2026-12-12T00:00:00Z",
            mode = "normal",
        )
        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse = nextGrant
        }

        val pool = DeviceTunnelPool(issuer = issuer, trustStore = trust, identityStore = identity)

        // 1. Encrypted mode_hint without TrustStore record -> e2e_not_paired
        pool.updateDeviceHint("dev-unpaired", modeHint = "encrypted")
        val errUnpaired = assertFailsWith<PairingException> { pool.tunnel("dev-unpaired") }
        assertEquals(PairingErrorCode.E2E_NOT_PAIRED, errUnpaired.code)

        // 2. Locally pinned E2EE device where server lies mode_hint = "normal" -> e2e_required_locally
        trust.save(DeviceTrustRecord(deviceId = "dev-pinned", devicePub = pinnedPub, requireE2ee = true))
        pool.updateDeviceHint("dev-pinned", modeHint = "normal")
        val errDowngradeHint = assertFailsWith<PairingException> { pool.tunnel("dev-pinned") }
        assertEquals(PairingErrorCode.E2E_REQUIRED_LOCALLY, errDowngradeHint.code)

        // 3. Locally pinned E2EE device where server advertises a different public key -> device_pub_mismatch
        pool.updateDeviceHint("dev-pinned", modeHint = "encrypted", e2ePublicKeyHint = otherPub)
        val errPubMismatch = assertFailsWith<PairingException> { pool.tunnel("dev-pinned") }
        assertEquals(PairingErrorCode.DEVICE_PUB_MISMATCH, errPubMismatch.code)

        // 4. Locally pinned E2EE device where server returns non-E2E `mtun_` credential -> e2e_required_locally
        pool.updateDeviceHint("dev-pinned", modeHint = "encrypted", e2ePublicKeyHint = pinnedPub)
        val errPlainCred = assertFailsWith<PairingException> { pool.tunnel("dev-pinned") }
        assertEquals(PairingErrorCode.E2E_REQUIRED_LOCALLY, errPlainCred.code)

        // 5. Generic bridge call to non-whitelisted service rejected with PermissionDeniedException
        assertFailsWith<PermissionDeniedException> {
            pool.invokeWhitelistedUnary("dev-pinned", "aa.v3.LocalAdmin", "shutdown", JsonObject(emptyMap()))
        }
    }

    @Test
    fun localCacheBoundsRecentSnapshotsWithLruAndClearsCleanly() {
        val cache = LocalCache(InMemoryCacheStore(), maxSnapshots = 2)
        cache.saveConversationSnapshot(CachedAapSnapshot("d1", "s1", buildJsonObject { put("epoch", "1") }))
        cache.saveConversationSnapshot(CachedAapSnapshot("d1", "s2", buildJsonObject { put("epoch", "2") }))
        cache.saveConversationSnapshot(CachedAapSnapshot("d1", "s3", buildJsonObject { put("epoch", "3") }))

        assertEquals(2, cache.cachedSnapshotCount())
        assertNull(cache.conversationSnapshot("d1", "s1"), "Oldest snapshot should be evicted")
        assertNotNull(cache.conversationSnapshot("d1", "s2"))
        assertNotNull(cache.conversationSnapshot("d1", "s3"))

        cache.clear()
        assertNull(cache.conversationSnapshot("d1", "s2"))
        assertEquals(0, cache.cachedSnapshotCount())
    }

    @Test
    fun aapRawWatchEnvelopeExtractsLightweightMetadataWhileKeepingFullRawJson() {
        val rawSnapshotEvent = AAJson.parseToJsonElement(
            """
            {
              "type": "snapshot",
              "snapshot": {
                "session": {
                  "id": "claude:abc",
                  "agent": { "id": "claude", "title": "Claude Code" },
                  "title": "Fix Gradle",
                  "cwd": "/work/app",
                  "status": "waiting_interaction",
                  "created_at": "2026-12-10T10:00:00Z",
                  "updated_at": "2026-12-10T10:05:00Z",
                  "capabilities": {
                    "send": { "supported": true, "available": true },
                    "interrupt": { "supported": true, "available": false }
                  },
                  "selections": [
                    { "id": "model", "kind": "single", "role": "model", "label": "Model", "value": "claude-opus-4" }
                  ],
                  "commands": [],
                  "actions": [],
                  "ext": { "aa/pinned": true, "aa/unread": false }
                },
                "load": { "state": "ready" },
                "epoch": "ep-9",
                "turns": [
                  { "id": "t1", "seq": 1, "status": "completed", "started_at": "2026-12-10T10:00:00Z", "items": [{ "id": "i1", "seq": 1, "type": "message", "parts": [{ "type": "text", "text": "Untouched markdown body" }] }] }
                ],
                "has_more": true,
                "queued": [],
                "interactions": [
                  {
                    "id": "int-1",
                    "role": "approval",
                    "blocking": true,
                    "title": "Run shell command",
                    "summary": "./gradlew :core:test",
                    "actions": [
                      { "id": "allow", "kind": "button", "label": "允许", "tone": "accent" },
                      { "id": "deny", "kind": "button", "label": "拒绝", "tone": "danger" }
                    ],
                    "created_at": "2026-12-10T10:04:00Z"
                  }
                ],
                "slots": []
              }
            }
            """.trimIndent(),
        )

        val env = AapRawWatchEnvelope.fromRaw(rawSnapshotEvent)
        assertEquals("snapshot", env.type)
        assertEquals("ep-9", env.snapshotMetadata?.epoch)
        assertEquals(true, env.snapshotMetadata?.hasMore)
        val session = requireNotNull(env.session)
        assertEquals("claude:abc", session.id)
        assertTrue(session.isPinned)
        assertTrue(session.capabilityAvailable("send"))
        assertEquals(false, session.capabilityAvailable("interrupt"))
        assertEquals("claude-opus-4", session.selections.firstOrNull()?.stringValue)
        assertEquals(1, env.interactions?.size)
        assertEquals("Run shell command", env.interactions?.first()?.title)
        // Raw JSON still carries the full untouched turns array for WebView forwarding.
        val turns = env.raw.asObj?.get("snapshot").asObj?.get("turns").asArr
        assertEquals(1, turns?.size)
    }
}
