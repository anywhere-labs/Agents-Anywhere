package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
import dev.agentsanywhere.v3.core.cache.InMemoryCacheStore
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.services.FakeClockService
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
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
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

        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = trust,
            identityStore = identity,
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("security-tunnel-test"),
        )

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
    fun localCachePersistsDevicesAndSessionSlicesAndPurgesLegacySnapshots() {
        val backing = InMemoryCacheStore()
        // Simulate legacy snapshot entries from earlier builds
        backing.write("snapshot_index", """["snap_old_1","snap_old_2"]""")
        backing.write("snap_old_1", """{"stale":true}""")
        backing.write("snap_old_2", """{"stale":true}""")

        val cache = LocalCache(backing)
        cache.purgeLegacySnapshots()
        assertNull(backing.read("snapshot_index"))
        assertNull(backing.read("snap_old_1"))
        assertNull(backing.read("snap_old_2"))

        cache.saveDevices(
            listOf(
                ListDevicesResponseDeviceRecord(
                    id = "d1",
                    name = "MacBook Pro",
                    platform = "macos",
                    connectorVersion = "3.0.0",
                    modeHint = "normal",
                    presence = "online",
                    createdAt = "2026-12-12T00:00:00Z",
                    lastSeenAt = "2026-12-12T10:00:00Z",
                ),
            ),
        )
        assertEquals(1, cache.devices().size)
        assertEquals("MacBook Pro", cache.devices().first().name)

        val slice = DeviceSessionSlicePayload(
            projects = listOf("/work/app"),
            sessions = listOf(
                MergedSessionSummary(
                    id = "s1",
                    deviceId = "d1",
                    agent = "claude",
                    title = "Fix Gradle",
                    cwd = "/work/app",
                    state = "idle",
                    updatedAt = "2026-12-12T10:00:00Z",
                ),
            ),
        )
        cache.saveSessionSlice("d1", slice)
        val restored = assertNotNull(cache.sessionSlice("d1"))
        assertEquals(1, restored.sessions.size)
        assertEquals("Fix Gradle", restored.sessions.first().title)
        assertEquals(setOf("d1"), cache.allSessionSlices(listOf("d1", "d2")).keys)

        cache.clear()
        assertTrue(cache.devices().isEmpty())
        assertNull(cache.sessionSlice("d1"))
    }

    @Test
    fun cancellingFirstSingleFlightTunnelCallerNeverPoisonsSecondCaller() = runTest {
        val secure = InMemorySecureStore()
        val identity = ClientIdentityStore(secure)
        val trust = TrustStore(secure, "acct")
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var issuerCalls = 0

        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse {
                issuerCalls += 1
                entered.complete(Unit)
                release.await()
                throw PermissionDeniedException("expected-downstream-error")
            }
        }
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = trust,
            identityStore = identity,
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("security-tunnel-test"),
        )

        val caller1 = launch {
            runCatching { pool.tunnel("dev-1") }
        }
        entered.await()

        val caller2 = async {
            runCatching { pool.tunnel("dev-1") }
        }

        // Cancel caller 1 mid-handshake; shared single-flight MUST keep running inside connectScope!
        caller1.cancelAndJoin()
        release.complete(Unit)

        val caller2Err = caller2.await().exceptionOrNull()
        assertTrue(
            caller2Err is PermissionDeniedException && caller2Err.message?.contains("expected-downstream-error") == true,
            "Expected caller 2 to see the real outcome, NOT caller 1's CancellationException, got: $caller2Err",
        )
        assertEquals(1, issuerCalls)
    }

    @Test
    fun preDispatchTunnelErrorClassificationProtectsNonIdempotentMutations() {
        val routerUnauth = UnauthenticatedException(
            "router 401",
            details = buildJsonObject { put("source", JsonPrimitive("router")) },
        )
        val clientRevoked = UnauthenticatedException(
            "revoked",
            details = buildJsonObject {
                put("source", JsonPrimitive("server"))
                put("reason", JsonPrimitive("client_revoked"))
            },
        )
        assertTrue(DeviceTunnelPool.isPreDispatchTunnelError(routerUnauth))
        assertTrue(DeviceTunnelPool.isPreDispatchTunnelError(UnauthenticatedException("expired")))
        assertFalse(DeviceTunnelPool.isPreDispatchTunnelError(clientRevoked))
        assertTrue(DeviceTunnelPool.isPreDispatchTunnelError(UnavailableException("Client is closed")))
        assertTrue(DeviceTunnelPool.isPreDispatchTunnelError(UnavailableException("transport: client is closed")))
        assertFalse(DeviceTunnelPool.isPreDispatchTunnelError(UnavailableException("upstream timeout")))
        assertFalse(DeviceTunnelPool.isPreDispatchTunnelError(PermissionDeniedException("forbidden")))
    }

    @Test
    fun clientRevocationClassificationHandlesExplicitReasonsHandshakeMatchingAndAntiFalsePositives() = runTest {
        val secure = InMemorySecureStore()
        val identity = ClientIdentityStore(secure)
        val trust = TrustStore(secure, "acct")
        val pinnedPub = Base64Url.encode(ByteArray(32) { (it + 3).toByte() })
        val otherPub = Base64Url.encode(ByteArray(32) { (it + 99).toByte() })

        trust.save(DeviceTrustRecord(deviceId = "dev-enc", devicePub = pinnedPub, requireE2ee = true))
        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
                error("not called in classification unit test")
        }
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = trust,
            identityStore = identity,
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("security-tunnel-test"),
        )
        pool.updateDeviceHint("dev-enc", modeHint = "encrypted", e2ePublicKeyHint = pinnedPub)

        val errRevoked = UnauthenticatedException(
            "revoked by host",
            details = buildJsonObject {
                put("source", JsonPrimitive("server"))
                put("reason", JsonPrimitive("client_revoked"))
            },
        )
        val errNotPaired = UnauthenticatedException(
            "client not paired",
            details = buildJsonObject {
                put("source", JsonPrimitive("server"))
                put("reason", JsonPrimitive("client_not_paired"))
            },
        )
        val errRouter = UnauthenticatedException(
            "router closed",
            details = buildJsonObject {
                put("source", JsonPrimitive("router"))
                put("reason", JsonPrimitive("client_revoked"))
            },
        )
        val errHandshakeServer = UnauthenticatedException(
            "handshake rejected",
            details = buildJsonObject {
                put("source", JsonPrimitive("server"))
                put("reason", JsonPrimitive("e2e_handshake_failed"))
            },
        )
        val errHandshakeClient = UnauthenticatedException(
            "local decode error",
            details = buildJsonObject {
                put("source", JsonPrimitive("client"))
                put("reason", JsonPrimitive("e2e_handshake_failed"))
            },
        )

        // 1. Explicit Connector revocation signals
        assertTrue(pool.isClientRevokedError(errRevoked, "dev-enc"))
        assertTrue(pool.isClientRevokedError(errNotPaired, "dev-enc"))

        // 2. Router refusal is NEVER treated as client revocation
        assertFalse(pool.isClientRevokedError(errRouter, "dev-enc"))

        // 3. Server handshake rejection with UNCHANGED device pubkey == revoked peer
        assertTrue(pool.isClientRevokedError(errHandshakeServer, "dev-enc"))
        assertFalse(pool.isClientRevokedError(errHandshakeClient, "dev-enc"))

        // 4. Server handshake rejection with DIFFERENT device pubkey == key rotation, NOT silent revocation
        pool.updateDeviceHint("dev-enc", modeHint = "encrypted", e2ePublicKeyHint = otherPub)
        assertFalse(pool.isClientRevokedError(errHandshakeServer, "dev-enc"))

        // 5. Anti-false-positive guard: when device flipped to mode_hint = "normal", NEVER classify as revocation!
        pool.updateDeviceHint("dev-enc", modeHint = "normal", e2ePublicKeyHint = pinnedPub)
        assertFalse(pool.isClientRevokedError(errRevoked, "dev-enc"))
        assertFalse(pool.isClientRevokedError(errHandshakeServer, "dev-enc"))

        // 6. Active stream revocation emits listener + converts to TUNNEL_REVOKED (which stops reconnect loops)
        pool.updateDeviceHint("dev-enc", modeHint = "encrypted", e2ePublicKeyHint = pinnedPub)
        val notified = mutableListOf<String>()
        val unsub = pool.addClientRevokedListener { notified += it }
        val converted = pool.handleActiveStreamError("dev-enc", "tun-1", errRevoked, encrypted = true, pinnedPub = pinnedPub)
        assertTrue(converted is PairingException)
        assertEquals(PairingErrorCode.TUNNEL_REVOKED, converted.code)
        assertTrue(converted.code.stopsReconnectLoop)
        assertEquals(listOf("dev-enc"), notified)
        unsub()

        // Non-revocation errors pass through without notifying listeners
        val passThrough = pool.handleActiveStreamError("dev-enc", "tun-1", errRouter, encrypted = true, pinnedPub = pinnedPub)
        assertEquals(errRouter, passThrough)
        assertEquals(listOf("dev-enc"), notified)

        // Terminal stop-loop codes
        assertTrue(PairingErrorCode.TUNNEL_REVOKED.stopsReconnectLoop)
        assertTrue(PairingErrorCode.E2E_NOT_PAIRED.stopsReconnectLoop)
        assertTrue(PairingErrorCode.E2E_REQUIRED_LOCALLY.stopsReconnectLoop)
        assertFalse(PairingErrorCode.E2E_HANDSHAKE_FAILED.stopsReconnectLoop)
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

    @Test
    fun trustStoreAndIdentityStoreServeReadsFromMemoryCacheWithoutRepeatedBackingStoreReads() {
        var getCount = 0
        var putCount = 0
        val delegate = InMemorySecureStore()
        val countingStore = object : dev.agentsanywhere.v3.core.security.SecureStore {
            override fun get(key: String): String? {
                getCount += 1
                return delegate.get(key)
            }
            override fun put(key: String, value: String) {
                putCount += 1
                delegate.put(key, value)
            }
            override fun remove(key: String) {
                delegate.remove(key)
            }
        }

        val trust = TrustStore(countingStore, "acct-cache")
        val pub = Base64Url.encode(ByteArray(32) { (it + 5).toByte() })
        trust.warmCache()
        assertEquals(1, getCount)
        repeat(50) {
            assertEquals(null, trust.record("dev-1"))
            assertTrue(trust.localE2eeDeviceIds().isEmpty())
        }
        assertEquals(1, getCount, "Repeated TrustStore reads must hit RAM cache with zero extra backing reads")

        trust.save(DeviceTrustRecord(deviceId = "dev-1", devicePub = pub, deviceNameHint = "Mac"))
        assertEquals(1, putCount)
        assertEquals("Mac", trust.record("dev-1")?.deviceNameHint)
        // Unchanged name hint must skip both lock write and backing put.
        assertEquals(false, trust.updateNameHint("dev-1", "Mac"))
        assertEquals(1, putCount)
        assertEquals(true, trust.updateNameHint("dev-1", "Mac Studio"))
        assertEquals(2, putCount)
        assertEquals("Mac Studio", trust.record("dev-1")?.deviceNameHint)
        assertEquals(1, getCount)

        val identity = ClientIdentityStore(countingStore)
        val firstPair = identity.getOrCreateKeyPair()
        val getsAfterIdentityInit = getCount
        repeat(20) {
            assertEquals(firstPair.publicKey, identity.publicKey())
            assertEquals(firstPair.privateKey, identity.privateKey())
        }
        assertEquals(getsAfterIdentityInit, getCount, "Repeated identity lookups must hit RAM cache")
    }
}
