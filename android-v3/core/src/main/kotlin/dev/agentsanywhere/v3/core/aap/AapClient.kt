package dev.agentsanywhere.v3.core.aap

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.UUID

/** Typed MeshCall client for `aap.v1.Agents` (targeted service bound to one device instance). */
class AapAgentsClient(
    private val rpc: MeshCallRpc,
    private val instanceId: String,
) {
    private fun opts(base: CallOptions = CallOptions.DEFAULT, idempotent: Boolean = false): CallOptions =
        base.withInstance(instanceId).let { if (idempotent) it.withIdempotent(true) else it }

    suspend fun getAgents(options: CallOptions = CallOptions.DEFAULT): List<AapAgentDescriptor> {
        val raw = rpc.unary(SERVICE_NAME, "get_agents", JsonObject(emptyMap()), opts(options, idempotent = true))
        val resp = AAJson.decodeFromJsonElement<GetAgentsResponse>(raw)
        return resp.agents
    }

    fun watchAgentsRaw(options: CallOptions = CallOptions.DEFAULT): Flow<JsonElement> =
        rpc.serverStream(SERVICE_NAME, "watch_agents", JsonObject(emptyMap()), opts(options))

    suspend fun inspectContext(
        agent: String? = null,
        cwd: String? = null,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): AapInspectContextResponse {
        val req = buildJsonObject {
            agent?.let { put("agent", it) }
            cwd?.let { put("cwd", it) }
            if (!draftSelections.isNullOrEmpty()) {
                put(
                    "draft_selections",
                    JsonObject(draftSelections.mapValues { (_, v) -> v.toJsonElement() }),
                )
            }
        }
        val raw = rpc.unary(SERVICE_NAME, "inspect_context", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement(raw)
    }

    @Serializable
    private data class GetAgentsResponse(val agents: List<AapAgentDescriptor> = emptyList())

    companion object {
        const val SERVICE_NAME = "aap.v1.Agents"
    }
}

/**
 * Typed + raw pass-through MeshCall client for `aap.v1.Sessions` (targeted service bound to one device instance).
 * Mirrors `anywhere-agent-protocol/packages/aap-ts/src/meshcall.ts`.
 */
class AapSessionsClient(
    private val rpc: MeshCallRpc,
    private val instanceId: String,
) {
    private fun opts(
        base: CallOptions = CallOptions.DEFAULT,
        idempotent: Boolean = false,
        idempotencyKey: String? = null,
    ): CallOptions {
        var o = base.withInstance(instanceId)
        if (idempotent) o = o.withIdempotent(true)
        if (!idempotencyKey.isNullOrBlank()) o = o.withIdempotencyKey(idempotencyKey)
        return o
    }

    suspend fun getSessions(
        agent: String? = null,
        cwd: String? = null,
        cursor: String? = null,
        limit: Int? = null,
        summaryOnly: Boolean? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): GetSessionsResponse {
        val req = buildJsonObject {
            agent?.let { put("agent", it) }
            cwd?.let { put("cwd", it) }
            cursor?.let { put("cursor", it) }
            limit?.let { put("limit", it) }
            summaryOnly?.let { put("summary_only", it) }
        }
        val raw = rpc.unary(SERVICE_NAME, "get_sessions", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement(raw)
    }

    fun watchSessions(
        agent: String? = null,
        cwd: String? = null,
        summaryOnly: Boolean? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): Flow<AapSessionsWatchEvent> {
        val req = buildJsonObject {
            agent?.let { put("agent", it) }
            cwd?.let { put("cwd", it) }
            summaryOnly?.let { put("summary_only", it) }
        }
        return rpc.serverStream(SERVICE_NAME, "watch_sessions", req, opts(options))
            .map { AAJson.decodeFromJsonElement<AapSessionsWatchEvent>(it) }
            .flowOn(Dispatchers.Default)
    }

    suspend fun getSession(sessionId: String, options: CallOptions = CallOptions.DEFAULT): AapSession {
        val req = buildJsonObject { put("session_id", sessionId) }
        val raw = rpc.unary(SERVICE_NAME, "get_session", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement<SessionEnvelope>(raw).session
    }

    suspend fun create(
        agent: String? = null,
        cwd: String? = null,
        title: String? = null,
        selections: Map<String, AapSelectionUpdate>? = null,
        initialParts: List<AapContentPart>? = null,
        clientRequestId: String = UUID.randomUUID().toString(),
        initialClientMsgId: String? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): AapCreateSessionResponse {
        val stableRequestId = clientRequestId.ifBlank { UUID.randomUUID().toString() }
        val stableInitialMsgId = initialClientMsgId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val req = buildJsonObject {
            put("client_request_id", stableRequestId)
            agent?.let { put("agent", it) }
            cwd?.let { put("cwd", it) }
            title?.let { put("title", it) }
            if (!selections.isNullOrEmpty()) {
                put("selections", JsonObject(selections.mapValues { (_, v) -> v.toJsonElement() }))
            }
            if (!initialParts.isNullOrEmpty()) {
                put(
                    "initial_send",
                    buildJsonObject {
                        put("client_msg_id", stableInitialMsgId)
                        put("parts", JsonArray(initialParts.map { it.toWireJson() }))
                    },
                )
            }
        }
        val raw = rpc.unary(
            SERVICE_NAME,
            "create",
            req,
            opts(options, idempotent = true, idempotencyKey = stableRequestId),
        )
        return AAJson.decodeFromJsonElement(raw)
    }

    suspend fun rename(sessionId: String, title: String, options: CallOptions = CallOptions.DEFAULT): AapSession {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("title", title)
        }
        val raw = rpc.unary(SERVICE_NAME, "rename", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement<SessionEnvelope>(raw).session
    }

    suspend fun delete(sessionId: String, options: CallOptions = CallOptions.DEFAULT) {
        val req = buildJsonObject { put("session_id", sessionId) }
        rpc.unary(SERVICE_NAME, "delete", req, opts(options, idempotent = true))
    }

    /** Subscribes to `aap.v1.Sessions/watch` yielding both untouched raw wire JSON and lightweight metadata. */
    fun watch(
        sessionId: String,
        maxTurns: Int? = DEFAULT_INITIAL_MAX_TURNS,
        includeCommands: Boolean? = null,
        slotKinds: List<String>? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): Flow<AapRawWatchEnvelope> {
        val req = buildJsonObject {
            put("session_id", sessionId)
            maxTurns?.let { put("max_turns", it) }
            includeCommands?.let { put("include_commands", it) }
            slotKinds?.let { kinds -> put("slot_kinds", JsonArray(kinds.map { JsonPrimitive(it) })) }
        }
        return rpc.serverStream(SERVICE_NAME, "watch", req, opts(options))
            .map { AapRawWatchEnvelope.fromRaw(it) }
            .flowOn(Dispatchers.Default)
    }

    /** Fetches raw AAP `Snapshot` JSON (also suitable for caching into [LocalCache]). */
    suspend fun getSnapshotRaw(
        sessionId: String,
        maxTurns: Int? = DEFAULT_INITIAL_MAX_TURNS,
        includeCommands: Boolean? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): JsonElement {
        val req = buildJsonObject {
            put("session_id", sessionId)
            maxTurns?.let { put("max_turns", it) }
            includeCommands?.let { put("include_commands", it) }
        }
        return rpc.unary(SERVICE_NAME, "get_snapshot", req, opts(options, idempotent = true))
    }

    /** Fetches an earlier slice of turns (strictly `<= maxTurns`) as raw JSON for WebView `aap.older`. */
    suspend fun getTimelineRaw(
        sessionId: String,
        maxTurns: Int = DEFAULT_HISTORY_MAX_TURNS,
        beforeTurnSeq: Int? = null,
        epoch: String? = null,
        slotId: String? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): JsonElement {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("max_turns", maxTurns)
            beforeTurnSeq?.let { put("before_turn_seq", it) }
            epoch?.let { put("epoch", it) }
            slotId?.let { put("slot_id", it) }
        }
        return rpc.unary(SERVICE_NAME, "get_timeline", req, opts(options, idempotent = true))
    }

    suspend fun send(
        sessionId: String,
        parts: List<AapContentPart>,
        delivery: String? = null, // "auto" | "steer" | "queue"
        command: AapCommandInvocation? = null,
        slotId: String? = null,
        clientMsgId: String = UUID.randomUUID().toString(),
        options: CallOptions = CallOptions.DEFAULT,
    ): AapSendResult {
        val stableClientMsgId = clientMsgId.ifBlank { UUID.randomUUID().toString() }
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("client_msg_id", stableClientMsgId)
            put("parts", JsonArray(parts.map { it.toWireJson() }))
            slotId?.let { put("slot_id", it) }
            delivery?.let { put("delivery", it) }
            command?.let { cmd ->
                put(
                    "command",
                    buildJsonObject {
                        put("id", cmd.id)
                        put("name", cmd.name)
                        cmd.args?.let { put("args", it) }
                    },
                )
            }
        }
        val raw = rpc.unary(
            SERVICE_NAME,
            "send",
            req,
            opts(options, idempotent = true, idempotencyKey = stableClientMsgId),
        )
        return AAJson.decodeFromJsonElement(raw)
    }

    suspend fun cancelQueued(sessionId: String, queueId: String, options: CallOptions = CallOptions.DEFAULT) {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("queue_id", queueId)
        }
        rpc.unary(SERVICE_NAME, "cancel_queued", req, opts(options, idempotent = true))
    }

    suspend fun promoteQueued(
        sessionId: String,
        queueId: String,
        mode: String = "steer", // "steer" | "interrupt_and_send"
        options: CallOptions = CallOptions.DEFAULT,
    ): AapSendResult {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("queue_id", queueId)
            put("mode", mode)
        }
        val raw = rpc.unary(SERVICE_NAME, "promote_queued", req, opts(options))
        return AAJson.decodeFromJsonElement(raw)
    }

    suspend fun interrupt(sessionId: String, slotId: String? = null, options: CallOptions = CallOptions.DEFAULT) {
        val req = buildJsonObject {
            put("session_id", sessionId)
            slotId?.let { put("slot_id", it) }
        }
        rpc.unary(SERVICE_NAME, "interrupt", req, opts(options, idempotent = true))
    }

    suspend fun setSelections(
        sessionId: String,
        values: Map<String, AapSelectionUpdate>,
        options: CallOptions = CallOptions.DEFAULT,
    ): List<AapSelection> {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("values", JsonObject(values.mapValues { (_, v) -> v.toJsonElement() }))
        }
        val raw = rpc.unary(SERVICE_NAME, "set_selections", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement<SelectionsEnvelope>(raw).selections
    }

    suspend fun interact(
        sessionId: String,
        interactionId: String,
        actionId: String,
        input: JsonElement? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): Boolean {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("interaction_id", interactionId)
            put("action_id", actionId)
            if (input != null && input !is JsonNull) put("input", input)
        }
        val raw = rpc.unary(SERVICE_NAME, "interact", req, opts(options))
        return raw.asObj?.get("resolved").bool ?: true
    }

    suspend fun runCommand(
        sessionId: String,
        commandId: String,
        args: String? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): String? {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("command_id", commandId)
            args?.let { put("args", it) }
        }
        val raw = rpc.unary(SERVICE_NAME, "run_command", req, opts(options))
        return raw.asObj?.get("notice")?.let { (it as? JsonPrimitive)?.content }
    }

    suspend fun runAction(
        sessionId: String,
        actionId: String,
        input: String? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): JsonElement {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("action_id", actionId)
            input?.let { put("input", it) }
        }
        return rpc.unary(SERVICE_NAME, "run_action", req, opts(options))
    }

    suspend fun fork(
        sessionId: String,
        uptoTurnId: String? = null,
        title: String? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): AapSession {
        val req = buildJsonObject {
            put("session_id", sessionId)
            uptoTurnId?.let { put("upto_turn_id", it) }
            title?.let { put("title", it) }
        }
        val raw = rpc.unary(SERVICE_NAME, "fork", req, opts(options))
        return AAJson.decodeFromJsonElement<SessionEnvelope>(raw).session
    }

    suspend fun getCommands(
        sessionId: String,
        options: CallOptions = CallOptions.DEFAULT,
    ): List<AapCommand> {
        val req = buildJsonObject { put("session_id", sessionId) }
        val raw = rpc.unary(SERVICE_NAME, "get_commands", req, opts(options, idempotent = true))
        return AAJson.decodeFromJsonElement<CommandsEnvelope>(raw).commands
    }

    suspend fun getSlotRaw(
        sessionId: String,
        slotId: String,
        maxTurns: Int? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): JsonElement {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("slot_id", slotId)
            maxTurns?.let { put("max_turns", it) }
        }
        return rpc.unary(SERVICE_NAME, "get_slot", req, opts(options, idempotent = true))
    }

    fun watchSlotRaw(
        sessionId: String,
        slotId: String,
        maxTurns: Int? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): Flow<JsonElement> {
        val req = buildJsonObject {
            put("session_id", sessionId)
            put("slot_id", slotId)
            maxTurns?.let { put("max_turns", it) }
        }
        return rpc.serverStream(SERVICE_NAME, "watch_slot", req, opts(options))
    }

    @Serializable
    data class GetSessionsResponse(
        val sessions: List<AapSession> = emptyList(),
        @SerialName("next_cursor") val nextCursor: String? = null,
    )

    @Serializable
    private data class SessionEnvelope(val session: AapSession)

    @Serializable
    private data class SelectionsEnvelope(val selections: List<AapSelection> = emptyList())

    @Serializable
    private data class CommandsEnvelope(val commands: List<AapCommand> = emptyList())

    companion object {
        const val SERVICE_NAME = "aap.v1.Sessions"
        const val DEFAULT_INITIAL_MAX_TURNS = 12
        const val DEFAULT_HISTORY_MAX_TURNS = 10
    }
}
