package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.generated.RpcKeys
import dev.agentsanywhere.v3.core.generated.mountControlRpcPlugin
import dev.agentsanywhere.v3.core.generated.mountDeviceRpcPlugins
import dev.agentsanywhere.v3.core.generated.scopeDeviceRpcPlugins
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ServiceMissingException
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Collections
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame
import kotlin.test.assertTrue

class CordisRpcPluginsTest {

    private data class RecordedCall(
        val rpcTag: String,
        val service: String,
        val method: String,
        val instance: String?,
    )

    private class TaggedFakeRpc(
        val tag: String,
        val recorded: MutableList<RecordedCall> = Collections.synchronizedList(mutableListOf()),
        private val defaultOptions: CallOptions = CallOptions.DEFAULT,
        private val onUnary: suspend (String, String, CallOptions) -> JsonElement = { service, method, _ ->
            defaultEmptyResponse(service, method)
        },
        private val onServerStream: (String, String, CallOptions) -> Flow<JsonElement> = { _, _, _ -> flowOf() },
    ) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement {
            val merged = defaultOptions.merge(options)
            recorded.add(RecordedCall(tag, service, method, merged.instance))
            return onUnary(service, method, merged)
        }

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> {
            val merged = defaultOptions.merge(options)
            recorded.add(RecordedCall(tag, service, method, merged.instance))
            return onServerStream(service, method, merged)
        }

        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement = error("unused")

        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("unused")

        override fun withOptions(options: CallOptions): MeshCallRpc =
            TaggedFakeRpc(
                tag = tag,
                recorded = recorded,
                defaultOptions = defaultOptions.merge(options),
                onUnary = onUnary,
                onServerStream = onServerStream,
            )

