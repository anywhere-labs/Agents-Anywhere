package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapSessionsClient
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.mesh.DeviceBusinessServices
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelInfo
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.TunnelIssuer
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class AapMutationRetryTest {

    private data class RecordedCall(
        val tunnelIndex: Int,
        val service: String,
        val method: String,
        val request: JsonElement,
        val options: CallOptions,
    )

    private class FakeRpc(
        private val tunnelIndex: Int,
        private val recorded: MutableList<RecordedCall>,
        private val handler: suspend (RecordedCall) -> JsonElement,
        private val defaultOpts: CallOptions = CallOptions.DEFAULT,
    ) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement {
            val merged = defaultOpts.merge(options)
            val call = RecordedCall(tunnelIndex, service, method, request, merged)
            recorded.add(call)
            return handler(call)
        }

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> = error("not used")

        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement = error("not used")

        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("not used")

        override fun withOptions(options: CallOptions): MeshCallRpc =
            FakeRpc(tunnelIndex, recorded, handler, defaultOpts.merge(options))
    }

    private fun newTestPool(
        recorded: MutableList<RecordedCall>,
        handler: suspend (RecordedCall) -> JsonElement,
    ): DeviceTunnelPool {
        val secure = InMemorySecureStore()
        val issuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
                error("should not hit real issuer in fake-tunnel test")
        }
        val pool = DeviceTunnelPool(
            issuer = issuer,
            trustStore = TrustStore(secure, "acct"),
            identityStore = ClientIdentityStore(secure),
            clock = FakeClockService(),
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("retry-pool-test"),
        )
        val openedCount = AtomicInteger(0)
        pool.tunnelOpenerForTest = { deviceId ->
            val idx = openedCount.incrementAndGet()
            DeviceTunnelPool.PooledTunnel(
                id = "fake-tun-$idx",
                rpc = FakeRpc(idx, recorded, handler),
                info = DeviceTunnelInfo(
                    deviceId = deviceId,
                    encrypted = false,
                    tunnelId = "tun-$idx",
                    expiresAtMs = System.currentTimeMillis() + 3_600_000L,
                ),
                closableMesh = null,
            )
        }
        return pool
    }

    private fun sampleSessionJson(id: String): JsonObject = buildJsonObject {
        put("id", id)
        put("agent", buildJsonObject { put("id", "claude"); put("title", "Claude Code") })
        put("title", "Forked session")
        put("cwd", "/work/app")
        put("status", "idle")
        put("created_at", "2026-12-19T00:00:00Z")
        put("updated_at", "2026-12-19T00:00:00Z")
    }

    @Test
    fun sendAapMessageReusesExactSameClientMsgIdAcrossUnavailableRetry() = runTest {
        val calls = mutableListOf<RecordedCall>()
        val pool = newTestPool(calls) { call ->
            if (calls.size == 1) {
                // Simulate post-dispatch transport drop after Connector already accepted message
                throw UnavailableException("Connection was lost", retryable = true)
            }
            buildJsonObject {
                put("outcome", "started")
                put("turn_id", "turn-1")
            }
        }

        val res = pool.sendAapMessage(
            deviceId = "dev-1",
            sessionId = "sess-1",
            parts = listOf(AapContentPart.text("Deploy beta.12")),
            delivery = "auto",
        )

        assertEquals("started", res.outcome)
        assertEquals(2, calls.size, "Expected exactly 2 attempts (initial + 1 retry on fresh tunnel)")
        assertEquals(1, calls[0].tunnelIndex)
        assertEquals(2, calls[1].tunnelIndex, "Retry must rotate onto a fresh tunnel")

        val firstMsgId = (calls[0].request as JsonObject)["client_msg_id"]?.let { (it as JsonPrimitive).content }
        val secondMsgId = (calls[1].request as JsonObject)["client_msg_id"]?.let { (it as JsonPrimitive).content }
        assertNotNull(firstMsgId)
        assertTrue(firstMsgId.isNotBlank())
        assertEquals(firstMsgId, secondMsgId, "Retry MUST reuse the exact same client_msg_id for Connector deduplication")
        assertEquals(firstMsgId, calls[0].options.idempotencyKey)
        assertEquals(firstMsgId, calls[1].options.idempotencyKey)
        assertTrue(calls[0].options.idempotent)
        assertTrue(calls[1].options.idempotent)
    }

    @Test
    fun forkAapSessionDoesNotExecuteTwiceOnPostDispatchUnavailableButRetriesPreDispatchErrors() = runTest {
        // 1. Post-dispatch `UnavailableException` (ambiguous whether Connector already forked) -> NO retry
        val postDispatchCalls = mutableListOf<RecordedCall>()
        val postPool = newTestPool(postDispatchCalls) {
            throw UnavailableException("Connection was lost", retryable = true)
        }
        assertFailsWith<UnavailableException> {
            postPool.forkAapSession(deviceId = "dev-1", sessionId = "sess-1")
        }
        assertEquals(1, postDispatchCalls.size, "Non-idempotent fork MUST NOT execute twice on post-dispatch unavailable")

        // 2. Confirmed pre-dispatch error (`UnauthenticatedException` from router) -> rotates tunnel & retries once
        val preDispatchCalls = mutableListOf<RecordedCall>()
        val prePool = newTestPool(preDispatchCalls) {
            if (preDispatchCalls.size == 1) {
                throw UnauthenticatedException(
                    "router token expired",
                    details = buildJsonObject { put("source", JsonPrimitive("router")) },
                )
            }
            buildJsonObject { put("session", sampleSessionJson("sess-forked-1")) }
        }
        val forked = prePool.forkAapSession(deviceId = "dev-1", sessionId = "sess-1")
        assertEquals("sess-forked-1", forked.id)
        assertEquals(2, preDispatchCalls.size)
        assertEquals(1, preDispatchCalls[0].tunnelIndex)
        assertEquals(2, preDispatchCalls[1].tunnelIndex)
    }

    @Test
    fun continueWithProviderDoesNotExecuteTwiceOnPostDispatchUnavailableWhileReloadRetries() = runTest {
        // 1. `continue_with_provider` creates a new session without idempotency key -> NO post-dispatch retry
        val continueCalls = mutableListOf<RecordedCall>()
        val continuePool = newTestPool(continueCalls) {
            throw UnavailableException("upstream transport closed", retryable = true)
        }
        assertFailsWith<UnavailableException> {
            continuePool.runAapSessionAction(
                deviceId = "dev-1",
                sessionId = "sess-1",
                actionId = "continue_with_provider",
                input = "provider-openai",
            )
        }
        assertEquals(
            1,
            continueCalls.size,
            "Non-idempotent continue_with_provider MUST NOT execute twice on post-dispatch unavailable",
        )

        // 2. `continue_with_provider` DOES retry once on confirmed pre-dispatch `Client is closed`
        val preContinueCalls = mutableListOf<RecordedCall>()
        val preContinuePool = newTestPool(preContinueCalls) {
            if (preContinueCalls.size == 1) {
                throw UnavailableException("Client is closed")
            }
            buildJsonObject { put("created_session", sampleSessionJson("sess-cont-1")) }
        }
        val contResp = preContinuePool.runAapSessionAction(
            deviceId = "dev-1",
            sessionId = "sess-1",
            actionId = "continue_with_provider",
            input = "provider-openai",
        )
        assertEquals(2, preContinueCalls.size)
        assertNotNull((contResp as JsonObject)["created_session"])

        // 3. `reload` is explicitly idempotent -> retries post-dispatch unavailable
        val reloadCalls = mutableListOf<RecordedCall>()
        val reloadPool = newTestPool(reloadCalls) {
            if (reloadCalls.size == 1) {
                throw UnavailableException("Connection was lost", retryable = true)
            }
            buildJsonObject { put("ok", true) }
        }
        reloadPool.runAapSessionAction(deviceId = "dev-1", sessionId = "sess-1", actionId = "reload")
        assertEquals(2, reloadCalls.size)
    }

    @Test
    fun createAapSessionBlocksPostDispatchRetryAndPinsBothIdsAcrossPreDispatchRetry() = runTest {
        // 1. Post-dispatch unavailable -> executes ONLY once
        val postCalls = mutableListOf<RecordedCall>()
        val postPool = newTestPool(postCalls) {
            throw UnavailableException("Connection was lost", retryable = true)
        }
        assertFailsWith<UnavailableException> {
            postPool.createAapSession(
                deviceId = "dev-1",
                agent = "claude",
                cwd = "/work/app",
                initialParts = listOf(AapContentPart.text("Hello")),
            )
        }
        assertEquals(1, postCalls.size)

        // 2. Pre-dispatch error -> retries once with IDENTICAL client_request_id AND initial_send.client_msg_id
        val preCalls = mutableListOf<RecordedCall>()
        val prePool = newTestPool(preCalls) {
            if (preCalls.size == 1) {
                throw UnavailableException("Client is closed")
            }
            buildJsonObject { put("session", sampleSessionJson("sess-new-1")) }
        }
        val created = prePool.createAapSession(
            deviceId = "dev-1",
            agent = "claude",
            cwd = "/work/app",
            initialParts = listOf(AapContentPart.text("Hello")),
        )
        assertEquals("sess-new-1", created.session.id)
        assertEquals(2, preCalls.size)

        val req1 = preCalls[0].request as JsonObject
        val req2 = preCalls[1].request as JsonObject
        assertEquals(req1["client_request_id"], req2["client_request_id"])
        assertEquals(
            (req1["initial_send"] as JsonObject)["client_msg_id"],
            (req2["initial_send"] as JsonObject)["client_msg_id"],
        )
    }

    @Test
    fun whitelistedUnaryPolicyProtectsNonIdempotentBridgedSessionMethods() = runTest {
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "fork",
                buildJsonObject { put("session_id", "s1") },
            ),
        )
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "run_action",
                buildJsonObject { put("action_id", "continue_with_provider") },
            ),
        )
        assertFalse(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "run_action",
                buildJsonObject { put("action_id", "reload") },
            ),
        )
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "send",
                buildJsonObject { put("session_id", "s1") },
            ),
        )
        assertFalse(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "send",
                buildJsonObject {
                    put("session_id", "s1")
                    put("client_msg_id", "stable-msg-1")
                },
            ),
        )
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "send",
                buildJsonObject {
                    put("session_id", "s1")
                    put("client_msg_id", JsonNull)
                },
            ),
            "JsonNull client_msg_id must NOT be treated as a valid idempotency key",
        )
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(
                AapSessionsClient.SERVICE_NAME,
                "send",
                buildJsonObject {
                    put("session_id", "s1")
                    put("client_msg_id", "   ")
                },
            ),
            "Whitespace-only client_msg_id must NOT be treated as a valid idempotency key",
        )
    }

    @Test
    fun whitelistedUnarySafeByDefaultBlocksPostDispatchReplayAcrossAllServices() = runTest {
        val nonIdempotentMutations = listOf(
            Triple("aa.v3.Terminals", "create", buildJsonObject { put("cwd", "/work/app") }),
            Triple("aa.v3.Terminals", "exec_command", buildJsonObject { put("command", "echo hi") }),
            Triple("aa.v3.Terminals", "write_input", buildJsonObject { put("terminal_id", "t1"); put("data", "ls\n") }),
            Triple("aa.v3.Agents", "install", buildJsonObject { put("agent_id", "codex") }),
            Triple("aa.v3.Agents", "update", buildJsonObject { put("agent_id", "codex") }),
            Triple(
                AapSessionsClient.SERVICE_NAME,
                "interact",
                buildJsonObject {
                    put("session_id", "s1")
                    put("interaction_id", "int-1")
                    put("action_id", "approve")
                },
            ),
            Triple(
                AapSessionsClient.SERVICE_NAME,
                "interrupt",
                buildJsonObject { put("session_id", "s1") },
            ),
            Triple("aa.v3.Device", "fs_write", buildJsonObject { put("file_path", "/tmp/a.txt"); put("content", "x") }),
            Triple("aa.v3.Device", "fs_mkdir", buildJsonObject { put("dir_path", "/tmp/newdir") }),
            Triple("aa.v3.Device", "save_attachment", buildJsonObject { put("filename", "a.png") }),
            Triple("aa.v3.Device", "revoke_paired_client", buildJsonObject { put("client_pub_key", "pub") }),
            Triple("aa.v3.Previews", "open", buildJsonObject { put("port", 3000) }),
            Triple("aa.v3.Device", "unknown_future_mutation", buildJsonObject {}),
        )

        for ((service, method, payload) in nonIdempotentMutations) {
            assertFalse(
                DeviceBusinessServices.isPostDispatchRetrySafe(service, method, payload),
                "Expected $service/$method to NOT be post-dispatch retry safe",
            )
            assertTrue(
                DeviceTunnelPool.isPreDispatchOnlyUnary(service, method, payload),
                "Expected $service/$method to require preDispatchOnly = true",
            )

            // Post-dispatch `UnavailableException` -> MUST execute strictly ONCE (never replay)
            val postCalls = mutableListOf<RecordedCall>()
            val postPool = newTestPool(postCalls) {
                throw UnavailableException("post-dispatch transport drop", retryable = true)
            }
            assertFailsWith<UnavailableException> {
                postPool.invokeWhitelistedUnary("dev-1", service, method, payload)
            }
            assertEquals(
                1,
                postCalls.size,
                "$service/$method MUST NOT execute twice on post-dispatch UnavailableException",
            )

            // Confirmed pre-dispatch `Client is closed` -> rotates onto fresh tunnel and succeeds
            val preCalls = mutableListOf<RecordedCall>()
            val prePool = newTestPool(preCalls) {
                if (preCalls.size == 1) {
                    throw UnavailableException("Client is closed")
                }
                buildJsonObject { put("ok", true) }
            }
            val resp = prePool.invokeWhitelistedUnary("dev-1", service, method, payload)
            assertEquals(2, preCalls.size, "$service/$method should recover once on pre-dispatch Client is closed")
            assertEquals(1, preCalls[0].tunnelIndex)
            assertEquals(2, preCalls[1].tunnelIndex)
            assertEquals(JsonPrimitive(true), (resp as JsonObject)["ok"])
        }
    }

    @Test
    fun whitelistedUnaryPureReadsAndKeyedSendStillRetryCleanly() = runTest {
        val retrySafeCalls = listOf(
            Triple("aa.v3.Terminals", "list", buildJsonObject {}),
            Triple("aa.v3.Terminals", "get", buildJsonObject { put("terminal_id", "t1") }),
            Triple("aa.v3.Agents", "list", buildJsonObject {}),
            Triple("aa.v3.Agents", "check_updates", buildJsonObject {}),
            Triple("aa.v3.Agents", "auth_status", buildJsonObject { put("agent_id", "claude") }),
            Triple("aa.v3.Agents", "subscription_usage", buildJsonObject { put("agent_id", "claude") }),
            Triple("aa.v3.Device", "info", buildJsonObject {}),
            Triple("aa.v3.Device", "fs_read", buildJsonObject { put("file_path", "/work/README.md") }),
            Triple("aa.v3.Device", "fs_stat", buildJsonObject { put("path", "/work/README.md") }),
            Triple("aa.v3.Device", "git_status", buildJsonObject { put("cwd", "/work") }),
            Triple("aa.v3.Device", "git_diff", buildJsonObject { put("cwd", "/work") }),
            Triple("aa.v3.Logs", "read", buildJsonObject { put("name", "connector.log") }),
            Triple("aa.v3.Previews", "list", buildJsonObject {}),
            Triple("aap.v1.Agents", "inspect_context", buildJsonObject {}),
            Triple(AapSessionsClient.SERVICE_NAME, "get_sessions", buildJsonObject {}),
            Triple(
                AapSessionsClient.SERVICE_NAME,
                "send",
                buildJsonObject {
                    put("session_id", "s1")
                    put("client_msg_id", "stable-bridge-msg-1")
                },
            ),
        )

        for ((service, method, payload) in retrySafeCalls) {
            assertTrue(
                DeviceBusinessServices.isPostDispatchRetrySafe(service, method, payload),
                "Expected $service/$method to be post-dispatch retry safe",
            )
            assertFalse(
                DeviceTunnelPool.isPreDispatchOnlyUnary(service, method, payload),
                "Expected $service/$method to allow normal post-dispatch retry",
            )

            val calls = mutableListOf<RecordedCall>()
            val pool = newTestPool(calls) {
                if (calls.size == 1) {
                    throw UnavailableException("Connection was lost", retryable = true)
                }
                buildJsonObject { put("ok", true) }
            }
            val resp = pool.invokeWhitelistedUnary("dev-1", service, method, payload)
            assertEquals(2, calls.size, "$service/$method should retry once on UnavailableException")
            assertEquals(1, calls[0].tunnelIndex)
            assertEquals(2, calls[1].tunnelIndex)
            assertEquals(JsonPrimitive(true), (resp as JsonObject)["ok"])
        }
    }

    @Test
    fun interactAapSessionDoesNotReplayPostDispatchButRetriesPreDispatch() = runTest {
        // 1. Post-dispatch UnavailableException -> executes ONLY once (never replays approval/interaction)
        val postCalls = mutableListOf<RecordedCall>()
        val postPool = newTestPool(postCalls) {
            throw UnavailableException("Connection was lost", retryable = true)
        }
        assertFailsWith<UnavailableException> {
            postPool.interactAapSession(
                deviceId = "dev-1",
                sessionId = "sess-1",
                interactionId = "int-1",
                actionId = "approve",
            )
        }
        assertEquals(1, postCalls.size, "Native interactAapSession MUST NOT replay after post-dispatch unavailable")
        assertEquals("interact", postCalls[0].method)

        // 2. Confirmed pre-dispatch router UnauthenticatedException -> rotates tunnel & retries once
        val preCalls = mutableListOf<RecordedCall>()
        val prePool = newTestPool(preCalls) {
            if (preCalls.size == 1) {
                throw UnauthenticatedException(
                    "router token expired",
                    details = buildJsonObject { put("source", JsonPrimitive("router")) },
                )
            }
            buildJsonObject { put("resolved", true) }
        }
        val resolved = prePool.interactAapSession(
            deviceId = "dev-1",
            sessionId = "sess-1",
            interactionId = "int-1",
            actionId = "approve",
        )
        assertTrue(resolved)
        assertEquals(2, preCalls.size)
        assertEquals(1, preCalls[0].tunnelIndex)
        assertEquals(2, preCalls[1].tunnelIndex)
    }

    @Test
    fun interruptAapSessionIsPreDispatchOnlyAndDoesNotReplayPostDispatch() = runTest {
        // 0. Policy check: session-ID-only `aap.v1.Sessions/interrupt` must be preDispatchOnly.
        val payload = buildJsonObject { put("session_id", "sess-1") }
        assertFalse(
            DeviceBusinessServices.isPostDispatchRetrySafe(AapSessionsClient.SERVICE_NAME, "interrupt", payload),
            "Session-ID-only interrupt must NOT be marked post-dispatch retry safe",
        )
        assertTrue(
            DeviceTunnelPool.isPreDispatchOnlyUnary(AapSessionsClient.SERVICE_NAME, "interrupt", payload),
            "Session-ID-only interrupt must require preDispatchOnly = true",
        )

        // 1. Post-dispatch UnavailableException -> executes strictly ONCE (never kills a newly started next turn),
        //    with CallOptions.idempotent == false, and evicts the dead tunnel.
        val postCalls = mutableListOf<RecordedCall>()
        val postPool = newTestPool(postCalls) {
            if (postCalls.size == 1) {
                throw UnavailableException("Connection was lost", retryable = true)
            }
            buildJsonObject { put("ok", true) }
        }
        assertFailsWith<UnavailableException> {
            postPool.interruptAapSession(deviceId = "dev-1", sessionId = "sess-1")
        }
        assertEquals(1, postCalls.size, "interruptAapSession MUST NOT retry after post-dispatch unavailable")
        assertEquals("interrupt", postCalls[0].method)
        assertFalse(postCalls[0].options.idempotent, "interrupt RPC must NOT set CallOptions.idempotent = true")
        // Verify the dead tunnel was evicted so a subsequent call opens a fresh tunnel (#2).
        postPool.interruptAapSession(deviceId = "dev-1", sessionId = "sess-1")
        assertEquals(2, postCalls.size)
        assertEquals(2, postCalls[1].tunnelIndex, "Post-dispatch failure must still evict the dead pooled tunnel")

        // 2. Confirmed pre-dispatch error (`Client is closed`) -> rotates tunnel & retries once.
        val preCalls = mutableListOf<RecordedCall>()
        val prePool = newTestPool(preCalls) {
            if (preCalls.size == 1) {
                throw UnavailableException("Client is closed")
            }
            buildJsonObject { put("ok", true) }
        }
        prePool.interruptAapSession(deviceId = "dev-1", sessionId = "sess-1")
        assertEquals(2, preCalls.size, "Confirmed pre-dispatch error should rotate tunnel and retry once")
        assertEquals(1, preCalls[0].tunnelIndex)
        assertEquals(2, preCalls[1].tunnelIndex)
        assertFalse(preCalls[0].options.idempotent)
        assertFalse(preCalls[1].options.idempotent)
    }
}
