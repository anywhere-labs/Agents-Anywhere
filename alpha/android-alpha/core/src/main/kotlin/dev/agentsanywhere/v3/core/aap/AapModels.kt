package dev.agentsanywhere.v3.core.aap

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

/**
 * First-party Anywhere Agent Protocol (AAP v0.1) lightweight Kotlin metadata models.
 * Aligned with `anywhere-agent-protocol/packages/aap-ts/src/schema.ts` and iOS `AAPModels.swift`.
 *
 * Full timeline turns/items travel untouched as [JsonElement] straight into the embedded WebView
 * (`timeline-adapter.ts`); Kotlin only decodes metadata needed by native Sidebar, Composer, and ApprovalDock.
 */

@Serializable
data class AapDomainError(
    val code: String,
    val message: String,
    val retryable: Boolean = false,
)

@Serializable
data class AapCapabilityState(
    val supported: Boolean,
    val available: Boolean = supported,
    val reason: String? = null,
) {
    val isAvailable: Boolean get() = supported && available
}

@Serializable
data class AapAgentRef(
    val id: String,
    val title: String? = null,
    val version: String? = null,
)

@Serializable
data class AapAgentAuthInfo(
    val status: String,
    @SerialName("account_label") val accountLabel: String? = null,
    val methods: List<JsonElement> = emptyList(),
)

@Serializable
data class AapAgentDescriptor(
    val id: String,
    val title: String,
    val version: String? = null,
    @SerialName("protocol_version") val protocolVersion: String = "0.1",
    val status: String,
    @SerialName("error_message") val errorMessage: String? = null,
    val auth: AapAgentAuthInfo,
    val capabilities: Map<String, AapCapabilityState> = emptyMap(),
    val ext: Map<String, JsonElement>? = null,
)

@Serializable
data class AapSelectionOption(
    val value: String,
    val label: String,
    @SerialName("short_label") val shortLabel: String? = null,
    val description: String? = null,
    val group: String? = null,
    val tone: String? = null,
    val badges: List<String>? = null,
)

@Serializable
data class AapSelection(
    val id: String,
    val kind: String, // "single" | "multi" | "toggle"
    val role: String,
    val label: String,
    val placement: String? = null, // "primary" | "overflow"
    val tone: String? = null,
    val disabled: Boolean? = null,
    @SerialName("disabled_reason") val disabledReason: String? = null,
    val value: JsonElement? = null,
    val values: List<String>? = null,
    val options: List<AapSelectionOption>? = null,
    val ext: Map<String, JsonElement>? = null,
) {
    val stringValue: String? get() = value.str
    val boolValue: Boolean? get() = value.bool
}

@Serializable
data class AapCommandArgs(
    val mode: String, // "none" | "optional" | "required"
    val placeholder: String? = null,
)

@Serializable
data class AapCommand(
    val id: String,
    val name: String,
    val title: String? = null,
    val description: String? = null,
    val source: String? = null,
    val execution: String, // "turn" | "action"
    val args: AapCommandArgs? = null,
    val disabled: Boolean? = null,
    @SerialName("disabled_reason") val disabledReason: String? = null,
)

@Serializable
data class AapSessionAction(
    val id: String,
    val label: String,
    val description: String? = null,
    val kind: String, // "button" | "text_input"
    val tone: String? = null,
    val confirm: String? = null,
    val placeholder: String? = null,
    @SerialName("initial_value") val initialValue: String? = null,
    val disabled: Boolean? = null,
    @SerialName("disabled_reason") val disabledReason: String? = null,
)

@Serializable
data class AapUsageSummary(
    @SerialName("context_used_tokens") val contextUsedTokens: Long? = null,
    @SerialName("context_limit_tokens") val contextLimitTokens: Long? = null,
    @SerialName("input_tokens") val inputTokens: Long? = null,
    @SerialName("output_tokens") val outputTokens: Long? = null,
    @SerialName("cost_usd") val costUsd: Double? = null,
)

