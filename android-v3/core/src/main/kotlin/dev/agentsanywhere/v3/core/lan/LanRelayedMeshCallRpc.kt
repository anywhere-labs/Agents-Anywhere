package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.long
import dev.agentsanywhere.v3.core.str
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Transparent strict 1-hop `MeshCallRpc` adapter (`docs/v3/lan-mode-spec.md` §6):
 *
 * Routes every business RPC targeted at a 1-hop relayed peer [peerDeviceId] through the direct
 * LAN jump host [relayHostDeviceId] via `aa.v3.Device`:
 * - `unary` → `lan_relay_unary`
 * - `serverStream` → `lan_relay_stream`
 * - `duplex` (`aa.v3.Terminals/attach`) → `lan_relay_terminal_attach`
 *
 * Hard client-side security boundary (mirrors Connector's `LanMesh` gate):
 * - NEVER forwards `lan_list_peers` or `lan_relay_*` (hard 1-hop non-chaining invariant).
 * - NEVER forwards `aa.v3.LocalAdmin`, `aa.v3.DeviceAdmin`, `aa.v3.Previews`, or cloud-only Device methods.
 */
class LanRelayedMeshCallRpc(
    private val hostRpc: MeshCallRpc,
    val relayHostDeviceId: String,
    val peerDeviceId: String,
    private val defaultOptions: CallOptions = CallOptions.DEFAULT,
) : MeshCallRpc {

    override val scope: CoroutineScope get() = hostRpc.scope

    override suspend fun unary(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): JsonElement {
        assertRelayedCallAllowed(service, method)
        val merged = mergeOptions(options)
        val clampedTimeout = merged.timeoutMs?.coerceIn(MIN_RELAY_TIMEOUT_MS, MAX_RELAY_TIMEOUT_MS)
        val payloadMap = (request as? JsonObject)?.toMap() ?: emptyMap()
        val deviceClient = DeviceClient(hostRpc, relayHostDeviceId)
        val res = deviceClient.lanRelayUnary(
            peerDeviceId = peerDeviceId,
            service = service,
            method = method,
            payload = payloadMap,
            timeoutMs = clampedTimeout,
            options = merged.withInstance(relayHostDeviceId),
        )
        return JsonObject(res.payload)
    }

    override fun serverStream(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): Flow<JsonElement> {
        assertRelayedCallAllowed(service, method)
        val merged = mergeOptions(options)
        val payloadMap = (request as? JsonObject)?.toMap() ?: emptyMap()
        val deviceClient = DeviceClient(hostRpc, relayHostDeviceId)
        return deviceClient.lanRelayStream(
            peerDeviceId = peerDeviceId,
            service = service,
            method = method,
            payload = payloadMap,
            options = merged.withInstance(relayHostDeviceId),
        ).map { frame -> JsonObject(frame.payload) }
    }

    override suspend fun clientStream(
        service: String,
        method: String,
        request: JsonElement,
        items: Flow<JsonElement>,
        options: CallOptions,
    ): JsonElement {
        throw PermissionDeniedException("Client-streaming RPC '$service/$method' is not supported over 1-hop LAN relay")
    }

    override suspend fun duplex(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): DuplexCall<JsonElement, JsonElement> {
        if (service != "aa.v3.Terminals" || method != "attach") {
            throw PermissionDeniedException("Duplex RPC '$service/$method' is not permitted over 1-hop LAN relay")
        }
        val merged = mergeOptions(options)
        val obj = request.asObj
            ?: throw IllegalArgumentException("aa.v3.Terminals/attach requires a JSON object request")
        val terminalId = obj["terminal_id"].str?.takeIf { it.isNotBlank() }
            ?: throw IllegalArgumentException("aa.v3.Terminals/attach requires terminal_id")
        val relayRequest = kotlinx.serialization.json.buildJsonObject {
            put("peer_device_id", kotlinx.serialization.json.JsonPrimitive(peerDeviceId))
            put("terminal_id", kotlinx.serialization.json.JsonPrimitive(terminalId))
            obj["mode"].str?.let { put("mode", kotlinx.serialization.json.JsonPrimitive(it)) }
            obj["cols"].long?.let { put("cols", kotlinx.serialization.json.JsonPrimitive(it)) }
            obj["rows"].long?.let { put("rows", kotlinx.serialization.json.JsonPrimitive(it)) }
            obj["resume_seq"].long?.let { put("resume_seq", kotlinx.serialization.json.JsonPrimitive(it)) }
            obj["label"].str?.let { put("label", kotlinx.serialization.json.JsonPrimitive(it)) }
        }
        return hostRpc.duplex(
            service = "aa.v3.Device",
            method = "lan_relay_terminal_attach",
            request = relayRequest,
            options = merged.withInstance(relayHostDeviceId),
        )
    }

    override fun withOptions(options: CallOptions): MeshCallRpc =
        LanRelayedMeshCallRpc(
            hostRpc = hostRpc,
            relayHostDeviceId = relayHostDeviceId,
            peerDeviceId = peerDeviceId,
            defaultOptions = mergeOptions(options),
        )

    private fun mergeOptions(callOptions: CallOptions): CallOptions {
        var result = defaultOptions
        callOptions.timeoutMs?.let { result = result.withTimeoutMs(it) }
        if (callOptions.idempotent) {
            result = result.withIdempotent(true)
        }
        val baseMeta = defaultOptions.metadata
        val callMeta = callOptions.metadata
        if (!baseMeta.isNullOrEmpty() || !callMeta.isNullOrEmpty()) {
            val combined = LinkedHashMap<String, String>()
            if (baseMeta != null) combined.putAll(baseMeta)
            if (callMeta != null) combined.putAll(callMeta)
            result = result.withMetadata(combined)
        }
        return result
    }

    companion object {
        private const val MIN_RELAY_TIMEOUT_MS = 500L
        private const val MAX_RELAY_TIMEOUT_MS = 300_000L

        val ALLOWED_LAN_BUSINESS_SERVICES: Set<String> = setOf(
            "aap.v1.Agents",
            "aap.v1.Sessions",
            "aa.v3.Agents",
            "aa.v3.Terminals",
            "aa.v3.Logs",
            "aa.v3.Device",
        )

        val FORBIDDEN_RELAY_DEVICE_METHODS: Set<String> = setOf(
            "lan_list_peers",
            "lan_set_peer_relay",
            "lan_relay_unary",
            "lan_relay_stream",
            "lan_relay_terminal_attach",
        )

        val FORBIDDEN_CLOUD_ONLY_DEVICE_METHODS: Set<String> = setOf(
            "fetch_drive_file",
            "push_drive_file",
            "list_paired_clients",
            "revoke_paired_client",
            "get_update_state",
            "check_update",
            "start_update",
            "cancel_update",
            "install_update",
        )

        fun assertRelayedCallAllowed(service: String, method: String) {
            if (service !in ALLOWED_LAN_BUSINESS_SERVICES) {
                throw PermissionDeniedException("Service '$service' is not permitted over LAN 1-hop relay (lan_scope_forbidden)")
            }
            if (service == "aa.v3.Device") {
                if (method in FORBIDDEN_RELAY_DEVICE_METHODS) {
                    throw PermissionDeniedException("Method 'aa.v3.Device/$method' cannot be chained over 1-hop relay (lan_relay_hop_limit)")
                }
                if (method in FORBIDDEN_CLOUD_ONLY_DEVICE_METHODS) {
                    throw PermissionDeniedException("Method 'aa.v3.Device/$method' is not permitted over LAN (lan_scope_forbidden)")
                }
            }
        }
    }
}
