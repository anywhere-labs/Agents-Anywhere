package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.composer.ComposerSelectionDiff
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ComposerSelectionDiffTest {
    private fun selection(
        id: String,
        kind: String,
        options: List<String>,
        current: String = options.firstOrNull().orEmpty(),
    ) = AapSelection(
        id = id,
        kind = kind,
        role = id,
        label = id,
        value = JsonPrimitive(current),
        options = if (options.isEmpty()) null else options.map { AapSelectionOption(it, it) },
    )

    @Test
    fun withPicksOnlyOverlaysValuesStillOfferedByTheCurrentOptions() {
        val effort = selection("reasoning_effort", "single", listOf("low", "high", "max"), current = "high")

        val applied = ComposerSelectionDiff.withPicks(
            listOf(effort),
            mapOf("reasoning_effort" to JsonPrimitive("max")),
        ).single()
        assertEquals(JsonPrimitive("max"), applied.value)

        val stale = ComposerSelectionDiff.withPicks(
            listOf(effort),
            mapOf("reasoning_effort" to JsonPrimitive("xhigh")),
        ).single()
        assertEquals(JsonPrimitive("high"), stale.value)
    }

    @Test
    fun validPicksDropsAnOldModelsEffortAfterTheModelChanges() {
        val model = selection("model", "single", listOf("deepseek", "gpt-6.3-astra"), current = "gpt-6.3-astra")
        val newEffort = selection(
            "reasoning_effort", "single",
            listOf("default", "low", "medium", "high", "xhigh", "max"), current = "default",
        )
        val stalePicks = mapOf(
            "model" to JsonPrimitive("gpt-6.3-astra"),
            "reasoning_effort" to JsonPrimitive("xhigh"),
        )

        // The GPT-6.3 list still offers xhigh -> keep both picks.
        assertEquals(
            setOf("model", "reasoning_effort"),
            ComposerSelectionDiff.validPicks(listOf(model, newEffort), stalePicks).keys,
        )

        // A model that only offers low/high/max must discard the stale xhigh pick.
        val shortEffort = selection("reasoning_effort", "single", listOf("low", "high", "max"), current = "high")
        assertEquals(
            setOf("model"),
            ComposerSelectionDiff.validPicks(listOf(model, shortEffort), stalePicks).keys,
        )
    }

    @Test
    fun validPicksKeepsTogglesAndValidMultiValues() {
        val team = AapSelection(
            id = "agent_team",
            kind = "toggle",
            role = "toolset",
            label = "team",
            value = JsonPrimitive(false),
        )
        val modes = selection("modes", "multi", listOf("chat", "plan"), current = "chat")
        val picks = mapOf(
            "agent_team" to JsonPrimitive(true),
            "modes" to JsonArray(listOf(JsonPrimitive("plan"))),
            "unknown" to JsonPrimitive("x"),
        )
        val kept = ComposerSelectionDiff.validPicks(listOf(team, modes), picks)
        assertTrue("agent_team" in kept && "modes" in kept)
        assertEquals(setOf("agent_team", "modes"), kept.keys)
    }
}