@Serializable
data class AapForkedFrom(
    @SerialName("session_id") val sessionId: String,
    @SerialName("turn_id") val turnId: String? = null,
)

@Serializable
data class AapSession(
    val id: String,
    val agent: AapAgentRef,
    @SerialName("native_session_id") val nativeSessionId: String? = null,
    val title: String,
    val summary: String? = null,
    val cwd: String? = null,
    val branch: String? = null,
    val status: String, // "idle" | "running" | "waiting_interaction" | "error"
    @SerialName("turn_count") val turnCount: Int? = null,
    @SerialName("pending_interaction_count") val pendingInteractionCount: Int? = null,
    @SerialName("created_at") val createdAt: String,
    @SerialName("updated_at") val updatedAt: String,
    val capabilities: Map<String, AapCapabilityState> = emptyMap(),
    val selections: List<AapSelection> = emptyList(),
    val commands: List<AapCommand> = emptyList(),
    val actions: List<AapSessionAction> = emptyList(),
    val usage: AapUsageSummary? = null,
    @SerialName("forked_from") val forkedFrom: AapForkedFrom? = null,
    val ext: Map<String, JsonElement>? = null,
) {
    /** AA workbench overlays persisted in Connector `state.db` and projected via `ext["aa/..."]`. */
    val isPinned: Boolean get() = ext?.get("aa/pinned").bool ?: false
    val isArchived: Boolean get() = ext?.get("aa/archived").bool ?: false
    val isHidden: Boolean get() = ext?.get("aa/hidden").bool ?: false
    val sortKey: String? get() = ext?.get("aa/sort_key").str
    val isUnread: Boolean get() = ext?.get("aa/unread").bool ?: false
    val projectRoot: String? get() = ext?.get("zcode/projectRoot").str?.trim()?.takeIf { it.isNotEmpty() }
    val projectName: String? get() = ext?.get("zcode/projectName").str?.trim()?.takeIf { it.isNotEmpty() }
    val lastActorRole: String?
        get() = ext?.get("aa/last_actor_role").str?.trim()?.lowercase()
            ?.takeIf { it == "owner" || it == "collaborator" }
    val lastActorUserId: String?
        get() = ext?.get("aa/last_actor_user_id").str?.trim()?.takeIf { it.isNotEmpty() }
    val lastInterruptedAt: String?
        get() = ext?.get("aa/last_interrupted_at").str?.trim()?.takeIf { it.isNotEmpty() }

    /**
     * Pending interaction summaries projected by Connector v3 via `ext["aa/pending_interactions"]`.
     * Backward-compatible: older Connectors omit this key, cleanly returning an empty list.
     */
    val pendingInteractions: List<AapPendingInteractionSummary>
        get() {
            val rawArr = ext?.get("aa/pending_interactions") as? JsonArray ?: return emptyList()
            val out = ArrayList<AapPendingInteractionSummary>(rawArr.size)
            for (el in rawArr) {
                val obj = el as? JsonObject ?: continue
                val id = obj["id"].str?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                val role = obj["role"].str?.trim()?.takeIf { it.isNotEmpty() } ?: "question"
                val blocking = obj["blocking"].bool ?: true
                val title = obj["title"].str?.trim().orEmpty()
                val createdAt = obj["created_at"].str?.trim().orEmpty()
                out.add(
                    AapPendingInteractionSummary(
                        id = id,
                        role = role,
                        blocking = blocking,
                        title = title,
                        createdAt = createdAt,
                    ),
                )
            }
            return out
        }

    /** True when the session's recorded model provider is not configured in the agent (e.g. Codex). */
    val isProviderUnavailable: Boolean
        get() {
            val sendCap = capabilities["send"] ?: return false
            return sendCap.supported && !sendCap.available && sendCap.reason == "model_provider_not_configured"
        }

    /** Optional Codex provider-lock metadata projected via `ext["codex/..."]` (null on older Connectors or unlocked sessions). */
    val providerLock: AapProviderLock?
        get() {
            val threadProvider = ext?.get("codex/thread_model_provider").str?.trim()?.takeIf { it.isNotEmpty() }
            if (!isProviderUnavailable && threadProvider == null) return null
            val activeProvider = ext?.get("codex/active_model_provider").str?.trim()?.takeIf { it.isNotEmpty() }
            val seen = HashSet<String>()
            val options = ArrayList<AapProviderOption>()
            val rawArr = ext?.get("codex/available_model_providers") as? JsonArray
            if (rawArr != null) {
                for (el in rawArr) {
                    val obj = el as? JsonObject ?: continue
                    val id = obj["id"].str?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                    if (!seen.add(id)) continue
                    val name = obj["name"].str?.trim()?.takeIf { it.isNotEmpty() } ?: id
                    options.add(AapProviderOption(id = id, name = name))
                }
            }
            return AapProviderLock(
                threadProvider = threadProvider,
                activeProvider = activeProvider,
                availableProviders = options,
            )
        }

    fun capabilityAvailable(key: String): Boolean = capabilities[key]?.isAvailable == true
}

