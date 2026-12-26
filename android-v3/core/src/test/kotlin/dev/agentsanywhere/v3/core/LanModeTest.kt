package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.LanRelayedPeerInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.lan.ExistingDeviceSource
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import dev.agentsanywhere.v3.core.lan.LanAntiDetourDecision
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanDiscoveredService
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHelloResult
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanPairingBlockedException
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPairingPollOutcome
import dev.agentsanywhere.v3.core.lan.LanPairingStartOutcome
import dev.agentsanywhere.v3.core.lan.LanPairingUriPayload
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanProbeOptions
import dev.agentsanywhere.v3.core.lan.LanProbeResult
import dev.agentsanywhere.v3.core.lan.LanRelayedMeshCallRpc
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.mesh.TunnelIssuer
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.E2EKeyPair
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LanModeTest {

    @Serializable
    private data class ProofVectorFile(
        val version: Int,
        @SerialName("domain_separator") val domainSeparator: String,
        val vectors: List<ProofVector>,
    )

    @Serializable
    private data class ProofVector(
        val name: String,
        @SerialName("host_private_key") val hostPrivateKey: String,
        @SerialName("host_public_key") val hostPublicKey: String,
        @SerialName("client_private_key") val clientPrivateKey: String,
        @SerialName("client_public_key") val clientPublicKey: String,
        @SerialName("device_id") val deviceId: String,
        @SerialName("timestamp_ms") val timestampMs: Long,
        val nonce: String,
        @SerialName("expected_shared_secret") val expectedSharedSecret: String,
        @SerialName("expected_proof") val expectedProof: String,
    )

    private fun contractsDir(): File {
        val prop = System.getProperty("aa.contracts")
        if (!prop.isNullOrBlank()) return File(prop)
        return File("../contracts/aa-v3")
    }

    // ── 1. Golden Vectors (contracts/aa-v3/lan-tunnel-proof-vectors.json) ──

    @Test
    fun lanTunnelProofMatchesCrossPlatformGoldenVectors() {
        val file = File(contractsDir(), "lan-tunnel-proof-vectors.json")
        assertTrue(file.isFile, "Missing golden vector file: ${file.absolutePath}")
        val parsed = AAJson.decodeFromString(ProofVectorFile.serializer(), file.readText())
        assertEquals(1, parsed.version)
        assertTrue(parsed.vectors.isNotEmpty())

        for (v in parsed.vectors) {
            val sharedClient = LanCrypto.deriveLanTunnelSharedSecret(v.clientPrivateKey, v.hostPublicKey)
            val sharedHost = LanCrypto.deriveLanTunnelSharedSecret(v.hostPrivateKey, v.clientPublicKey)
            assertEquals(v.expectedSharedSecret, Base64Url.encode(sharedClient), "client shared secret (${v.name})")
            assertEquals(v.expectedSharedSecret, Base64Url.encode(sharedHost), "host shared secret (${v.name})")

            val clientProof = LanCrypto.computeLanTunnelProof(
                privateKeyBase64Url = v.clientPrivateKey,
                peerPublicKeyBase64Url = v.hostPublicKey,
                deviceId = v.deviceId,
                clientPubKeyBase64Url = v.clientPublicKey,
                timestampMs = v.timestampMs,
                nonce = v.nonce,
            )
            assertEquals(v.expectedProof, clientProof, "client proof (${v.name})")

            assertTrue(
                LanCrypto.verifyLanTunnelProof(
                    privateKeyBase64Url = v.hostPrivateKey,
                    peerPublicKeyBase64Url = v.clientPublicKey,
                    deviceId = v.deviceId,
                    clientPubKeyBase64Url = v.clientPublicKey,
                    timestampMs = v.timestampMs,
                    nonce = v.nonce,
                    proof = clientProof,
                ),
            )
            // Tamper checks
            assertFalse(
                LanCrypto.verifyLanTunnelProof(
                    privateKeyBase64Url = v.hostPrivateKey,
                    peerPublicKeyBase64Url = v.clientPublicKey,
                    deviceId = v.deviceId,
                    clientPubKeyBase64Url = v.clientPublicKey,
                    timestampMs = v.timestampMs + 1L,
                    nonce = v.nonce,
                    proof = clientProof,
                ),
            )
            assertFalse(
                LanCrypto.verifyLanTunnelProof(
                    privateKeyBase64Url = v.hostPrivateKey,
                    peerPublicKeyBase64Url = v.clientPublicKey,
                    deviceId = v.deviceId,
                    clientPubKeyBase64Url = v.clientPublicKey,
                    timestampMs = v.timestampMs,
                    nonce = "${v.nonce}x",
                    proof = clientProof,
                ),
            )
        }
    }

    // ── 2. URI & Endpoint Parsing / Merging ──

    @Test
    fun pairingUriRoundTripAndEndpointParsing() {
        val kp = E2EKeyPair.generate()
        val original = LanPairingUriPayload(
            version = 1,
            deviceId = "550e8400-e29b-41d4-a716-446655440000",
            e2ePublicKey = kp.publicKey,
            port = 17420,
            endpoints = listOf(
                LanEndpoint("192.168.1.42", 17420, LanEndpointKind.LAN.wire),
                LanEndpoint("100.88.1.9", 17420, LanEndpointKind.VPN.wire),
                LanEndpoint("fd7a:115c:a1e0::1", 17421, LanEndpointKind.VPN.wire),
                LanEndpoint("mac.local", 17420, LanEndpointKind.MDNS.wire),
            ),
            deviceName = "主力 Mac",
            deviceColor = "emerald",
            pairToken = "tok_0123456789abcdef",
        )
        val encoded = LanCrypto.encodeLanPairingUri(original)
        assertTrue(encoded.startsWith("aa-lan://v1?"))

        val decoded = LanCrypto.parseLanPairingUri(encoded)
        assertNotNull(decoded)
        assertEquals(original.deviceId, decoded.deviceId)
        assertEquals(original.e2ePublicKey, decoded.e2ePublicKey)
        assertEquals(17420, decoded.port)
        assertEquals("主力 Mac", decoded.deviceName)
        assertEquals("emerald", decoded.deviceColor)
        assertEquals("tok_0123456789abcdef", decoded.pairToken)
        assertEquals(4, decoded.endpoints.size)
        assertEquals(LanEndpointKind.LAN, decoded.endpoints[0].endpointKind)
        assertEquals(LanEndpointKind.VPN, decoded.endpoints[1].endpointKind)
        assertEquals(17421, decoded.endpoints[2].port)
        assertEquals("fd7a:115c:a1e0::1", decoded.endpoints[2].host)
        assertEquals(LanEndpointKind.MDNS, decoded.endpoints[3].endpointKind)

        // Invalid URIs rejected
        assertNull(LanCrypto.parseLanPairingUri("https://example.com"))
        assertNull(LanCrypto.parseLanPairingUri("aa-lan://v2?id=a&pk=${kp.publicKey}&h=192.168.1.2"))
        assertNull(LanCrypto.parseLanPairingUri("aa-lan://v1?id=a&pk=not_a_32b_key&h=192.168.1.2"))
        assertNull(LanCrypto.parseLanPairingUri("aa-lan://v1?id=a&pk=${kp.publicKey}&h="))

        // Manual endpoint parser edge cases
        assertEquals(LanEndpoint("192.168.1.42", 17420, "custom"), LanCrypto.parseEndpointString("192.168.1.42"))
        assertEquals(LanEndpoint("192.168.1.42", 18000, "custom"), LanCrypto.parseEndpointString("192.168.1.42:18000"))
        assertEquals(LanEndpoint("fd7a::1", 17420, "custom"), LanCrypto.parseEndpointString("[fd7a::1]"))
        assertEquals(LanEndpoint("fd7a::1", 17425, "custom"), LanCrypto.parseEndpointString("[fd7a::1]:17425"))
        assertEquals(LanEndpoint("fd7a::1", 17420, "custom"), LanCrypto.parseEndpointString("fd7a::1"))
        assertEquals(LanEndpoint("mac.local", 17422, "custom"), LanCrypto.parseEndpointString("http://mac.local:17422/lan/hello"))
        assertNull(LanCrypto.parseEndpointString("192.168.1.1:99999"))
        assertNull(LanCrypto.parseEndpointString("   "))

        // Endpoint merge keeps custom addresses & orders custom > lan > vpn > mdns
        val existing = listOf(
            LanEndpoint("my.custom.host", 17420, LanEndpointKind.CUSTOM.wire),
            LanEndpoint("192.168.1.10", 17420, LanEndpointKind.LAN.wire),
        )
        val remote = listOf(
            LanEndpoint("mac.local", 17420, LanEndpointKind.MDNS.wire),
            LanEndpoint("100.88.1.9", 17420, LanEndpointKind.VPN.wire),
            LanEndpoint("192.168.1.42", 17420, LanEndpointKind.LAN.wire),
        )
        val merged = LanCrypto.mergeEndpoints(existing, remote)
        assertEquals(listOf("custom", "lan", "vpn", "mdns"), merged.map { it.kind })
        assertEquals("my.custom.host", merged[0].host)
    }

    // ── 3. Happy Eyeballs Multi-Endpoint Probing & Fingerprint Protection ──

    @Test
    fun happyEyeballsProberRespectsPinnedLastGoodStaggerAndRejectsIdentityMismatch() = runTest {
        val kpGood = E2EKeyPair.generate()
        val kpWrong = E2EKeyPair.generate()
        val goodHello = LanHelloPayload(
            protocolVersion = 1,
            deviceId = "dev-good",
            deviceName = "Mac Studio",
            e2ePublicKey = kpGood.publicKey,
            endpoints = listOf(LanEndpoint("100.88.1.9", 17420, "vpn")),
            serverTimeMs = 1_797_334_000_000L,
        )
        val wrongHello = goodHello.copy(deviceId = "dev-stranger", e2ePublicKey = kpWrong.publicKey)

        val ep1 = LanEndpoint("192.168.1.42", 17420, "lan")
        val ep2 = LanEndpoint("100.88.1.9", 17420, "vpn")
        val ep3 = LanEndpoint("192.168.1.99", 17420, "lan")

        // (a) Pinned endpoint probes ONLY that endpoint
        val pinnedTried = CopyOnWriteArrayList<String>()
        val pinnedProber = LanEndpointProber { ep, _ ->
            pinnedTried.add(ep.key)
            LanHelloResult(ep, goodHello, 12L)
        }
        val pinnedRes = pinnedProber.probe(
            listOf(ep1, ep2),
            LanProbeOptions(pinnedEndpoint = ep2.key, expectedDeviceId = "dev-good", expectedE2ePublicKey = kpGood.publicKey),
        )
        assertIs<LanProbeResult.Success>(pinnedRes)
        assertEquals(ep2.key, pinnedRes.endpointKey)
        assertEquals(listOf(ep2.key), pinnedTried.toList())

        // (b) Staggered race: primary stalls, VPN ep2 wins after stagger; ep1 has IP collision (wrong device_id)
        val raceTried = CopyOnWriteArrayList<String>()
        val raceProber = LanEndpointProber { ep, _ ->
            raceTried.add(ep.key)
            when (ep.host) {
                ep3.host -> {
                    delay(1_000L) // stale lastGood stalls
                    LanHelloResult(ep, wrongHello, 1000L)
                }
                ep1.host -> {
                    delay(10L)
                    LanHelloResult(ep, wrongHello, 10L) // IP collision on new Wi-Fi!
                }
                else -> {
                    delay(20L)
                    LanHelloResult(ep, goodHello, 20L)
                }
            }
        }
        val raceRes = raceProber.probe(
            listOf(ep1, ep2, ep3),
            LanProbeOptions(
                lastGoodEndpoint = ep3.key,
                expectedDeviceId = "dev-good",
                expectedE2ePublicKey = kpGood.publicKey,
                staggerMs = 50L,
            ),
        )
        assertIs<LanProbeResult.Success>(raceRes)
        assertEquals(ep2.key, raceRes.endpointKey)
        assertEquals(ep3.key, raceTried.first()) // lastGood tried first

        // (c) All endpoints return wrong public key -> Failure with mismatchDetected = true
        val mismatchProber = LanEndpointProber { ep, _ -> LanHelloResult(ep, wrongHello, 5L) }
        val mismatchRes = mismatchProber.probe(
            listOf(ep1, ep2),
            LanProbeOptions(expectedDeviceId = "dev-good", expectedE2ePublicKey = kpGood.publicKey, staggerMs = 10L),
        )
        val fail = assertIs<LanProbeResult.Failure>(mismatchRes)
        assertTrue(fail.mismatchDetected)
    }

    // ── 4. Anti-Detour Rules ──

    @Test
    fun antiDetourBlocksCloudAndDirectDuplicatesAndFiltersRelayedPeers() {
        val cloudA = ListDevicesResponseDeviceRecord(
            id = "cloud-uuid-a",
            name = "Cloud Mac",
            platform = "darwin",
            connectorVersion = "3.0.0",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-12-15T00:00:00Z",
            lastSeenAt = "2026-12-15T00:00:00Z",
        )
        val directB = LanPeerRecord(
            peerDeviceId = "lan-uuid-b",
            cloudDeviceId = "cloud-uuid-b",
            name = "Direct Linux",
            e2ePublicKey = E2EKeyPair.generate().publicKey,
            endpoints = listOf(LanEndpoint("192.168.1.50", 17420, "lan")),
        )

        // Matching cloud device via cloud_device_id even though lan device_id differs -> BLOCKED!
        val d1 = LanAntiDetour.checkDirectAdd(
            deviceId = "lan-uuid-a",
            cloudDeviceId = "cloud-uuid-a",
            cloudDevices = listOf(cloudA),
            directLanPeers = listOf(directB),
        )
        val b1 = assertIs<LanAntiDetourDecision.BlockedAlreadyInList>(d1)
        assertEquals(ExistingDeviceSource.CLOUD, b1.source)
        assertEquals("Cloud Mac", b1.existingDeviceName)

        // Matching direct LAN peer via peer_device_id -> BLOCKED!
        val d2 = LanAntiDetour.checkDirectAdd(
            deviceId = "lan-uuid-b",
            cloudDeviceId = null,
            cloudDevices = listOf(cloudA),
            directLanPeers = listOf(directB),
        )
        val b2 = assertIs<LanAntiDetourDecision.BlockedAlreadyInList>(d2)
        assertEquals(ExistingDeviceSource.DIRECT_LAN, b2.source)

        // NSD discovered service matching cloud device -> BLOCKED!
        val nsd = LanDiscoveredService(
            serviceName = "Cloud Mac",
            deviceId = "cloud-uuid-a",
            displayName = "Cloud Mac",
            host = "192.168.1.20",
            port = 17420,
        )
        assertIs<LanAntiDetourDecision.BlockedAlreadyInList>(
            LanAntiDetour.checkDiscoveredForDirectAdd(nsd, listOf(cloudA), listOf(directB)),
        )

        // Unseen device -> ALLOWED
        assertIs<LanAntiDetourDecision.Allowed>(
            LanAntiDetour.checkDirectAdd("lan-uuid-c", "cloud-uuid-c", listOf(cloudA), listOf(directB)),
        )

        // Relayed peer filtering: drops cloud-matched, direct-matched, and deduplicates preferring online
        val relayed = listOf(
            LanRelayedPeerEntry("lan-uuid-a", "cloud-uuid-a", "Dup Cloud", status = LanPeerConnectionStatus.ONLINE, relayHostDeviceId = "lan-uuid-b", relayHostName = "Direct Linux"),
            LanRelayedPeerEntry("lan-uuid-b", null, "Dup Direct", status = LanPeerConnectionStatus.ONLINE, relayHostDeviceId = "lan-uuid-x", relayHostName = "Other"),
            LanRelayedPeerEntry("lan-uuid-c", null, "GPU Box", status = LanPeerConnectionStatus.OFFLINE, relayHostDeviceId = "host-1", relayHostName = "Host 1", relayHostOnline = true),
            LanRelayedPeerEntry("lan-uuid-c", null, "GPU Box", status = LanPeerConnectionStatus.ONLINE, relayHostDeviceId = "host-2", relayHostName = "Host 2", relayHostOnline = true),
        )
        val filtered = LanAntiDetour.filterRelayedPeers(relayed, listOf(cloudA), listOf(directB))
        assertEquals(1, filtered.size)
        assertEquals("lan-uuid-c", filtered[0].peerDeviceId)
        assertEquals("host-2", filtered[0].relayHostDeviceId)
    }

    // ── 5. Tunnel Open Timestamp-Skew Retry, Revocation, and Pairing Flows (MockWebServer) ──

    @Test
    fun lanHttpOpenTunnelCalibratesTimestampSkewAndHandlesRevocation() = runBlocking {
        val hostKp = E2EKeyPair.generate()
        val clientKp = E2EKeyPair.generate()
        val deviceId = "lan-dev-1"
        val serverNowMs = 1_800_000_000_000L
        val skewedClientNowMs = serverNowMs - 600_000L // 10 minutes behind!

        val seenNonces = CopyOnWriteArrayList<String>()
        val openCalls = AtomicInteger(0)

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.target == "/lan/tunnel/open") {
                    val callNum = openCalls.incrementAndGet()
                    val bodyText = request.body?.utf8().orEmpty()
                    val req = AAJson.decodeFromString<dev.agentsanywhere.v3.core.lan.LanTunnelOpenRequest>(bodyText)
                    seenNonces.add(req.nonce)
                    if (callNum == 1) {
                        return MockResponse(
                            code = 401,
                            body = """{"error":"timestamp_skew","message":"skew","server_time_ms":$serverNowMs}""",
                        )
                    }
                    if (callNum == 2) {
                        val proofValid = LanCrypto.verifyLanTunnelProof(
                            privateKeyBase64Url = hostKp.privateKey,
                            peerPublicKeyBase64Url = req.clientPub,
                            deviceId = deviceId,
                            clientPubKeyBase64Url = req.clientPub,
                            timestampMs = req.timestampMs,
                            nonce = req.nonce,
                            proof = req.proof,
                        )
                        if (!proofValid) return MockResponse(code = 401, body = """{"error":"invalid_proof"}""")
                        return MockResponse(
                            code = 200,
                            body = """{"tunnel_id":"tun_1","credential":"mtun_e2e.abc","device_id":"$deviceId","e2e_public_key":"${hostKp.publicKey}","ws_path":"/mesh","expires_at":"2026-12-16T00:00:00Z"}""",
                        )
                    }
                    return MockResponse(code = 403, body = """{"error":"client_not_paired","message":"revoked"}""")
                }
                return MockResponse(code = 404)
            }
        }
        server.start()
        try {
            val http = LanHttpClient(
                httpService = OkHttpService.directLan(),
                clock = FakeClockService(initialNowMs = skewedClientNowMs),
            )
            val ep = LanEndpoint("127.0.0.1", server.port, "lan")
            val opened = http.openTunnel(
                endpoint = ep,
                deviceId = deviceId,
                peerPublicKey = hostKp.publicKey,
                clientPrivateKey = clientKp.privateKey,
                clientPublicKey = clientKp.publicKey,
            )
            assertEquals("tun_1", opened.response.tunnelId)
            assertEquals("ws://127.0.0.1:${server.port}/mesh", opened.wsUrl)
            assertEquals(600_000L, opened.clockOffsetMs)
            assertEquals(2, openCalls.get())
            assertEquals(2, seenNonces.size)
            assertNotEquals(seenNonces[0], seenNonces[1], "Retry after timestamp_skew MUST use a fresh nonce")

            // 3rd call returns 403 client_not_paired -> TUNNEL_REVOKED
            val err = assertFailsWith<PairingException> {
                http.openTunnel(
                    endpoint = ep,
                    deviceId = deviceId,
                    peerPublicKey = hostKp.publicKey,
                    clientPrivateKey = clientKp.privateKey,
                    clientPublicKey = clientKp.publicKey,
                )
            }
            assertEquals(PairingErrorCode.TUNNEL_REVOKED, err.code)
        } finally {
            server.close()
        }
    }

    @Test
    fun lanPairingCoordinatorSupportsInstantTokenAndCommitRevealSasAndEnforcesAntiDetour() = runBlocking {
        val hostKp = E2EKeyPair.generate()
        val deviceId = "lan-host-mac"
        val cloudId = "cloud-host-mac"
        val nonceD = SasCrypto.generateRandomNonce()
        val nonceDB64 = Base64Url.encode(nonceD)
        var capturedCommit = ""
        var capturedClientPub = ""
        var capturedPairingId = ""
        var pollStep = 0

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = request.body?.utf8().orEmpty()
                return when (request.target) {
                    "/lan/hello" -> MockResponse(
                        code = 200,
                        body = """{"protocol_version":1,"device_id":"$deviceId","cloud_device_id":"$cloudId","device_name":"Office Mac","device_color":"blue","platform":"darwin","connector_version":"3.0.0-beta.8","e2e_public_key":"${hostKp.publicKey}","endpoints":[{"host":"127.0.0.1","port":${server.port},"kind":"lan"}],"server_time_ms":1797334000000}""",
                    )
                    "/lan/pair/start" -> {
                        val req = AAJson.decodeFromString<dev.agentsanywhere.v3.core.lan.LanPairStartRequest>(body)
                        capturedPairingId = req.pairingId
                        capturedClientPub = req.clientPub
                        capturedCommit = req.commit
                        if (req.pairToken == "good_tok") {
                            MockResponse(
                                code = 200,
                                body = """{"pairing_id":"${req.pairingId}","device_id":"$deviceId","e2e_public_key":"${hostKp.publicKey}","status":"approved","expires_at":"2026-12-16T00:00:00Z"}""",
                            )
                        } else {
                            pollStep = 0
                            MockResponse(
                                code = 200,
                                body = """{"pairing_id":"${req.pairingId}","device_id":"$deviceId","status":"awaiting_allow","expires_at":"2026-12-16T00:00:00Z"}""",
                            )
                        }
                    }
                    "/lan/pair/status" -> {
                        pollStep += 1
                        when (pollStep) {
                            1 -> MockResponse(
                                code = 200,
                                body = """{"pairing_id":"$capturedPairingId","device_id":"$deviceId","status":"pending_reveal","expires_at":"2026-12-16T00:00:00Z","d_pub":"${hostKp.publicKey}","nonce_d":"$nonceDB64"}""",
                            )
                            else -> MockResponse(
                                code = 200,
                                body = """{"pairing_id":"$capturedPairingId","device_id":"$deviceId","status":"approved","expires_at":"2026-12-16T00:00:00Z"}""",
                            )
                        }
                    }
                    "/lan/pair/reveal" -> {
                        val req = AAJson.decodeFromString<dev.agentsanywhere.v3.core.lan.LanPairRevealRequest>(body)
                        val recomputed = SasCrypto.computeCommitBase64Url(deviceId, capturedPairingId, capturedClientPub, Base64Url.decode32(req.nonceC))
                        assertEquals(capturedCommit, recomputed)
                        MockResponse(
                            code = 200,
                            body = """{"pairing_id":"$capturedPairingId","device_id":"$deviceId","status":"pending_confirm","expires_at":"2026-12-16T00:00:00Z"}""",
                        )
                    }
                    else -> MockResponse(code = 404)
                }
            }
        }
        server.start()
        try {
            val http = LanHttpClient(
                httpService = OkHttpService.directLan(),
                clock = FakeClockService(initialNowMs = 1_797_334_000_000L),
            )
            val prober = LanEndpointProber(http)
            val idStore = ClientIdentityStore(InMemorySecureStore())
            val coord = LanPairingCoordinator(http, prober, idStore, FakeClockService())

            // (a) Anti-detour blocks when cloud_device_id is already in cloud list
            val existingCloud = listOf(
                ListDevicesResponseDeviceRecord(
                    id = cloudId,
                    name = "Office Mac",
                    platform = "darwin",
                    connectorVersion = "3.0.0",
                    modeHint = "normal",
                    presence = "online",
                    createdAt = "2026-12-15T00:00:00Z",
                    lastSeenAt = "2026-12-15T00:00:00Z",
                ),
            )
            assertFailsWith<LanPairingBlockedException> {
                coord.startPairing(
                    endpoints = listOf(LanEndpoint("127.0.0.1", server.port, "custom")),
                    clientLabel = "Pixel 9",
                    cloudDevices = existingCloud,
                )
            }

            // (b) Instant QR token flow
            val qrUri = LanCrypto.encodeLanPairingUri(
                LanPairingUriPayload(
                    deviceId = deviceId,
                    e2ePublicKey = hostKp.publicKey,
                    port = server.port,
                    endpoints = listOf(LanEndpoint("127.0.0.1", server.port, "lan")),
                    deviceName = "Office Mac",
                    pairToken = "good_tok",
                ),
            )
            val fast = coord.startPairing(uri = qrUri, clientLabel = "Pixel 9")
            val approvedFast = assertIs<LanPairingStartOutcome.ApprovedImmediately>(fast)
            assertEquals(deviceId, approvedFast.record.peerDeviceId)
            assertEquals("Office Mac", approvedFast.record.name)

            // (c) Manual IP Commit-Reveal 8-char SAS flow
            val manual = coord.startPairing(
                endpoints = listOf(LanEndpoint("127.0.0.1", server.port, "custom")),
                clientLabel = "Pixel 9",
            )
            val awaiting = assertIs<LanPairingStartOutcome.AwaitingAllow>(manual)
            val step1 = coord.poll(awaiting.pairingId)
            val challenge = assertIs<LanPairingPollOutcome.ChallengeReady>(step1)
            assertEquals(9, challenge.challenge.sasCode.length) // XXXX-XXXX
            assertEquals("pending_confirm", challenge.status)

            val step2 = coord.poll(awaiting.pairingId)
            val approvedSas = assertIs<LanPairingPollOutcome.Approved>(step2)
            assertEquals(deviceId, approvedSas.record.peerDeviceId)
            assertEquals(cloudId, approvedSas.record.cloudDeviceId)
        } finally {
            server.close()
        }
    }

    // ── 6. Strict 1-Hop Jump Relay Routing & Hop-Limit Enforcement ──

    private class DuplexDispatchedMarker : RuntimeException("duplex_dispatched")

    @Test
    fun relayedMeshCallRpcRoutesUnaryStreamAndTerminalDuplexAndBlocksSecondHop() = runTest {
        val unaryCalls = mutableListOf<Triple<String, String, JsonObject>>()
        val streamCalls = mutableListOf<Triple<String, String, JsonObject>>()
        val duplexCalls = mutableListOf<Triple<String, String, JsonObject>>()
        val fakeScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        val fakeHostRpc = object : MeshCallRpc {
            override val scope: CoroutineScope = fakeScope

            override suspend fun unary(service: String, method: String, request: JsonElement, options: CallOptions): JsonElement {
                val obj = request as JsonObject
                unaryCalls.add(Triple(service, method, obj))
                assertEquals("host-a", options.instance)
                return buildJsonObject {
                    put("payload", buildJsonObject { put("ok", true); put("echo_method", obj["method"]!!.jsonPrimitive.content) })
                }
            }

            override fun serverStream(service: String, method: String, request: JsonElement, options: CallOptions): Flow<JsonElement> {
                val obj = request as JsonObject
                streamCalls.add(Triple(service, method, obj))
                return flowOf(
                    buildJsonObject { put("payload", buildJsonObject { put("seq", 1) }) },
                    buildJsonObject { put("payload", buildJsonObject { put("seq", 2) }) },
                )
            }

            override suspend fun clientStream(service: String, method: String, request: JsonElement, items: Flow<JsonElement>, options: CallOptions): JsonElement {
                error("unexpected clientStream")
            }

            override suspend fun duplex(service: String, method: String, request: JsonElement, options: CallOptions): DuplexCall<JsonElement, JsonElement> {
                val obj = request as JsonObject
                assertEquals("host-a", options.instance)
                duplexCalls.add(Triple(service, method, obj))
                throw DuplexDispatchedMarker()
            }

            override fun withOptions(options: CallOptions): MeshCallRpc = this
        }

        val relayed = LanRelayedMeshCallRpc(fakeHostRpc, relayHostDeviceId = "host-a", peerDeviceId = "peer-b")

        // Unary forwarded to aa.v3.Device/lan_relay_unary
        val unaryRes = relayed.unary(
            "aap.v1.Agents",
            "get_agents",
            buildJsonObject { put("x", 1) },
            CallOptions.DEFAULT.withTimeoutMs(900_000L), // clamped to 300_000
        ) as JsonObject
        assertEquals(true, unaryRes["ok"]?.jsonPrimitive?.content?.toBoolean())
        assertEquals(1, unaryCalls.size)
        assertEquals(DeviceClient.SERVICE_NAME, unaryCalls[0].first)
        assertEquals("lan_relay_unary", unaryCalls[0].second)
        assertEquals("peer-b", unaryCalls[0].third["peer_device_id"]?.jsonPrimitive?.content)
        assertEquals("300000", unaryCalls[0].third["timeout_ms"]?.jsonPrimitive?.content)

        // Server stream forwarded to aa.v3.Device/lan_relay_stream
        val frames = relayed.serverStream("aap.v1.Sessions", "watch_sessions", buildJsonObject {}).toList()
        assertEquals(2, frames.size)
        assertEquals("lan_relay_stream", streamCalls[0].second)

        // Duplex terminal attach forwarded to aa.v3.Device/lan_relay_terminal_attach
        assertFailsWith<DuplexDispatchedMarker> {
            relayed.duplex(
                "aa.v3.Terminals",
                "attach",
                buildJsonObject {
                    put("terminal_id", "term_1")
                    put("cols", 120)
                    put("rows", 40)
                },
            )
        }
        assertEquals(1, duplexCalls.size)
        assertEquals(DeviceClient.SERVICE_NAME, duplexCalls[0].first)
        assertEquals("lan_relay_terminal_attach", duplexCalls[0].second)
        assertEquals("peer-b", duplexCalls[0].third["peer_device_id"]?.jsonPrimitive?.content)
        assertEquals("term_1", duplexCalls[0].third["terminal_id"]?.jsonPrimitive?.content)
        assertEquals("120", duplexCalls[0].third["cols"]?.jsonPrimitive?.content)
        assertEquals("40", duplexCalls[0].third["rows"]?.jsonPrimitive?.content)

        // Hard 1-hop & scope blocks
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.Device", "lan_list_peers", buildJsonObject {})
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.Device", "lan_set_peer_relay", buildJsonObject {})
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.Device", "lan_relay_unary", buildJsonObject {})
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.serverStream("aa.v3.Device", "lan_relay_stream", buildJsonObject {}).toList()
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.LocalAdmin", "status", buildJsonObject {})
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.Previews", "list", buildJsonObject {})
        }
        assertFailsWith<PermissionDeniedException> {
            relayed.unary("aa.v3.Device", "fetch_drive_file", buildJsonObject {})
        }
    }

    @Test
    fun deviceTunnelPoolEnforcesStrictOneHopOnRelayedRoute() = runTest {
        val secure = InMemorySecureStore()
        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse {
                error("Cloud issuer must never be called for LAN/relayed devices")
            }
        }
        val chainedResolver = object : LanDeviceRouteResolver {
            override fun resolve(deviceId: String): LanDeviceRoute? = when (deviceId) {
                "peer-c" -> LanDeviceRoute.Relayed(
                    LanRelayedPeerEntry("peer-c", null, "C", status = LanPeerConnectionStatus.ONLINE, relayHostDeviceId = "peer-b", relayHostName = "B"),
                )
                "peer-b" -> LanDeviceRoute.Relayed(
                    LanRelayedPeerEntry("peer-b", null, "B", status = LanPeerConnectionStatus.ONLINE, relayHostDeviceId = "host-a", relayHostName = "A"),
                )
                else -> null
            }
        }
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = TrustStore(secure),
            identityStore = ClientIdentityStore(secure),
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("lan-hop-test"),
            lanRouteResolver = chainedResolver,
        )
        assertFailsWith<PermissionDeniedException> {
            pool.tunnel("peer-c")
        }
    }

    // ── 7. Account-Independent LanPeerStore & Cleartext Control Guard ──

    @Test
    fun lanPeerStoreAndCleartextControlPolicy() {
        val secure = InMemorySecureStore()
        val store = LanPeerStore(secure, FakeClockService())
        val kp = E2EKeyPair.generate()
        store.upsert(
            LanPeerRecord(
                peerDeviceId = "lan-1",
                name = "Lab GPU",
                deviceColor = "teal",
                e2ePublicKey = kp.publicKey,
                endpoints = listOf(LanEndpoint("192.168.1.42", 17420, "lan")),
            ),
        )
        store.addCustomEndpoint("lan-1", LanEndpoint("100.88.1.9", 17420, "custom"))
        store.updatePinnedEndpoint("lan-1", "100.88.1.9:17420")
        val loaded = store.get("lan-1")
        assertNotNull(loaded)
        assertEquals("100.88.1.9:17420", loaded.pinnedEndpoint)
        assertEquals(2, loaded.endpoints.size)

        // Cleartext control guard blocks public HTTP while allowing loopback
        assertTrue(ControlHttpClient.isCleartextControlHostAllowed("127.0.0.1"))
        assertTrue(ControlHttpClient.isCleartextControlHostAllowed("localhost"))
        assertTrue(ControlHttpClient.isCleartextControlHostAllowed("10.0.2.2"))
        assertFalse(ControlHttpClient.isCleartextControlHostAllowed("v3.agents-anywhere.com"))
        assertFalse(ControlHttpClient.isCleartextControlHostAllowed("192.168.1.42"))

        val client = OkHttpService.defaultControlOkHttpClient()
        assertFailsWith<IOException> {
            client.newCall(Request.Builder().url("http://v3.agents-anywhere.com/api/control/health").build()).execute()
        }
    }

    @Test
    fun manualAddressAndPortParserSupportsBareHostInlinePortAndPastedPairingUri() {
        // Bare host + explicit port field
        val ep1 = assertIs<LanCrypto.ManualAddressParseResult.Endpoint>(
            LanCrypto.parseManualAddressAndPort("192.168.1.42", "17420"),
        )
        assertEquals("192.168.1.42:17420", ep1.endpoint.key)

        // Bare host + blank port defaults to 17420
        val ep2 = assertIs<LanCrypto.ManualAddressParseResult.Endpoint>(
            LanCrypto.parseManualAddressAndPort("100.88.1.9", ""),
        )
        assertEquals("100.88.1.9:17420", ep2.endpoint.key)

        // Inline host:port overrides default port field
        val ep3 = assertIs<LanCrypto.ManualAddressParseResult.Endpoint>(
            LanCrypto.parseManualAddressAndPort("192.168.1.42:18080", "17420"),
        )
        assertEquals("192.168.1.42:18080", ep3.endpoint.key)

        // Full aa-lan://v1 URI pasted directly into address field
        val kp = E2EKeyPair.generate()
        val uri = LanCrypto.encodeLanPairingUri(
            LanPairingUriPayload(
                deviceId = "dev-pasted",
                e2ePublicKey = kp.publicKey,
                port = 17420,
                endpoints = listOf(LanEndpoint("192.168.1.42", 17420, "lan")),
                deviceName = "Mac Studio",
                pairToken = "tok123",
            ),
        )
        val uriRes = assertIs<LanCrypto.ManualAddressParseResult.PairingUri>(
            LanCrypto.parseManualAddressAndPort(uri, "17420"),
        )
        assertEquals("dev-pasted", uriRes.payload.deviceId)
        assertEquals("tok123", uriRes.payload.pairToken)

        // Invalid port rejected cleanly
        assertIs<LanCrypto.ManualAddressParseResult.Invalid>(
            LanCrypto.parseManualAddressAndPort("192.168.1.42", "99999"),
        )
        // Malformed aa-lan:// link rejected cleanly
        assertIs<LanCrypto.ManualAddressParseResult.Invalid>(
            LanCrypto.parseManualAddressAndPort("aa-lan://v1?id=missing_pk", "17420"),
        )
    }

    private class CloudIssuerDispatched(val requestedDeviceId: String) : RuntimeException("cloud_issuer:$requestedDeviceId")

    @Test
    fun cloudAccountRelayedRouteReusesOwnedCloudHostAndEnforcesOneHopAndAllowRelay() = runTest {
        // Backward compatibility: older Connector payloads missing `allow_relay` still decode and default true
        val legacyJson = """
            {
              "peer_device_id": "lan-gpu-1",
              "name": "Lab GPU",
              "platform": "linux",
              "status": "online",
              "relay_host_device_id": "cloud-mac-1",
              "relay_host_name": "MacBook Pro"
            }
        """.trimIndent()
        val decodedLegacy = AAJson.decodeFromString(LanRelayedPeerInfo.serializer(), legacyJson)
        assertNull(decodedLegacy.allowRelay)
        val entryLegacy = LanRelayedPeerEntry.fromGenerated(
            raw = decodedLegacy,
            relayHostDeviceId = "cloud-mac-1",
            relayHostName = "MacBook Pro",
            relayHostOnline = true,
            viaCloud = true,
        )
        assertTrue(entryLegacy.allowRelay)
        assertTrue(entryLegacy.viaCloud)

        // Anti-detour drops allowRelay=false and deduplicates cloud-relayed peers against cloud devices
        val cloudHost = ListDevicesResponseDeviceRecord(
            id = "cloud-mac-1",
            name = "MacBook Pro",
            platform = "darwin",
            connectorVersion = "3.0.0-beta.9",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-12-15T00:00:00Z",
            lastSeenAt = "2026-12-15T00:00:00Z",
        )
        val disabledPeer = entryLegacy.copy(peerDeviceId = "lan-disabled", name = "Disabled", allowRelay = false)
        val dupCloudPeer = entryLegacy.copy(peerDeviceId = "lan-dup", cloudDeviceId = "cloud-mac-1", name = "Dup")
        val filtered = LanAntiDetour.filterRelayedPeers(
            relayedPeers = listOf(entryLegacy, disabledPeer, dupCloudPeer),
            cloudDevices = listOf(cloudHost),
            directLanPeers = emptyList(),
        )
        assertEquals(listOf("lan-gpu-1"), filtered.map { it.peerDeviceId })

        // DeviceTunnelPool routes viaCloud=true to direct owned cloud host, and blocks mismatched/2nd-hop routes
        val secure = InMemorySecureStore()
        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse {
                throw CloudIssuerDispatched(deviceId)
            }
        }
        val directLanRecord = LanPeerRecord(
            peerDeviceId = "lan-direct-host",
            name = "Direct Host",
            e2ePublicKey = E2EKeyPair.generate().publicKey,
            endpoints = listOf(LanEndpoint("192.168.1.20", 17420, "lan")),
        )
        val resolver = object : LanDeviceRouteResolver {
            override fun resolve(deviceId: String): LanDeviceRoute? = when (deviceId) {
                "lan-gpu-1" -> LanDeviceRoute.Relayed(entryLegacy)
                "bad-via-cloud-on-lan" -> LanDeviceRoute.Relayed(
                    entryLegacy.copy(peerDeviceId = "bad-via-cloud-on-lan", relayHostDeviceId = "lan-direct-host", viaCloud = true),
                )
                "bad-via-lan-on-cloud" -> LanDeviceRoute.Relayed(
                    entryLegacy.copy(peerDeviceId = "bad-via-lan-on-cloud", relayHostDeviceId = "cloud-mac-1", viaCloud = false),
                )
                "bad-second-hop" -> LanDeviceRoute.Relayed(
                    entryLegacy.copy(peerDeviceId = "bad-second-hop", relayHostDeviceId = "lan-gpu-1", viaCloud = true),
                )
                "lan-direct-host" -> LanDeviceRoute.Direct(directLanRecord)
                else -> null
            }
        }
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = TrustStore(secure),
            identityStore = ClientIdentityStore(secure),
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("lan-relay-test"),
            lanRouteResolver = resolver,
        )

        val dispatched = assertFailsWith<CloudIssuerDispatched> {
            pool.tunnel("lan-gpu-1")
        }
        assertEquals("cloud-mac-1", dispatched.requestedDeviceId)

        assertFailsWith<PermissionDeniedException> { pool.tunnel("bad-via-cloud-on-lan") }
        assertFailsWith<PermissionDeniedException> { pool.tunnel("bad-via-lan-on-cloud") }
        assertFailsWith<PermissionDeniedException> { pool.tunnel("bad-second-hop") }
    }
}
