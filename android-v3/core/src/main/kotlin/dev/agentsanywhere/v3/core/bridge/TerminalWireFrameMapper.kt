package dev.agentsanywhere.v3.core.bridge

import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.double
import dev.agentsanywhere.v3.core.int
import dev.agentsanywhere.v3.core.long
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.Base64
import kotlin.math.roundToInt

/**
 * Bidirectional wire translation between `aa.native/3` `term.*` frames (base64 PTY bytes,
 * structured `controller` object, `exit_signal`) and Connector `aa.v3.Terminals/attach` frames
 * (raw UTF-8 PTY strings, flat `controller_id`/`controller_label`/`controller_connected`, `signal`).
 *
 * 1:1 Kotlin port of `ios-v3/Packages/AAClientCore/Sources/AAClientCore/Bridge/TerminalWireFrameMapper.swift`.
 */
object TerminalWireFrameMapper {
    data class InboundFrame(
        val type: String,
        val payload: Map<String, JsonElement>,
    )

    /** Extracts an integer from either JSON int or finite double numbers. */
    fun intValue(value: JsonElement?): Int? {
        val i = value.int
        if (i != null) return i
        val l = value.long
        if (l != null) return l.toInt()
        val d = value.double
        if (d != null && d.isFinite()) return d.roundToInt()
        return null
    }

    /**
     * Converts an outbound `aa.native/3` `term.*` frame (`term.input`, `term.resize`,
     * `term.claim`, `term.release`) into a Connector `aa.v3.Terminals/attach` `TerminalInputFrame`.
     */
    fun outboundConnectorFrame(type: String, raw: JsonObject): JsonObject? {
        if (!type.startsWith("term.")) return null
        return when (type.removePrefix("term.")) {
            "input" -> {
                val encoded = raw["data"].str ?: return null
                val utf8 = runCatching {
                    String(Base64.getDecoder().decode(encoded), Charsets.UTF_8)
                }.getOrDefault(encoded)
                val generation = intValue(raw["generation"]) ?: 0
                buildJsonObject {
                    put("type", "input")
                    put("data", utf8)
                    put("generation", generation)
                }
            }
            "resize" -> {
                val cols = intValue(raw["cols"]) ?: return null
                val rows = intValue(raw["rows"]) ?: return null
                val generation = intValue(raw["generation"]) ?: 0
                buildJsonObject {
                    put("type", "resize")
                    put("cols", cols)
                    put("rows", rows)
                    put("generation", generation)
                }
            }
            "claim" -> buildJsonObject {
                put("type", "claim")
                intValue(raw["cols"])?.let { put("cols", it) }
                intValue(raw["rows"])?.let { put("rows", it) }
                raw["keep_size"].bool?.let { put("keep_size", it) }
            }
            "release" -> buildJsonObject { put("type", "release") }
            else -> null
        }
    }

    /**
     * Converts an inbound Connector `aa.v3.Terminals/attach` `TerminalOutputFrame` into an
     * `aa.native/3` `term.*` message type & payload expected by Web's `TerminalSession`.
     */
    fun inboundBridgeFrame(
        connectorFrame: JsonElement,
        terminalId: String,
        nowIso: () -> String = { Instant.now().toString() },
    ): InboundFrame? {
        val obj = connectorFrame.asObj ?: return null
        val kind = obj["type"].str ?: return null

        return when (kind) {
            "snapshot" -> {
                val rawText = obj["data"].str.orEmpty()
                val b64 = Base64.getEncoder().encodeToString(rawText.toByteArray(Charsets.UTF_8))
                InboundFrame(
                    type = "term.snapshot",
                    payload = mapOf(
                        "terminal_id" to JsonPrimitive(terminalId),
                        "data" to JsonPrimitive(b64),
                        "seq" to JsonPrimitive(intValue(obj["seq"]) ?: 0),
                        "cols" to JsonPrimitive(intValue(obj["cols"]) ?: 80),
                        "rows" to JsonPrimitive(intValue(obj["rows"]) ?: 24),
                    ),
                )
            }
            "output" -> {
                val rawText = obj["data"].str.orEmpty()
                val b64 = Base64.getEncoder().encodeToString(rawText.toByteArray(Charsets.UTF_8))
                InboundFrame(
                    type = "term.output",
                    payload = mapOf(
                        "terminal_id" to JsonPrimitive(terminalId),
                        "data" to JsonPrimitive(b64),
                        "seq" to JsonPrimitive(intValue(obj["seq"]) ?: 0),
                    ),
                )
            }
            "control" -> {
                val existingController = obj["controller"]
                val controllerValue: JsonElement = when {
                    existingController != null && existingController !is JsonNull -> existingController
                    !obj["controller_id"].str.isNullOrEmpty() -> {
                        val cid = obj["controller_id"].str!!
                        val label = obj["controller_label"].str ?: cid
                        val connected = obj["controller_connected"].bool ?: true
                        buildJsonObject {
                            put("client_id", cid)
                            put("label", label)
                            put("connected", connected)
                            put("since", nowIso())
                        }
                    }
                    else -> JsonNull
                }
                InboundFrame(
                    type = "term.control",
                    payload = mapOf(
                        "terminal_id" to JsonPrimitive(terminalId),
                        "controller" to controllerValue,
                        "generation" to JsonPrimitive(intValue(obj["generation"]) ?: 0),
                        "you" to JsonPrimitive(obj["you"].bool ?: false),
                        "cols" to JsonPrimitive(intValue(obj["cols"]) ?: 80),
                        "rows" to JsonPrimitive(intValue(obj["rows"]) ?: 24),
                    ),
                )
            }
            "rejected" -> InboundFrame(
                type = "term.rejected",
                payload = mapOf(
                    "terminal_id" to JsonPrimitive(terminalId),
                    "reason" to JsonPrimitive(obj["reason"].str ?: "not_controller"),
                    "generation" to JsonPrimitive(intValue(obj["generation"]) ?: 0),
                ),
            )
            "exit" -> {
                val exitCode: JsonElement = intValue(obj["exit_code"])?.let { JsonPrimitive(it) } ?: JsonNull
                val signalText = obj["exit_signal"].str ?: obj["signal"].str
                val exitSignal: JsonElement = signalText?.let { JsonPrimitive(it) } ?: JsonNull
                InboundFrame(
                    type = "term.exit",
                    payload = mapOf(
                        "terminal_id" to JsonPrimitive(terminalId),
                        "exit_code" to exitCode,
                        "exit_signal" to exitSignal,
                    ),
                )
            }
            else -> null
        }
    }
}