@Serializable
data class AapPendingInteractionSummary(
    val id: String,
    val role: String = "question",
    val blocking: Boolean = true,
    val title: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

data class AapProviderOption(
    val id: String,
    val name: String,
)

data class AapProviderLock(
    val threadProvider: String?,
    val activeProvider: String?,
    val availableProviders: List<AapProviderOption>,
)

/** Strictly host-path content parts (zero Base64 frames on the AAP wire). */
@Serializable
data class AapContentPart(
    val type: String, // "text" | "file_ref" | "attachment" | "snippet"
    val text: String? = null,
    val path: String? = null,
    val label: String? = null,
    @SerialName("start_line") val startLine: Int? = null,
    @SerialName("end_line") val endLine: Int? = null,
    @SerialName("media_type") val mediaType: String? = null,
    val name: String? = null,
    @SerialName("size_bytes") val sizeBytes: Long? = null,
    val language: String? = null,
    @SerialName("source_path") val sourcePath: String? = null,
) {
    fun toWireJson(): JsonObject = buildJsonObject {
        put("type", type)
        text?.let { put("text", it) }
        path?.let { put("path", it) }
        label?.let { put("label", it) }
        startLine?.let { put("start_line", it) }
        endLine?.let { put("end_line", it) }
        mediaType?.let { put("media_type", it) }
        name?.let { put("name", it) }
        sizeBytes?.let { put("size_bytes", it) }
        language?.let { put("language", it) }
        sourcePath?.let { put("source_path", it) }
    }

    companion object {
        fun text(text: String) = AapContentPart(type = "text", text = text)

        fun fileRef(path: String, label: String? = null, startLine: Int? = null, endLine: Int? = null) =
            AapContentPart(type = "file_ref", path = path, label = label, startLine = startLine, endLine = endLine)

        fun attachment(path: String, mediaType: String? = null, name: String? = null, sizeBytes: Long? = null) =
            AapContentPart(type = "attachment", path = path, mediaType = mediaType, name = name, sizeBytes = sizeBytes)

        fun snippet(text: String, language: String? = null, sourcePath: String? = null) =
            AapContentPart(type = "snippet", text = text, language = language, sourcePath = sourcePath)
    }
}

@Serializable
data class AapCommandInvocation(
    val id: String,
    val name: String,
    val args: String? = null,
)

@Serializable
data class AapQueuedMessage(
    val id: String,
    @SerialName("client_msg_id") val clientMsgId: String? = null,
    val parts: List<AapContentPart> = emptyList(),
    val command: AapCommandInvocation? = null,
    @SerialName("created_at") val createdAt: String,
)

@Serializable
data class AapSelectChoice(
    val value: String,
    val label: String,
    val description: String? = null,
)

@Serializable
data class AapFormFieldInput(
    val type: String, // "text" | "single_select" | "multi_select"
    val placeholder: String? = null,
    val secret: Boolean? = null,
    @SerialName("default_value") val defaultValue: String? = null,
    val options: List<AapSelectChoice>? = null,
    @SerialName("allow_custom") val allowCustom: Boolean? = null,
)

@Serializable
data class AapFormField(
    val id: String,
    val label: String,
    val description: String? = null,
    val required: Boolean? = null,
    val input: AapFormFieldInput,
)

@Serializable
data class AapInteractionAction(
    val id: String,
    val kind: String, // "button" | "text_input" | "form" | "open_url"
    val label: String,
    val tone: String? = null,
    val confirm: String? = null,
    val placeholder: String? = null,
    @SerialName("initial_value") val initialValue: String? = null,
    @SerialName("submit_label") val submitLabel: String? = null,
    val multiline: Boolean? = null,
    val fields: List<AapFormField>? = null,
    val url: String? = null,
    @SerialName("confirm_label") val confirmLabel: String? = null,
)

@Serializable
data class AapInteractionBadge(
    val label: String,
    val tone: String? = null,
)

@Serializable
data class AapInteractionMetric(
    val label: String,
    val value: String,
)

@Serializable
data class AapInteraction(
    val id: String,
    val role: String,
    val blocking: Boolean,
    val title: String,
    val summary: String? = null,
    val badge: AapInteractionBadge? = null,
    val metrics: List<AapInteractionMetric>? = null,
    @SerialName("slot_id") val slotId: String? = null,
    @SerialName("turn_id") val turnId: String? = null,
    @SerialName("item_id") val itemId: String? = null,
    val actions: List<AapInteractionAction> = emptyList(),
    @SerialName("created_at") val createdAt: String,
    @SerialName("expires_at") val expiresAt: String? = null,
    val ext: Map<String, JsonElement>? = null,
)

@Serializable
data class AapSlotSummary(
    val id: String,
    val kind: String, // "timeline" | "document" | "checklist" | "log"
    val role: String,
    val title: String,
    val status: String,
    val summary: String? = null,
    @SerialName("parent_turn_id") val parentTurnId: String? = null,
    @SerialName("parent_item_id") val parentItemId: String? = null,
    @SerialName("updated_at") val updatedAt: String,
    val ext: Map<String, JsonElement>? = null,
)

@Serializable
data class AapChecklistEntry(
    val id: String,
    val text: String,
    val status: String, // "pending" | "in_progress" | "completed" | "failed" | "skipped"
)

@Serializable
data class AapLoadState(
    val state: String, // "loading" | "ready" | "failed"
    val error: AapDomainError? = null,
)

@Serializable
data class AapSendResult(
    val outcome: String, // "started" | "steered" | "queued"
    @SerialName("turn_id") val turnId: String? = null,
    @SerialName("item_id") val itemId: String? = null,
    @SerialName("queue_id") val queueId: String? = null,
)

@Serializable
data class AapInspectContextResponse(
    val agent: AapAgentRef,
    val cwd: String? = null,
    val capabilities: Map<String, AapCapabilityState> = emptyMap(),
    val selections: List<AapSelection> = emptyList(),
    val commands: List<AapCommand> = emptyList(),
)

@Serializable
data class AapCreateSessionResponse(
    val session: AapSession,
    @SerialName("send_result") val sendResult: AapSendResult? = null,
)

@Serializable
data class AapSessionsWatchEvent(
    val type: String, // "sessions_snapshot" | "session_upsert" | "session_deleted"
    val sessions: List<AapSession>? = null,
    val session: AapSession? = null,
    @SerialName("session_id") val sessionId: String? = null,
)

/**
 * Lightweight projection of a raw AAP `Snapshot`: skips deserializing `turns` items so WebView
 * receives untouched raw JSON with zero duplicate parsing overhead.
 */
@Serializable
data class AapSnapshotMetadata(
    val session: AapSession,
    val load: AapLoadState,
    val epoch: String,
    @SerialName("has_more") val hasMore: Boolean = false,
    val queued: List<AapQueuedMessage> = emptyList(),
    val interactions: List<AapInteraction> = emptyList(),
    val slots: List<AapSlotSummary> = emptyList(),
)

/**
 * Wraps one raw `aap.v1.Sessions/watch` frame: retains exact wire [raw] JSON for WebView
 * while extracting lightweight metadata to drive native Composer, ApprovalDock, and TopBar.
 */
data class AapRawWatchEnvelope(
    val type: String,
    val raw: JsonElement,
    val snapshotMetadata: AapSnapshotMetadata? = null,
    val session: AapSession? = null,
    val load: AapLoadState? = null,
    val queued: List<AapQueuedMessage>? = null,
    val interactions: List<AapInteraction>? = null,
    val slotSummary: AapSlotSummary? = null,
    val deletedSlotId: String? = null,
    val deletedSessionId: String? = null,
) {
    companion object {
        fun fromRaw(raw: JsonElement): AapRawWatchEnvelope {
            val obj = raw.asObj ?: return AapRawWatchEnvelope(type = "unknown", raw = raw)
            val eventType = obj["type"].str ?: "unknown"
            return when (eventType) {
                "snapshot" -> {
                    val meta = obj["snapshot"]?.let { runCatching { AAJson.decodeFromJsonElement<AapSnapshotMetadata>(it) }.getOrNull() }
                    AapRawWatchEnvelope(
                        type = eventType,
                        raw = raw,
                        snapshotMetadata = meta,
                        session = meta?.session,
                        load = meta?.load,
                        queued = meta?.queued,
                        interactions = meta?.interactions,
                    )
                }
                "session_upsert" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    session = obj["session"]?.let { runCatching { AAJson.decodeFromJsonElement<AapSession>(it) }.getOrNull() },
                )
                "load_upsert" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    load = obj["load"]?.let { runCatching { AAJson.decodeFromJsonElement<AapLoadState>(it) }.getOrNull() },
                )
                "queued_upsert" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    queued = obj["queued"]?.let {
                        runCatching { AAJson.decodeFromJsonElement(ListSerializer(AapQueuedMessage.serializer()), it) }.getOrNull()
                    },
                )
                "interactions_upsert" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    interactions = obj["interactions"]?.let {
                        runCatching { AAJson.decodeFromJsonElement(ListSerializer(AapInteraction.serializer()), it) }.getOrNull()
                    },
                )
                "slot_summary_upsert" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    slotSummary = obj["slot"]?.let { runCatching { AAJson.decodeFromJsonElement<AapSlotSummary>(it) }.getOrNull() },
                )
                "slot_deleted" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    deletedSlotId = obj["slot_id"].str,
                )
                "session_deleted" -> AapRawWatchEnvelope(
                    type = eventType,
                    raw = raw,
                    deletedSessionId = obj["session_id"].str,
                )
                else -> AapRawWatchEnvelope(type = eventType, raw = raw)
            }
        }
    }
}

/** Converts an [AapSelection] value update into wire JSON (`string | boolean | string[]`). */
sealed interface AapSelectionUpdate {
    fun toJsonElement(): JsonElement

    data class Text(val value: String) : AapSelectionUpdate {
        override fun toJsonElement(): JsonElement = JsonPrimitive(value)
    }

    data class Toggle(val value: Boolean) : AapSelectionUpdate {
        override fun toJsonElement(): JsonElement = JsonPrimitive(value)
    }

    data class Multi(val values: List<String>) : AapSelectionUpdate {
        override fun toJsonElement(): JsonElement =
            kotlinx.serialization.json.JsonArray(values.map { JsonPrimitive(it) })
    }
}
