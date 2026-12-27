package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.composer.InteractionPermissionInference
import dev.agentsanywhere.v3.core.composer.InteractionPlanAPartition
import kotlin.test.Test
import kotlin.test.assertEquals

class InteractionPermissionInferenceTest {

    @Test
    fun inferKindAcceptsStandardPermissionActionIds() {
        assertEquals("allow_once", InteractionPermissionInference.inferKind("allow_once", null))
        assertEquals("allow_always", InteractionPermissionInference.inferKind("allow_always", null))
        assertEquals("reject_once", InteractionPermissionInference.inferKind("reject_once", null))
        assertEquals("reject_once", InteractionPermissionInference.inferKind("reject_once", "danger"))
        assertEquals("reject_always", InteractionPermissionInference.inferKind("reject_always", null))
        // Legacy deny_once ids (older connectors / test fixtures) still resolve to reject_once
        assertEquals("reject_once", InteractionPermissionInference.inferKind("deny_once", "danger"))
    }

    @Test
    fun inferKindAcceptsLegacyShortPermissionActionIds() {
        assertEquals("allow_once", InteractionPermissionInference.inferKind("once", null))
        assertEquals("allow_always", InteractionPermissionInference.inferKind("always", null))
        assertEquals("allow_always", InteractionPermissionInference.inferKind("always", "default"))
        assertEquals("reject_once", InteractionPermissionInference.inferKind("reject", "danger"))
        assertEquals("reject_once", InteractionPermissionInference.inferKind("reject", null))
    }

    @Test
    fun partitionTreatsStandardAndShortPermissionActionsIdentically() {
        val standard = InteractionPlanAPartition.partition(
            listOf(
                AapInteractionAction(id = "allow_once", kind = "button", label = "允许一次", tone = "success"),
                AapInteractionAction(id = "allow_always", kind = "button", label = "总是允许", tone = "default"),
                AapInteractionAction(id = "reject_once", kind = "button", label = "拒绝", tone = "danger"),
            ),
        )
        val short = InteractionPlanAPartition.partition(
            listOf(
                AapInteractionAction(id = "once", kind = "button", label = "允许一次", tone = "success"),
                AapInteractionAction(id = "always", kind = "button", label = "总是允许", tone = "default"),
                AapInteractionAction(id = "reject", kind = "button", label = "拒绝", tone = "danger"),
            ),
        )

        // Plan A thumb pair: affirmative CTA on the trailing thumb, decline on the leading thumb,
        // and the always-allow option pinned into the compact secondary list.
        assertEquals("allow_once", standard.bottomTrailingPrimary?.id)
        assertEquals("reject_once", standard.bottomLeadingButton?.id)
        assertEquals(listOf("allow_always"), standard.secondaryButtons.map { it.id })

        assertEquals("once", short.bottomTrailingPrimary?.id)
        assertEquals("reject", short.bottomLeadingButton?.id)
        assertEquals(listOf("always"), short.secondaryButtons.map { it.id })
        assertEquals(
            "allow_always",
            InteractionPermissionInference.inferKind(short.secondaryButtons.single().id, short.secondaryButtons.single().tone),
        )
    }
}
