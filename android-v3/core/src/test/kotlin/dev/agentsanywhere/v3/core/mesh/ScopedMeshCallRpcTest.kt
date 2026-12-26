package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.ErrorCode
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class ScopedMeshCallRpcTest {

    private data class RecordedCall(
        val service: String,
        val method: String,
        val request: JsonElement,
        val options: CallOptions,
    )

    private class RecordingFakeRpc(
        val recorded: MutableList<RecordedCall> = Collections.synchronizedList(mutableListOf()),
        private val defaultOptions: CallOptions = CallOptions.DEFAULT,
        private val onUnary: suspend (RecordedCall) -> JsonElement = { JsonObject(emptyMap()) },
        private val onClientStream: suspend (RecordedCall, Flow<JsonElement>) -> JsonElement = { _, _ -> JsonObject(emptyMap()) },
        private val onServerStream: (RecordedCall) -> Flow<JsonElement> = { flowOf() },
    ) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement {
            val rec = RecordedCall(service, method, request, defaultOptions.merge(options))
            recorded.add(rec)
            return onUnary(rec)
        }

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> {
            val rec = RecordedCall(service, method, request, defaultOptions.merge(options))
            recorded.add(rec)
            return onServerStream(rec)
        }

        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement {
            val rec = RecordedCall(service, method, request, defaultOptions.merge(options))
            recorded.add(rec)
            return onClientStream(rec, items)
        }

        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("unused in RecordingFakeRpc")

        override fun withOptions(options: CallOptions): MeshCallRpc =
            RecordingFakeRpc(
                recorded = recorded,
                defaultOptions = defaultOptions.merge(options),
                onUnary = onUnary,
                onClientStream = onClientStream,
                onServerStream = onServerStream,
            )
    }

    @Test
    fun `1 disposed scope immediately throws CancellationException without invoking inner RPC`() = runBlocking {
        val innerCalls = AtomicInteger(0)
        val inner = RecordingFakeRpc(
            onUnary = {
                innerCalls.incrementAndGet()
                JsonObject(emptyMap())
            },
            onClientStream = { _, _ ->
                innerCalls.incrementAndGet()
                JsonObject(emptyMap())
            },
            onServerStream = {
                flow {
                    innerCalls.incrementAndGet()
                    emit(JsonObject(emptyMap()))
                }
            },
        )
        val scope = Scope.root("disposed")
        scope.dispose()

        val scoped = ScopedMeshCallRpc(inner, scope)

        assertFailsWith<CancellationException> {
            scoped.unary("aa.v3.Device", "info", JsonObject(emptyMap()))
        }
        assertFailsWith<CancellationException> {
            scoped.clientStream("aa.v3.Control", "presence", JsonObject(emptyMap()), flowOf())
        }
        assertFailsWith<CancellationException> {
            scoped.serverStream("aa.v3.Device", "watch", JsonObject(emptyMap())).collect()
        }
        assertFailsWith<CancellationException> {
            scoped.duplex("aa.v3.Terminals", "attach", JsonObject(emptyMap()))
        }

        assertEquals(0, innerCalls.get())
        assertTrue(inner.recorded.isEmpty())
    }

    @Test
    fun `2 in-flight unary cancels immediately when scope disposeAsync fires`() = runBlocking {
        val innerStarted = CompletableDeferred<Unit>()
        val innerCancelled = CompletableDeferred<Unit>()
        val inner = RecordingFakeRpc(
            onUnary = {
                innerStarted.complete(Unit)
                try {
                    CompletableDeferred<JsonElement>().await()
                } catch (e: CancellationException) {
                    innerCancelled.complete(Unit)
                    throw e
                }
            },
        )
        val scope = Scope.root("device")
        val scoped = ScopedMeshCallRpc(inner, scope)

        val callDeferred = async {
            assertFailsWith<CancellationException> {
                scoped.unary("aa.v3.Device", "info", JsonObject(emptyMap()))
            }
        }

        innerStarted.await()
        scope.disposeAsync()

        withTimeout(5_000) {
            innerCancelled.await()
            callDeferred.await()
        }
        scope.dispose()
    }

    @Test
    fun `3 in-flight serverStream aborts immediately when scope disposeAsync fires`() = runBlocking {
        val firstItemDelivered = CompletableDeferred<Unit>()
        val innerStreamCancelled = CompletableDeferred<Unit>()
        val inner = RecordingFakeRpc(
            onServerStream = {
                flow {
                    emit(buildJsonObject { put("seq", 1) })
                    try {
                        CompletableDeferred<Unit>().await()
                    } catch (e: CancellationException) {
                        innerStreamCancelled.complete(Unit)
                        throw e
                    }
                }
            },
        )
        val scope = Scope.root("device")
        val scoped = ScopedMeshCallRpc(inner, scope)
        val received = Collections.synchronizedList(mutableListOf<JsonElement>())

        val collectJob = async {
            assertFailsWith<CancellationException> {
                scoped.serverStream("aa.v3.Device", "watch", JsonObject(emptyMap())).collect { item ->
                    received.add(item)
                    firstItemDelivered.complete(Unit)
                }
            }
        }

        firstItemDelivered.await()
        assertEquals(1, received.size)

        scope.disposeAsync()

        withTimeout(5_000) {
            innerStreamCancelled.await()
            collectJob.await()
        }
        assertEquals(0, scope.abortListenerCountForTest)
        scope.dispose()
    }

    @Test
    fun `4 in-flight duplex closes and sends call cancel when scope disposes`() = runBlocking {
        val duplexOpened = CompletableDeferred<String>()
        val cancelReceived = CompletableDeferred<String>()
        val serverSockets = Collections.synchronizedList(mutableListOf<WebSocket>())
        val server = MockWebServer()
        server.enqueue(
            MockResponse.Builder()
                .webSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                        serverSockets.add(webSocket)
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(code, reason)
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        val frame = Json.parseToJsonElement(text).jsonObject
                        when (frame["kind"]?.jsonPrimitive?.content) {
                            "hello" -> {
                                webSocket.send("""{"kind":"hello.ack","protocol":"meshcall/1","connection_id":"conn-1"}""")
                            }
                            "call.open" -> {
                                val callId = frame["call_id"]!!.jsonPrimitive.content
                                val service = frame["service"]?.jsonPrimitive?.content.orEmpty()
                                if (service != "aa.v3.Terminals") {
                                    webSocket.send(
                                        """{"kind":"call.error","call_id":"$callId","error":{"code":"method_not_found","message":"ignored service $service"}}""",
                                    )
                                    return
                                }
                                webSocket.send("""{"kind":"stream.window","call_id":"$callId","direction":"client","credit":16}""")
                                webSocket.send("""{"kind":"stream.item","call_id":"$callId","direction":"server","sequence":0,"payload":{"seq":0}}""")
                                duplexOpened.complete(callId)
                            }
                            "call.cancel" -> {
                                val callId = frame["call_id"]!!.jsonPrimitive.content
                                cancelReceived.complete(callId)
                            }
                        }
                    }
                })
                .build(),
        )
        server.start()
        val wsUrl = server.url("/mesh").toString().replaceFirst("http://", "ws://")
        val mesh = Mesh(Router(wsUrl), MeshOptions(pingIntervalMs = null))
        val scope = Scope.root("terminal-scope")
        try {
            val scoped = ScopedMeshCallRpc(mesh, scope)
            val duplex = withTimeout(5_000) {
                scoped.duplex("aa.v3.Terminals", "attach", buildJsonObject { put("terminal_id", "t1") })
            }
            val callId = withTimeout(5_000) { duplexOpened.await() }

            val firstItem = CompletableDeferred<JsonElement>()
            val readerEnded = CompletableDeferred<Throwable?>()
            val reader = launch {
                try {
                    duplex.output.collect { item ->
                        if (!firstItem.isCompleted) firstItem.complete(item)
                    }
                    readerEnded.complete(null)
                } catch (err: Throwable) {
                    readerEnded.complete(err)
                }
            }

            withTimeout(5_000) { firstItem.await() }

            // Disposing the scope must immediately cancel the open duplex and send `call.cancel`.
            scope.dispose()

            val cancelledCallId = withTimeout(5_000) { cancelReceived.await() }
            assertEquals(callId, cancelledCallId)
            withTimeout(5_000) { readerEnded.await() }
            reader.cancel()
        } finally {
            scope.dispose()
            mesh.close()
            serverSockets.forEach { runCatching { it.close(1000, "test-done") } }
            server.close()
        }
    }

    @Test
    fun `5 running 500 unary calls on long-lived deviceScope leaves zero leaked abort listeners`() = runBlocking {
        val counter = AtomicInteger(0)
        val inner = RecordingFakeRpc(
            onUnary = { rec ->
                val n = counter.incrementAndGet()
                if (n % 50 == 0) {
                    throw UnavailableException("transient-$n")
                }
                buildJsonObject {
                    put("n", n)
                    put("method", rec.method)
                }
            },
        )
        val deviceScope = Scope.root("device:dev-1")
        val scoped = ScopedMeshCallRpc(inner, deviceScope)

        for (i in 1..500) {
            if (i % 50 == 0) {
                assertFailsWith<UnavailableException> {
                    scoped.unary("aa.v3.Device", "ping", JsonObject(emptyMap()))
                }
            } else {
                val res = scoped.unary("aa.v3.Device", "ping", JsonObject(emptyMap()))
                assertEquals(i, res.jsonObject["n"]!!.jsonPrimitive.content.toInt())
            }
        }

        // Exact mathematical proof: zero stale abort listeners remain on `deviceScope`.
        assertEquals(0, deviceScope.abortListenerCountForTest)

        val spyFires = AtomicInteger(0)
        deviceScope.onAbort { spyFires.incrementAndGet() }
        assertEquals(1, deviceScope.abortListenerCountForTest)

        deviceScope.dispose()
        assertEquals(1, spyFires.get())
        assertEquals(0, deviceScope.abortListenerCountForTest)
    }

    @Test
    fun `6 withOptions preserves scope cancellation semantics and merges CallOptions`() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val cancelled = CompletableDeferred<Unit>()
        val inner = RecordingFakeRpc(
            onUnary = { rec ->
                if (rec.method == "hang") {
                    started.complete(Unit)
                    try {
                        CompletableDeferred<JsonElement>().await()
                    } catch (e: CancellationException) {
                        cancelled.complete(Unit)
                        throw e
                    }
                }
                buildJsonObject {
                    put("instance", rec.options.instance.orEmpty())
                    put("trace", rec.options.metadata?.get("x-trace").orEmpty())
                }
            },
        )
        val scope = Scope.root("device")
        val scoped = ScopedMeshCallRpc(inner, scope)
            .withOptions(CallOptions.DEFAULT.withInstance("dev-42").withMetadataEntry("x-trace", "abc"))

        val ok = scoped.unary("aa.v3.Device", "info", JsonObject(emptyMap()))
        assertEquals("dev-42", ok.jsonObject["instance"]!!.jsonPrimitive.content)
        assertEquals("abc", ok.jsonObject["trace"]!!.jsonPrimitive.content)

        val hanging = async {
            assertFailsWith<CancellationException> {
                scoped.unary("aa.v3.Device", "hang", JsonObject(emptyMap()))
            }
        }
        started.await()
        scope.disposeAsync()

        withTimeout(5_000) {
            cancelled.await()
            hanging.await()
        }
        scope.dispose()
    }

    @Test
    fun `7 TunnelDeviceRpc preserves single-flight isolation, pre-first-item stream refresh, and client_revoked fail-fast`() = runBlocking {
        val pinnedPub = Base64Url.encode(ByteArray(32) { 1 })
        val secure = InMemorySecureStore()
        val trustStore = TrustStore(secure, "acct-1")
        trustStore.save(DeviceTrustRecord(deviceId = "dev-e2ee", devicePub = pinnedPub, requireE2ee = true))

        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
                error("should not hit network issuer")
        }
        val poolScope = Scope.root("pool-test", dispatcher = Dispatchers.Default)
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = trustStore,
            identityStore = ClientIdentityStore(secure),
            clock = FakeClockService(),
            ownerScope = poolScope,
        )

        // Part A: Single-flight handshake isolation — cancelling Caller #1 via its Scope must NOT break Caller #2.
        val handshakeStarted = CompletableDeferred<Unit>()
        val allowHandshakeFinish = CompletableDeferred<Unit>()
        val openCount = AtomicInteger(0)
        pool.tunnelOpenerForTest = { deviceId ->
            val idx = openCount.incrementAndGet()
            handshakeStarted.complete(Unit)
            allowHandshakeFinish.await()
            val fakeRpc = RecordingFakeRpc(
                onUnary = { rec ->
                    buildJsonObject {
                        put("tunnel", idx)
                        put("instance", rec.options.instance.orEmpty())
                    }
                },
                onServerStream = {
                    flow {
                        if (idx == 1) {
                            throw UnavailableException("stale-before-first-item")
                        }
                        emit(buildJsonObject { put("tunnel", idx) })
                    }
                },
            )
            DeviceTunnelPool.PooledTunnel(
                id = "tun-$idx",
                rpc = fakeRpc,
                info = DeviceTunnelInfo(
                    deviceId = deviceId,
                    encrypted = false,
                    tunnelId = "t-$idx",
                    expiresAtMs = System.currentTimeMillis() + 3_600_000L,
                ),
                closableMesh = null,
            )
        }

        val scope1 = Scope.root("caller-1")
        val scope2 = Scope.root("caller-2")
        val tunnelRpc = pool.deviceRpc("dev-plain")

        val caller1 = async {
            assertFailsWith<CancellationException> {
                ScopedMeshCallRpc(tunnelRpc, scope1).unary("aa.v3.Device", "info", JsonObject(emptyMap()))
            }
        }
        handshakeStarted.await()

        val caller2 = async {
            ScopedMeshCallRpc(tunnelRpc, scope2).unary("aa.v3.Device", "info", JsonObject(emptyMap()))
        }

        // Dispose Caller #1's scope mid-handshake: Caller #1 cancels immediately without breaking shared open.
        scope1.disposeAsync()
        withTimeout(5_000) { caller1.await() }

        // Release shared handshake: Caller #2 succeeds on tunnel #1 (single-flight preserved!).
        allowHandshakeFinish.complete(Unit)
        val res2 = withTimeout(5_000) { caller2.await() }
        assertEquals(1, res2.jsonObject["tunnel"]!!.jsonPrimitive.content.toInt())
        assertEquals("dev-plain", res2.jsonObject["instance"]!!.jsonPrimitive.content)
        assertEquals(1, openCount.get())

        // Part B: serverStream refreshes stale tunnel #1 before first item and succeeds on tunnel #2.
        val streamItems = mutableListOf<JsonElement>()
        ScopedMeshCallRpc(tunnelRpc, scope2)
            .serverStream("aa.v3.Device", "watch", JsonObject(emptyMap()))
            .collect { streamItems.add(it) }
        assertEquals(1, streamItems.size)
        assertEquals(2, streamItems[0].jsonObject["tunnel"]!!.jsonPrimitive.content.toInt())
        assertEquals(2, openCount.get())

        // Part C: client_revoked on encrypted device never retries and throws PairingException(TUNNEL_REVOKED).
        val revokedAttempts = AtomicInteger(0)
        val revokedEvents = Collections.synchronizedList(mutableListOf<String>())
        pool.addClientRevokedListener { revokedEvents.add(it) }
        pool.tunnelOpenerForTest = { deviceId ->
            DeviceTunnelPool.PooledTunnel(
                id = "e2ee-tun-${revokedAttempts.incrementAndGet()}",
                rpc = RecordingFakeRpc(
                    onUnary = {
                        throw MeshCallException.fromCode(
                            ErrorCode.UNAUTHENTICATED,
                            "Client revoked",
                            retryable = false,
                            details = buildJsonObject {
                                put("source", "server")
                                put("reason", "client_revoked")
                            },
                        )
                    },
                ),
                info = DeviceTunnelInfo(
                    deviceId = deviceId,
                    encrypted = true,
                    tunnelId = "e2ee-t1",
                    expiresAtMs = System.currentTimeMillis() + 3_600_000L,
                    pinnedPub = pinnedPub,
                ),
                closableMesh = null,
            )
        }

        val err = assertFailsWith<PairingException> {
            pool.deviceRpc("dev-e2ee").unary("aa.v3.Device", "info", JsonObject(emptyMap()))
        }
        assertEquals(PairingErrorCode.TUNNEL_REVOKED, err.code)
        assertEquals(1, revokedAttempts.get())
        assertEquals(listOf("dev-e2ee"), revokedEvents)

        scope1.dispose()
        scope2.dispose()
        pool.closeAll()
    }
}
