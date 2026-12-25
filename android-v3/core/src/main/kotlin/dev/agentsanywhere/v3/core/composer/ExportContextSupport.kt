package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.generated.ExportSessionContextResponse
import dev.agentsanywhere.v3.core.generated.ExportToolCategories
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MethodNotFoundException
import kotlin.math.abs
import kotlin.math.roundToInt

enum class ExportContextToolDetail(val wireValue: String) {
    COMPACT("compact"),
    SUMMARY("summary"),
    FULL("full"),
}

enum class ExportContextToolCategory(val wireValue: String) {
    READ_SEARCH("read_search"),
    EDIT("edit"),
    EXECUTE("execute"),
    WEB_OTHER("web_other"),
    SUBAGENT("subagent"),
}

data class ExportContextFilters(
    val includeMetadata: Boolean = true,
    val includeUserAttachments: Boolean = true,
    val includeThinking: Boolean = false,
    val includePlans: Boolean = false,
    val includeCompactions: Boolean = false,
    val includeTools: Boolean = true,
    val toolDetail: ExportContextToolDetail = ExportContextToolDetail.COMPACT,
    val maxToolChars: Int = 1500,
    val enabledCategories: Set<ExportContextToolCategory> = ExportContextToolCategory.entries.toSet(),
) {
    val isDefault: Boolean
        get() = this == Default

    fun toToolCategories(): ExportToolCategories = ExportToolCategories(
        readSearch = ExportContextToolCategory.READ_SEARCH in enabledCategories,
        edit = ExportContextToolCategory.EDIT in enabledCategories,
        execute = ExportContextToolCategory.EXECUTE in enabledCategories,
        webOther = ExportContextToolCategory.WEB_OTHER in enabledCategories,
        subagent = ExportContextToolCategory.SUBAGENT in enabledCategories,
    )

    companion object {
        val Default = ExportContextFilters()
    }
}

/**
 * Mirrors `contracts/aa-v3/export-context-stops.json` 1:1.
 */
object ExportContextStops {
    val anchors: List<Int> = listOf(1, 2, 3, 5, 8, 10, 15, 20, 30, 40, 50, 80, 100, 150, 200, 300, 500)
    const val MAX_INTERIOR_STOPS: Int = 6
    const val FULL_ENUMERATE_THRESHOLD: Int = 6
    const val MIN_TAIL_GAP_RATIO: Double = 0.15
    const val MIN_TAIL_GAP_TURNS: Int = 2

    fun buildStops(totalTurns: Int): List<Int> {
        val total = totalTurns.coerceAtLeast(0)
        if (total == 0) return emptyList()
        if (total == 1) return listOf(1)
        if (total <= FULL_ENUMERATE_THRESHOLD) {
            return (1..total).toList()
        }
        val minTailGap = maxOf(MIN_TAIL_GAP_TURNS, (total * MIN_TAIL_GAP_RATIO).roundToInt())
        val interior = anchors.filter { it > 1 && it < total && (total - it) >= minTailGap }
        if (interior.size <= MAX_INTERIOR_STOPS) {
            return listOf(1) + interior + listOf(total)
        }
        val picked = mutableListOf<Int>()
        val denom = (MAX_INTERIOR_STOPS - 1).toDouble()
        for (i in 0 until MAX_INTERIOR_STOPS) {
            val idx = ((i * (interior.size - 1)).toDouble() / denom).roundToInt()
            val value = interior[idx]
            if (picked.lastOrNull() != value) {
                picked.add(value)
            }
        }
        return listOf(1) + picked + listOf(total)
    }

    fun defaultStopIndex(stops: List<Int>): Int {
        if (stops.size <= 1) return 0
        return stops.size / 2
    }

    fun closestStopIndex(stops: List<Int>, value: Int): Int {
        if (stops.isEmpty()) return 0
        var bestIdx = 0
        var bestDist = abs(stops[0] - value)
        for (i in 1 until stops.size) {
            val dist = abs(stops[i] - value)
            if (dist < bestDist) {
                bestDist = dist
                bestIdx = i
            }
        }
        return bestIdx
    }
}

sealed interface ExportSessionContextCallResult {
    data class Supported(val response: ExportSessionContextResponse) : ExportSessionContextCallResult
    data object Unsupported : ExportSessionContextCallResult
}

object ExportContextRpcError {
    /**
     * True when an error from `aa.v3.Device/export_session_context` indicates an older Connector
     * that does not implement backend context export (or does not yet allowlist it for collaborators / LAN peers).
     */
    fun isUnsupportedError(err: Throwable?): Boolean {
        var cur = err
        var depth = 0
        while (cur != null && depth < 6) {
            if (cur is MethodNotFoundException) return true
            if (cur is MeshCallException) {
                val code = cur.code.lowercase()
                if (code == "method_not_found" || code == "unimplemented") return true
                val reason = cur.reason?.lowercase()
                if (
                    reason == "method_not_found" ||
                    reason == "unimplemented" ||
                    reason == "collaborator_forbidden" ||
                    reason == "lan_scope_forbidden"
                ) {
                    return true
                }
            }
            val msg = cur.message?.lowercase().orEmpty()
            if (
                "unknown method" in msg ||
                "unknown unary method" in msg ||
                "unknown stream method" in msg ||
                "method_not_found" in msg ||
                "method not found" in msg ||
                "unimplemented" in msg
            ) {
                return true
            }
            cur = cur.cause
            depth += 1
        }
        return false
    }
}

fun ExportSessionContextResponse.toArtifact(): SessionExportArtifact = SessionExportArtifact(
    fileName = fileName,
    content = markdown,
    estimatedTokens = estimatedTokens.toInt(),
    turnCount = includedTurns.toInt(),
)

/**
 * Export filtered conversation context Markdown directly on the device host (`aa.v3.Device/export_session_context`).
 * Returns [ExportSessionContextCallResult.Unsupported] when talking to older Connectors.
 */
suspend fun DeviceTunnelPool.exportSessionContext(
    deviceId: String,
    sessionId: String,
    maxTurns: Int? = null,
    filters: ExportContextFilters = ExportContextFilters.Default,
): ExportSessionContextCallResult {
    return try {
        val response = withDeviceClient(deviceId) { client ->
            client.exportSessionContext(
                sessionId = sessionId,
                maxTurns = maxTurns?.toLong(),
                includeMetadata = filters.includeMetadata,
                includeUserAttachments = filters.includeUserAttachments,
                includeThinking = filters.includeThinking,
                includePlans = filters.includePlans,
                includeCompactions = filters.includeCompactions,
                includeTools = filters.includeTools,
                toolDetail = filters.toolDetail.wireValue,
                maxToolChars = filters.maxToolChars.toLong(),
                toolCategories = filters.toToolCategories(),
                options = CallOptions.DEFAULT.withTimeoutMs(30_000L),
            )
        }
        ExportSessionContextCallResult.Supported(response)
    } catch (err: Throwable) {
        if (ExportContextRpcError.isUnsupportedError(err)) {
            ExportSessionContextCallResult.Unsupported
        } else {
            throw err
        }
    }
}