        companion object {
            fun defaultEmptyResponse(service: String, method: String): JsonElement = when (service) {
                "aa.v3.Control" -> buildJsonObject { put("devices", JsonArray(emptyList())) }
                "aa.v3.Device" -> buildJsonObject { put("projects", JsonArray(emptyList())) }
                "aa.v3.Agents" -> buildJsonObject { put("agents", JsonArray(emptyList())) }
                "aa.v3.Terminals" -> buildJsonObject { put("terminals", JsonArray(emptyList())) }
                "aa.v3.Logs" -> buildJsonObject {
                    put("entries", JsonArray(emptyList()))
                    put("has_more", false)
                }
                "aa.v3.Previews" -> buildJsonObject { put("previews", JsonArray(emptyList())) }
                else -> JsonObject(emptyMap())
            }
        }
    }

    @Test
    fun `1 mountDeviceRpcPlugins provides all 6 keys and pins instance == deviceId on all 5 targeted clients`() = runBlocking {
        val deviceScope = Scope.root("device:dev-alpha")
        val fakeRpc = TaggedFakeRpc("alpha")

        val mounted = mountDeviceRpcPlugins(deviceScope, fakeRpc, deviceId = "dev-alpha")

        assertSame(mounted.mesh, deviceScope.require(RpcKeys.mesh))
        assertSame(mounted.device, deviceScope.require(RpcKeys.device))
        assertSame(mounted.agents, deviceScope.require(RpcKeys.agents))
        assertSame(mounted.terminals, deviceScope.require(RpcKeys.terminals))
        assertSame(mounted.logs, deviceScope.require(RpcKeys.logs))
        assertSame(mounted.previews, deviceScope.require(RpcKeys.previews))

        deviceScope.require(RpcKeys.device).listProjects()
        deviceScope.require(RpcKeys.agents).list()
        deviceScope.require(RpcKeys.terminals).list()
        deviceScope.require(RpcKeys.logs).list()
        deviceScope.require(RpcKeys.previews).list()

        assertEquals(
            listOf(
                RecordedCall("alpha", "aa.v3.Device", "list_projects", "dev-alpha"),
                RecordedCall("alpha", "aa.v3.Agents", "list", "dev-alpha"),
                RecordedCall("alpha", "aa.v3.Terminals", "list", "dev-alpha"),
                RecordedCall("alpha", "aa.v3.Logs", "list", "dev-alpha"),
                RecordedCall("alpha", "aa.v3.Previews", "list", "dev-alpha"),
            ),
            fakeRpc.recorded,
        )

        deviceScope.dispose()
    }

    @Test
    fun `2 sibling deviceScopes under accountScope stay isolated without cross-talk`() = runBlocking {
        val accountScope = Scope.root("account")
        val dev1Scope = accountScope.fork("device:dev-1")
        val dev2Scope = accountScope.fork("device:dev-2")

        val rpc1 = TaggedFakeRpc("rpc-1")
        val rpc2 = TaggedFakeRpc("rpc-2")
        mountDeviceRpcPlugins(dev1Scope, rpc1, deviceId = "dev-1")
        mountDeviceRpcPlugins(dev2Scope, rpc2, deviceId = "dev-2")

        dev1Scope.require(RpcKeys.agents).list()
        dev2Scope.require(RpcKeys.agents).list()

        assertEquals(listOf(RecordedCall("rpc-1", "aa.v3.Agents", "list", "dev-1")), rpc1.recorded)
        assertEquals(listOf(RecordedCall("rpc-2", "aa.v3.Agents", "list", "dev-2")), rpc2.recorded)

        // Disposing dev-1 withdraws its service binding and cancels dev-1 client without disturbing dev-2.
        val dev1Agents = dev1Scope.require(RpcKeys.agents)
        dev1Scope.dispose()
        assertEquals(null, dev1Scope.get(RpcKeys.agents))
        assertFailsWith<CancellationException> {
            dev1Agents.list()
        }
        val res2 = dev2Scope.require(RpcKeys.agents).list()
        assertTrue(res2.agents.isEmpty())
        assertEquals(2, rpc2.recorded.size)

        accountScope.dispose()
    }

    @Test
    fun `3 two-level scopeDeviceRpcPlugins cancels only page RPC on page dispose and cascades all on account dispose`() = runBlocking {
        val orphanScope = Scope.root("orphan")
        assertFailsWith<ServiceMissingException> {
            scopeDeviceRpcPlugins(orphanScope, deviceId = "dev-1")
        }
        orphanScope.dispose()

        val accountScope = Scope.root("account")
        val deviceScope = accountScope.fork("device:dev-1")
        val pageScope = deviceScope.fork("page:files")

        val pageRpcStarted = CompletableDeferred<Unit>()
        val pageRpcCancelled = CompletableDeferred<Unit>()
        val bgStreamChannel = Channel<JsonElement>(Channel.UNLIMITED)
        val bgStreamCancelled = CompletableDeferred<Unit>()
        val bgFirstItem = CompletableDeferred<Unit>()
        val bgSecondItem = CompletableDeferred<Unit>()

        val rawRpc = TaggedFakeRpc(
            tag = "shared",
            onUnary = { _, _, _ ->
                pageRpcStarted.complete(Unit)
                try {
                    CompletableDeferred<JsonElement>().await()
                } catch (e: CancellationException) {
                    pageRpcCancelled.complete(Unit)
                    throw e
                }
            },
            onServerStream = { _, _, _ ->
                flow {
                    try {
                        for (item in bgStreamChannel) {
                            emit(item)
                        }
                    } catch (e: CancellationException) {
                        bgStreamCancelled.complete(Unit)
                        throw e
                    }
                }
            },
        )

        mountDeviceRpcPlugins(deviceScope, rawRpc, deviceId = "dev-1")
        scopeDeviceRpcPlugins(pageScope, deviceId = "dev-1")

        // Background watch runs on `deviceScope`.
        val receivedBg = Collections.synchronizedList(mutableListOf<JsonElement>())
        val bgWatch = async {
            assertFailsWith<CancellationException> {
                deviceScope.require(RpcKeys.mesh)
                    .serverStream("aa.v3.Device", "watch", JsonObject(emptyMap()))
                    .collect { item ->
                        receivedBg.add(item)
                        if (receivedBg.size == 1) bgFirstItem.complete(Unit)
                        if (receivedBg.size == 2) bgSecondItem.complete(Unit)
                    }
            }
        }
        bgStreamChannel.send(buildJsonObject { put("type", "item-1") })
        withTimeout(5_000) { bgFirstItem.await() }

        // Foreground page RPC runs on `pageScope`.
        val pageCall = async {
            assertFailsWith<CancellationException> {
                pageScope.require(RpcKeys.device).listProjects()
            }
        }
        withTimeout(5_000) { pageRpcStarted.await() }

        // Disposing `pageScope` cancels ONLY the page RPC; background `deviceScope` stream stays alive!
        pageScope.dispose()
        withTimeout(5_000) {
            pageRpcCancelled.await()
            pageCall.await()
        }
        assertTrue(deviceScope.isLive)

        // Prove background stream is still alive and receiving items after pageScope disposal.
        bgStreamChannel.send(buildJsonObject { put("type", "item-2") })
        withTimeout(5_000) { bgSecondItem.await() }
        assertEquals(2, receivedBg.size)

        // Disposing `accountScope` cascades cancellation down to `deviceScope` background watch.
        accountScope.disposeAsync()
        withTimeout(5_000) {
            bgStreamCancelled.await()
            bgWatch.await()
        }
        accountScope.dispose()
    }

    @Test
    fun `4 mountControlRpcPlugin provides RpcKeys control and cancels in-flight calls on scope disposal`() = runBlocking {
        val accountScope = Scope.root("account")
        val started = CompletableDeferred<Unit>()
        val cancelled = CompletableDeferred<Unit>()
        var blockNext = false

        val fakeControlRpc = TaggedFakeRpc(
            tag = "control",
            onUnary = { service, method, _ ->
                if (blockNext) {
                    started.complete(Unit)
                    try {
                        CompletableDeferred<JsonElement>().await()
                    } catch (e: CancellationException) {
                        cancelled.complete(Unit)
                        throw e
                    }
                }
                TaggedFakeRpc.defaultEmptyResponse(service, method)
            },
        )

        val mounted = mountControlRpcPlugin(accountScope, fakeControlRpc)
        assertSame(mounted, accountScope.require(RpcKeys.control))

        val ok = accountScope.require(RpcKeys.control).listDevices()
        assertTrue(ok.devices.isEmpty())
        assertEquals(listOf(RecordedCall("control", "aa.v3.Control", "list_devices", null)), fakeControlRpc.recorded)

        blockNext = true
        val inFlight = async {
            assertFailsWith<CancellationException> {
                accountScope.require(RpcKeys.control).listDevices()
            }
        }
        withTimeout(5_000) { started.await() }

        accountScope.disposeAsync()
        withTimeout(5_000) {
            cancelled.await()
            inFlight.await()
        }
        accountScope.dispose()
    }
}
