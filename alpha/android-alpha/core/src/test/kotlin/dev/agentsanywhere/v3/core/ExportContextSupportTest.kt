package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportContextRpcError
import dev.agentsanywhere.v3.core.composer.ExportContextStops
import dev.agentsanywhere.v3.core.composer.ExportContextToolDetail
import io.github.t4wefan.meshcall.MethodNotFoundException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ExportContextSupportTest {
    @Serializable
    private data class ExportStopsContractFile(
        @SerialName("schema_version") val schemaVersion: Int,
        val vectors: List<ExportStopsVector>,
    )

    @Serializable
    private data class ExportStopsVector(
        @SerialName("total_turns") val totalTurns: Int,
        val stops: List<Int>,
        @SerialName("default_stop_index") val defaultStopIndex: Int,
    )

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun exportContextStopsMatchContractSsot() {
        val contractsDir = File(System.getProperty("aa.contracts"))
        val file = File(contractsDir, "export-context-stops.json")
        assertTrue(file.exists(), "Expected export-context-stops.json at ${file.absolutePath}")

        val contract = json.decodeFromString<ExportStopsContractFile>(file.readText())
        assertTrue(contract.vectors.isNotEmpty())
        for (vec in contract.vectors) {
            val stops = ExportContextStops.buildStops(vec.totalTurns)
            assertEquals(vec.stops, stops, "stops for total_turns=${vec.totalTurns}")
            assertTrue(stops.size <= 8, "stops count should be <= 8 for total_turns=${vec.totalTurns}")
            assertEquals(
                vec.defaultStopIndex,
                ExportContextStops.defaultStopIndex(stops),
                "default_stop_index for total_turns=${vec.totalTurns}",
            )
        }
    }

    @Test
    fun unsupportedErrorClassificationMatchesOldConnectors() {
        assertTrue(ExportContextRpcError.isUnsupportedError(MethodNotFoundException("unknown unary method")))
        assertTrue(ExportContextRpcError.isUnsupportedError(RuntimeException("method_not_found")))
        assertTrue(ExportContextRpcError.isUnsupportedError(RuntimeException("UNIMPLEMENTED")))
        assertFalse(ExportContextRpcError.isUnsupportedError(RuntimeException("session not found")))
        assertFalse(ExportContextRpcError.isUnsupportedError(RuntimeException("device offline")))
    }

    @Test
    fun defaultFiltersUseCompactFilesAndToolCounts() {
        val def = ExportContextFilters.Default
        assertTrue(def.isDefault)
        assertTrue(def.includeMetadata)
        assertTrue(def.includeUserAttachments)
        assertFalse(def.includeThinking)
        assertFalse(def.includePlans)
        assertFalse(def.includeCompactions)
        assertTrue(def.includeTools)
        assertEquals(ExportContextToolDetail.COMPACT, def.toolDetail)
        assertEquals(5, def.enabledCategories.size)
    }
}
