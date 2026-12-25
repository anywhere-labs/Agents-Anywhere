package dev.agentsanywhere.v3.core.push

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Title, body and expanded body of one Live Update task notification. */
data class LiveUpdateCardText(
    val title: String,
    val text: String?,
    val expandedText: String? = null,
)

/**
 * Text for a task notification (and its Android 16 status chip / ColorOS 16 Fluid Cloud card).
 *
 * Unlocked, the title says what is happening now: the current to-do step or running tool
 * (`$ yarn test`), or the request the Agent waits on; the conversation title moves to the body.
 * While the screen is locked only Agent · device · status is shown, with no details.
 * Encrypted entries are already redacted by [LiveUpdatePrivacy] and keep their generic text.
 */
object LiveUpdateCardPresenter {
    fun present(entry: LiveUpdateSessionEntry, locked: Boolean, otherActiveCount: Int = 0): LiveUpdateCardText? {
        if (entry.encrypted) return null
        if (locked) return locked(entry, otherActiveCount)
        val prompt = entry.prompt
        return when (entry.phase) {
            LiveUpdatePhase.RUNNING -> running(entry)
            LiveUpdatePhase.WAITING_APPROVAL, LiveUpdatePhase.WAITING_QUESTION -> if (prompt != null) {
                LiveUpdateCardText(
                    title = prompt.headline,
                    text = prompt.body?.lineSequence()?.firstOrNull { it.isNotBlank() } ?: entry.title,
                    expandedText = listOfNotNull(prompt.body, "任务：${entry.title}").joinToString("\n"),
                )
            } else {
                null
            }
            LiveUpdatePhase.COMPLETED, LiveUpdatePhase.ERROR -> null
        }
    }

    private fun running(entry: LiveUpdateSessionEntry): LiveUpdateCardText? {
        val todo = entry.detail?.takeIf { entry.hasTodoProgress }
        val doing = entry.activity?.description
        val headline = todo ?: doing ?: return null
        val body = if (todo != null && doing != null) doing else entry.title
        return LiveUpdateCardText(
            title = headline,
            text = body,
            expandedText = listOfNotNull(doing?.takeIf { todo != null }, "任务：${entry.title}").joinToString("\n"),
        )
    }

    private fun locked(entry: LiveUpdateSessionEntry, otherActiveCount: Int): LiveUpdateCardText {
        val agent = entry.agentName?.takeIf { it.isNotBlank() } ?: "Agent"
        val status = when (entry.phase) {
            LiveUpdatePhase.RUNNING -> "运行中"
            LiveUpdatePhase.WAITING_APPROVAL -> (entry.prompt?.kind ?: LiveUpdatePromptKind.APPROVAL).lockedLabel
            LiveUpdatePhase.WAITING_QUESTION -> LiveUpdatePromptKind.QUESTION.lockedLabel
            LiveUpdatePhase.COMPLETED -> "已完成"
            LiveUpdatePhase.ERROR -> "遇到异常"
        }
        val others = if (otherActiveCount > 0) " · 另有 $otherActiveCount 个任务" else ""
        return LiveUpdateCardText(title = "$agent · ${entry.deviceName}", text = status + others)
    }
}

/**
 * Status-bar capsule of a promoted Live Update (Android 16 status chip, ColorOS 16 流体云): a short
 * phase label and its colour. Colours match the iOS Live Activity (amber waiting, green done, red
 * error); running uses the system default.
 */
