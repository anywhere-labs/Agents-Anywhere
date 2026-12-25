package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.composer.InteractionPermissionInference
import dev.agentsanywhere.v3.core.composer.InteractionPlanAPartition
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

enum class LiveUpdatePromptKind(val capsuleText: String, val lockedLabel: String) {
    APPROVAL("待确认", "等待确认"),
    QUESTION("待回答", "等待回答"),
    PLAN("待审阅", "等待审阅计划"),
}

/** A notification button that answers an AAP interaction without opening the app. */
data class LiveUpdateButton(
    val actionId: String,
    val label: String,
    /** JSON object sent as the interaction `input` (question answers), or `null`. */
    val inputJson: String? = null,
    /** Positive decisions need the device unlocked. */
    val requiresUnlock: Boolean = false,
)

/**
 * The blocking request the Agent is waiting on (approval, question or plan review), shaped for a
 * notification: a headline, a meaningful body, up to three one-tap buttons for the shade, and one
 * harmless button for the ColorOS Fluid Cloud card (which draws only its first button).
 *
 * Built on the phone from decrypted data; the app hides it while the screen is locked.
 */
data class LiveUpdatePrompt(
    val interactionId: String,
    val kind: LiveUpdatePromptKind,
    val headline: String,
    val body: String?,
    val buttons: List<LiveUpdateButton>,
    /** Button for the Fluid Cloud card, or `null` to show [openLabel] there instead. */
    val cardButton: LiveUpdateButton?,
    /** Label for "open the app at this request", shown when the answer needs the app. */
    val openLabel: String?,
) {
    companion object {
        const val MAX_HEADLINE_LENGTH = 80
        const val MAX_BODY_LENGTH = 300
        const val MAX_BUTTON_LABEL_LENGTH = 14
        const val MAX_OPTION_BUTTONS = 3

        /** The blocking request among a conversation's [interactions], or `null` when the Agent waits on nothing. */
        fun pending(
            interactions: List<AapInteraction>,
            toolItems: Map<String, JsonElement>,
            agentLabel: String,
        ): LiveUpdatePrompt? {
            val interaction = interactions.firstOrNull { it.blocking } ?: return null
            val toolContext = interaction.itemId?.let { InteractionToolContext.extract(toolItems[it], interaction.title) }
                ?: InteractionToolContext.EMPTY
            return from(interaction, toolContext, agentLabel)
        }

        fun from(
            interaction: AapInteraction,
            toolContext: InteractionToolContext,
            agentLabel: String,
        ): LiveUpdatePrompt {
            val partition = InteractionPlanAPartition.partition(interaction.actions)
            val form = partition.formAction
            return when {
                interaction.role == "question" || (form != null && !form.fields.isNullOrEmpty()) ->
                    question(interaction, form, agentLabel)
                interaction.role == "plan_approval" -> plan(interaction, agentLabel)
                else -> approval(interaction, partition, toolContext, agentLabel)
            }
        }

        private fun approval(
            interaction: AapInteraction,
            partition: InteractionPlanAPartition,
            tool: InteractionToolContext,
            agentLabel: String,
        ): LiveUpdatePrompt {
            val headline = when {
                tool.command != null -> "$agentLabel 想运行命令"
                tool.toolKind in setOf("edit", "write") -> "$agentLabel 想修改文件"
                tool.toolKind == "delete" -> "$agentLabel 想删除文件"
                interaction.title.isNotBlank() -> "$agentLabel 请求：${interaction.title}"
                else -> "$agentLabel 请求确认"
            }
            val body = tool.command?.let { "$ $it" }
                ?: interaction.summary?.takeIf { it.isNotBlank() }
                ?: tool.argumentsPreview
            val oneTapAllowed = partition.formAction == null && partition.openUrlActions.isEmpty()
            val deny = partition.bottomLeadingButton
                ?.takeIf { oneTapAllowed }
                ?.oneTap("reject_once", requiresUnlock = false)
            val allow = partition.bottomTrailingPrimary
                ?.takeIf { oneTapAllowed }
                ?.oneTap("allow_once", requiresUnlock = true)
            val buttons = listOfNotNull(deny, allow)
            return LiveUpdatePrompt(
                interactionId = interaction.id,
                kind = LiveUpdatePromptKind.APPROVAL,
                headline = LiveUpdatePrivacy.truncate(headline, MAX_HEADLINE_LENGTH),
                body = body?.let { LiveUpdatePrivacy.truncate(it, MAX_BODY_LENGTH) },
                buttons = buttons,
                cardButton = deny,
                openLabel = if (buttons.isEmpty()) "去处理" else null,
            )
        }

        private fun question(
            interaction: AapInteraction,
            form: AapInteractionAction?,
            agentLabel: String,
        ): LiveUpdatePrompt {
            val fields = form?.fields.orEmpty()
            val single = fields.singleOrNull()
            val headline = when {
                single != null -> single.label
                fields.size > 1 -> "$agentLabel 有 ${fields.size} 个问题"
                interaction.title.isNotBlank() -> interaction.title
                else -> "$agentLabel 想向你确认"
            }
            val body = when {
                single != null -> optionsBody(single)
                fields.size > 1 -> fields.mapIndexed { i, f -> "${i + 1}. ${f.label}" }.joinToString("\n")
                else -> interaction.summary
            }
            val buttons = if (form != null && single != null) optionButtons(form, single) else emptyList()
            return LiveUpdatePrompt(
                interactionId = interaction.id,
                kind = LiveUpdatePromptKind.QUESTION,
                headline = LiveUpdatePrivacy.truncate(headline, MAX_HEADLINE_LENGTH),
                body = body?.let { truncateLines(it, MAX_BODY_LENGTH) },
                buttons = buttons,
                cardButton = null,
                openLabel = if (buttons.isEmpty()) "去回答" else "回答",
            )
        }

        private fun plan(interaction: AapInteraction, agentLabel: String): LiveUpdatePrompt = LiveUpdatePrompt(
            interactionId = interaction.id,
            kind = LiveUpdatePromptKind.PLAN,
            headline = "$agentLabel 的实现计划待审阅",
            body = interaction.summary?.takeIf { it.isNotBlank() }?.let { truncateLines(it, MAX_BODY_LENGTH) },
            buttons = emptyList(),
            cardButton = null,
            openLabel = "查看计划",
        )

        /** "A · 说明" per option, one per line, so the choices are readable without opening the app. */
        private fun optionsBody(field: AapFormField): String? {
            val options = field.input.options.orEmpty()
            if (options.isEmpty()) return field.description
            return options.joinToString("\n") { o ->
                val desc = o.description?.trim()?.takeIf { it.isNotEmpty() }
                if (desc != null) "${o.label} · $desc" else o.label
            }
        }

        /** Single question, single choice, at most three options: each option answers directly. */
        private fun optionButtons(form: AapInteractionAction, field: AapFormField): List<LiveUpdateButton> {
            val options = field.input.options.orEmpty()
            if (field.input.type != "single_select" || options.isEmpty() || options.size > MAX_OPTION_BUTTONS) {
                return emptyList()
            }
            return options.map { o ->
                LiveUpdateButton(
                    actionId = form.id,
                    label = LiveUpdatePrivacy.truncate(o.label, MAX_BUTTON_LABEL_LENGTH),
                    inputJson = AAJson.encodeToString(
                        JsonObject.serializer(),
                        JsonObject(mapOf(field.id to JsonPrimitive(o.value))),
                    ),
                )
            }
        }

        private fun AapInteractionAction.oneTap(expectedKind: String, requiresUnlock: Boolean): LiveUpdateButton? {
            if (kind != "button" || !confirm.isNullOrBlank()) return null
            if (InteractionPermissionInference.inferKind(id, tone) != expectedKind) return null
            return LiveUpdateButton(
                actionId = id,
                label = localizedLabel(label, expectedKind),
                requiresUnlock = requiresUnlock,
            )
        }

        private fun localizedLabel(raw: String, kind: String): String {
            val trimmed = raw.trim()
            val known = mapOf(
                "allow" to "允许", "allow once" to "允许", "approve" to "允许", "continue" to "继续",
                "accept" to "接受", "deny" to "拒绝", "reject" to "拒绝", "decline" to "拒绝",
                "cancel" to "取消", "skip" to "跳过",
            )
            return known[trimmed.lowercase()]
                ?: trimmed.takeIf { it.isNotEmpty() }?.let { LiveUpdatePrivacy.truncate(it, MAX_BUTTON_LABEL_LENGTH) }
                ?: if (kind == "allow_once") "允许" else "拒绝"
        }

        private fun truncateLines(raw: String, limit: Int): String {
            val cleaned = raw.trim()
            return if (cleaned.length <= limit) cleaned else cleaned.take(maxOf(1, limit - 1)) + "…"
        }
    }
}

/** Checks a notification button's answer against the request it was built for. */
object LiveUpdateAnswer {
    /** The validated `input` to send. */
    data class Valid(val input: JsonElement?)

    /**
     * Returns the input to send, or `null` when the tap no longer matches: the request was already
     * answered, the action is gone, or the answer is not one of the request's own options.
     */
    fun validate(
        interactions: List<AapInteraction>,
        interactionId: String,
        actionId: String,
        inputJson: String?,
    ): Valid? {
        val interaction = interactions.firstOrNull { it.id == interactionId && it.blocking } ?: return null
        val action = interaction.actions.firstOrNull { it.id == actionId } ?: return null
        return when (action.kind) {
            "button" -> if (inputJson == null) Valid(null) else null
            "form" -> {
                val raw = inputJson ?: return null
                val answers = runCatching { AAJson.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
                val fields = action.fields.orEmpty().associateBy { it.id }
                val valid = answers.isNotEmpty() && answers.all { (fieldId, value) ->
                    val options = fields[fieldId]?.input?.options ?: return@all false
                    options.any { it.value == (value as? JsonPrimitive)?.content }
                }
                if (valid) Valid(answers) else null
            }
            else -> null
        }
    }
}
