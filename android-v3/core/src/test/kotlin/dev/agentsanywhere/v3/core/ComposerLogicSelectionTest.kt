package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.composer.ComposerModeLevel
import dev.agentsanywhere.v3.core.composer.ComposerSelectionDiff
import dev.agentsanywhere.v3.core.composer.ComposerSelectionPartition
import dev.agentsanywhere.v3.core.composer.ComposerSessionAccess
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ComposerLogicSelectionTest {
    private fun makeSelection(
        id: String,
        role: String,
        kind: String = "single",
        tone: String? = null,
        disabled: Boolean? = null,
        value: String? = null,
        values: List<String>? = null,
        options: List<AapSelectionOption>? = null,
    ) = AapSelection(
        id = id,
        kind = kind,
        role = role,
        label = id,
        tone = tone,
        disabled = disabled,
        value = value?.let(::JsonPrimitive),
        values = values,
        options = options,
    )

    @Test
    fun modeLevelHonorsAapToneAndDistinguishesStandardFromElevated() {
        // Explicit neutral tone (e.g. WorkBuddy standard mode with value "bypassPermissions") must NOT warn.
        assertEquals(ComposerModeLevel.AUTO, ComposerModeLevel.resolve("bypassPermissions", tone = "default"))
        assertFalse(ComposerModeLevel.isElevatedWarning("bypassPermissions", choiceTone = "default"))

        // Explicit warning / danger tones override neutral value names.
        assertEquals(ComposerModeLevel.AUTO, ComposerModeLevel.resolve("custom-fast", tone = "warning"))
        assertEquals(ComposerModeLevel.ALL, ComposerModeLevel.resolve("custom-fast", tone = "danger"))
        assertTrue(ComposerModeLevel.isElevatedWarning("custom-fast", choiceTone = "warning"))
        assertTrue(ComposerModeLevel.isElevatedWarning("custom-fast", choiceTone = "danger"))

        // Antigravity request-review maps to ASK (non-warning); Claude dontAsk with warning tone warns.
        assertEquals(ComposerModeLevel.ASK, ComposerModeLevel.resolve("request-review"))
        assertFalse(ComposerModeLevel.isElevatedWarning("request-review"))
        assertEquals(ComposerModeLevel.AUTO, ComposerModeLevel.resolve("dontAsk", tone = "warning"))
        assertTrue(ComposerModeLevel.isElevatedWarning("dontAsk", choiceTone = "warning"))

        val workbuddyMode = makeSelection(
            id = "mode",
            role = "permission",
            value = "bypassPermissions",
            options = listOf(
                AapSelectionOption(value = "bypassPermissions", label = "标准模式", tone = "default"),
            ),
        )
        assertFalse(ComposerSelectionPartition.isModeWarning(workbuddyMode))
    }

    @Test
    fun cleanModelNameAndDisplayLabelFallbacksMatchWebAndIos() {
        assertEquals("gpt-5", ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere/auto/gpt-5"))
        assertEquals("openai/gpt-5", ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere/openai/gpt-5"))
        assertEquals("gpt-6.3-astra", ComposerSelectionPartition.cleanModelName("custom_provider:magpie/gpt-6.3-astra"))

        val emptyModel = makeSelection(id = "model", role = "model", value = "", options = emptyList())
        assertEquals("默认模型", ComposerSelectionPartition.displayLabel(emptyModel))

        val defaultModel = makeSelection(id = "model", role = "model", value = "default", options = emptyList())
        assertEquals("默认模型", ComposerSelectionPartition.displayLabel(defaultModel))
        assertNull(ComposerSelectionPartition.partition(listOf(defaultModel)).navModelPillLabel)

        val emptyExtra = makeSelection(id = "profile", role = "other", value = "", options = emptyList())
        assertEquals("—", ComposerSelectionPartition.displayLabel(emptyExtra))
    }

    @Test
    fun draftPickCascadePruningDisabledAndMultiValuesWorkCleanly() {
        val model = makeSelection(
            id = "model",
            role = "model",
            value = "m1",
            options = listOf(
                AapSelectionOption(value = "m1", label = "Model 1"),
                AapSelectionOption(value = "m2", label = "Model 2"),
            ),
        )
        val effort = makeSelection(
            id = "effort",
            role = "thought_level",
            value = "high",
            options = listOf(
                AapSelectionOption(value = "", label = "默认"),
                AapSelectionOption(value = "high", label = "高"),
            ),
        )
        val multi = makeSelection(
            id = "tools",
            role = "other",
            kind = "multi",
            values = listOf("a"),
            options = listOf(
                AapSelectionOption(value = "a", label = "A"),
                AapSelectionOption(value = "b", label = "B"),
            ),
        )
        val locked = makeSelection(
            id = "mode",
            role = "permission",
            disabled = true,
            value = "ask",
            options = listOf(
                AapSelectionOption(value = "ask", label = "询问"),
                AapSelectionOption(value = "auto", label = "自动"),
            ),
        )
        val baseline = listOf(model, effort, multi, locked)

        // Picking "" preserves valid empty-string option in both withSelectionUpdates and changedSelectionUpdates.
        val pickedEmpty = ComposerSelectionDiff.applyDraftPick(emptyMap(), "effort", AapSelectionUpdate.Text(""), baseline)
        val shownEmpty = ComposerSelectionDiff.withSelectionUpdates(baseline, pickedEmpty)
        assertEquals("", shownEmpty[1].stringValue)
        val diffEmpty = ComposerSelectionDiff.changedSelectionUpdates(baseline, shownEmpty, pickedEmpty)
        assertEquals(mapOf("effort" to AapSelectionUpdate.Text("")), diffEmpty)

        // Changing model drops dependent effort pick while keeping unrelated picks.
        val pickedModel = ComposerSelectionDiff.applyDraftPick(
            mapOf("effort" to AapSelectionUpdate.Text("high"), "tools" to AapSelectionUpdate.Multi(listOf("a", "b"))),
            "model",
            AapSelectionUpdate.Text("m2"),
            baseline,
        )
        assertEquals(AapSelectionUpdate.Text("m2"), pickedModel["model"])
        assertNull(pickedModel["effort"])
        assertEquals(AapSelectionUpdate.Multi(listOf("a", "b")), pickedModel["tools"])

        // Multi updates populate `values` cleanly and clear `value`.
        val shownMulti = ComposerSelectionDiff.withSelectionUpdates(baseline, pickedModel)
        assertEquals(listOf("a", "b"), shownMulti[2].values)
        assertNull(shownMulti[2].value)

        // Disabled selections are ignored by withSelectionUpdates, pruneDraftPicks, and changedSelectionUpdates.
        val shownLocked = ComposerSelectionDiff.withSelectionUpdates(baseline, mapOf("mode" to AapSelectionUpdate.Text("auto")))
        assertEquals("ask", shownLocked[3].stringValue)
        val pruned = ComposerSelectionDiff.pruneDraftPicks(
            mapOf("mode" to AapSelectionUpdate.Text("auto"), "model" to AapSelectionUpdate.Text("m2")),
            baseline,
        )
        assertEquals(mapOf("model" to AapSelectionUpdate.Text("m2")), pruned)
    }

    @Test
    fun canEditSelectionsRespectsCapabilityOfflineAndReadOnlyGuards() {
        val baseSession = AapSession(
            id = "s1",
            agent = AapAgentRef(id = "codex"),
            title = "Test",
            status = "idle",
            createdAt = "2026-12-19T00:00:00Z",
            updatedAt = "2026-12-19T00:00:00Z",
            capabilities = mapOf(
                "set_selections" to AapCapabilityState(supported = true, available = true),
            ),
        )
        assertTrue(ComposerSessionAccess.canEditSelections(baseSession, isOffline = false))
        assertFalse(ComposerSessionAccess.canEditSelections(baseSession, isOffline = true))
        assertFalse(ComposerSessionAccess.canEditSelections(baseSession, isOffline = false, isSessionReadOnly = true))

        val unsupportedSession = baseSession.copy(
            capabilities = mapOf(
                "set_selections" to AapCapabilityState(supported = false, available = false, reason = "unsupported"),
            ),
        )
        assertFalse(ComposerSessionAccess.canEditSelections(unsupportedSession, isOffline = false))
    }
}