data class LiveUpdateCapsule(
    /** `setShortCriticalText`, a few glyphs. */
    val shortText: String,
    /** Text colour (ARGB), or `null` for the system default. */
    val accentArgb: Int?,
    /** Spoken description; never contains conversation details. */
    val accessibilityLabel: String,
    val cardTemplate: ColorOsCardTemplate,
) {
    companion object {
        const val AMBER_ARGB: Int = 0xFFFBBF24.toInt()
        const val GREEN_ARGB: Int = 0xFF4ADE80.toInt()
        const val RED_ARGB: Int = 0xFFF87171.toInt()

        /**
         * Capsule for [entry], the session shown in the capsule, with [state] for the counts:
         * `2 待处理` when two or more sessions wait, `3 任务` when several run and none wait.
         */
        fun from(entry: LiveUpdateSessionEntry, state: LiveUpdateMultiState? = null): LiveUpdateCapsule {
            val total = state?.totalActiveCount ?: 1
            val waiting = state?.trackedSessions?.count { it.phase.isAttentionNeeded } ?: 0
            val template = if (entry.hasTodoProgress) ColorOsCardTemplate.PROGRESS else ColorOsCardTemplate.STANDARD
            if (waiting >= 2) {
                return LiveUpdateCapsule("$waiting 待处理", AMBER_ARGB, "Agents Anywhere，$waiting 个任务等待处理", template)
            }
            return when (entry.phase) {
                LiveUpdatePhase.WAITING_APPROVAL -> {
                    val plan = entry.prompt?.kind == LiveUpdatePromptKind.PLAN
                    LiveUpdateCapsule(
                        shortText = if (plan) LiveUpdatePromptKind.PLAN.capsuleText else "待审批",
                        accentArgb = AMBER_ARGB,
                        accessibilityLabel = if (plan) "Agents Anywhere，等待审阅计划" else "Agents Anywhere，等待审批",
                        cardTemplate = template,
                    )
                }
                LiveUpdatePhase.WAITING_QUESTION ->
                    LiveUpdateCapsule("有提问", AMBER_ARGB, "Agents Anywhere，Agent 有提问", template)
                LiveUpdatePhase.COMPLETED -> LiveUpdateCapsule("已完成", GREEN_ARGB, "Agents Anywhere，已完成", template)
                LiveUpdatePhase.ERROR -> LiveUpdateCapsule("出错", RED_ARGB, "Agents Anywhere，遇到异常", template)
                LiveUpdatePhase.RUNNING -> when {
                    entry.hasTodoProgress -> {
                        val progress = "${entry.todoDone}/${entry.todoTotal}"
                        LiveUpdateCapsule(progress, null, "Agents Anywhere，正在运行，待办 $progress", template)
                    }
                    total > 1 -> LiveUpdateCapsule("$total 任务", null, "Agents Anywhere，$total 个任务正在运行", template)
                    else -> {
                        val doing = entry.activity?.capsuleText
                        LiveUpdateCapsule(
                            shortText = doing ?: "运行中",
                            accentArgb = null,
                            accessibilityLabel = if (doing != null) "Agents Anywhere，正在运行，$doing" else "Agents Anywhere，正在运行",
                            cardTemplate = template,
                        )
                    }
                }
            }
        }
    }
}

/** Card templates understood by ColorOS 16 SystemUI for notification-sourced Fluid Cloud cards. */
enum class ColorOsCardTemplate(val wire: String) {
    STANDARD("STANDARD_STYLE"),
    PROGRESS("PROGRESS_STYLE"),
}

/**
 * Private, undocumented ColorOS 16 notification extras read by SystemUI's Fluid Cloud pipeline
 * (observed on ColorOS 16.0.3). Other systems ignore them; ColorOS may change them at any time,
 * so they are optional decoration only.
 */
object ColorOsFluidCloudExtras {
    /** `Icon`: full-colour icon for the capsule and card (instead of the monochrome small icon). */
    const val KEY_SMALL_ICON = "oplus_small_icon"

    /** `int` ARGB: colour of the capsule's short text. */
    const val KEY_SHORT_TEXT_COLOR = "oplus.shortCriticalTextColor"

    /** `String`: JSON selecting capsule and card templates. */
    const val KEY_CUSTOM_UI = "oplusLiveAlertCustomUi"

    /**
     * App-chosen extras key holding `ArrayList<Notification.Action>` for the card's trailing
     * button, referenced from the JSON's `card.endActionBtns`. ColorOS draws only the first one.
     */
    const val KEY_CARD_BUTTONS = "aa_card_buttons"

    fun customUiJson(capsule: LiveUpdateCapsule, hasCardButton: Boolean = false): String = buildJsonObject {
        put("version", 1)
        putJsonObject("capsule") {
            put("template", "NORMAL_STYLE")
            put("contentDescription", capsule.accessibilityLabel)
        }
        putJsonObject("card") {
            put("template", capsule.cardTemplate.wire)
            if (hasCardButton) put("endActionBtns", KEY_CARD_BUTTONS)
        }
    }.toString()
}
