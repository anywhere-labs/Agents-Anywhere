package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.asArr
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.double
import dev.agentsanywhere.v3.core.int
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.net.URI

/**
 * Pure JVM interaction partitioning (Plan A thumb-arc ergonomics), tool-context extraction,
 * multi-step form reducer (preventing penultimate-step premature submit), and Todo checklist
 * progress logic (hiding Todo pill once all steps are completed).
 *
 * 1:1 Kotlin port of iOS `InteractionDockLogic.swift`.
 */

object InteractionPermissionInference {
    /**
     * Maps an action id/tone to `allow_once` / `allow_always` / `reject_once` / `reject_always`.
     * Accepts both standard ids (`allow_once`, `allow_always`, `reject_once`) and the legacy short
     * connector ids (`once`, `always`, `reject`): a bare `always` without a decline root is still
     * allow-always, and a bare `once` falls through to `allow_once`.
     */
    fun inferKind(id: String, tone: String?): String {
        val lower = id.lowercase()
        val isAlways = "always" in lower
        val isDecline = "deny" in lower || "decline" in lower || "reject" in lower || "cancel" in lower
        return when {
            isAlways && isDecline -> "reject_always"
            isAlways -> "allow_always"
            tone == "danger" || isDecline -> "reject_once"
            else -> "allow_once"
        }
    }

    fun isDecline(id: String, tone: String?): Boolean = inferKind(id, tone).startsWith("reject")
}

data class InteractionPlanAPartition(
    val formAction: AapInteractionAction? = null,
    val formSecondaryButtons: List<AapInteractionAction> = emptyList(),
    val openUrlActions: List<AapInteractionAction> = emptyList(),
    val textInputActions: List<AapInteractionAction> = emptyList(),
    /** Secondary options rendered in a compact soft list above the primary thumb pair. */
    val secondaryButtons: List<AapInteractionAction> = emptyList(),
    /** Bottom-left thumb button (decline / cancel / secondary option). */
    val bottomLeadingButton: AapInteractionAction? = null,
    /** Bottom-right prominent affirmative CTA under the thumb. */
    val bottomTrailingPrimary: AapInteractionAction? = null,
) {
    companion object {
        fun partition(actions: List<AapInteractionAction>): InteractionPlanAPartition {
            actions.firstOrNull { it.kind == "form" }?.let { form ->
                return InteractionPlanAPartition(
                    formAction = form,
                    formSecondaryButtons = actions.filter { it.kind == "button" },
                )
            }
            val openUrls = actions.filter { it.kind == "open_url" }
            val textInputs = actions.filter { it.kind == "text_input" }
            val buttons = actions.filter { it.kind == "button" }

            if (openUrls.isNotEmpty()) {
                val decline = buttons.firstOrNull { InteractionPermissionInference.isDecline(it.id, it.tone) }
                val others = buttons.filter { it.id != decline?.id }
                return InteractionPlanAPartition(
                    openUrlActions = openUrls,
                    textInputActions = textInputs,
                    secondaryButtons = others,
                    bottomLeadingButton = decline,
                )
            }
            if (buttons.isEmpty()) {
                return InteractionPlanAPartition(textInputActions = textInputs)
            }

            val primaryAffirmative = buttons.firstOrNull { it.tone in setOf("accent", "primary", "success") }
                ?: buttons.firstOrNull { InteractionPermissionInference.inferKind(it.id, it.tone) == "allow_once" }
                ?: buttons.firstOrNull { !InteractionPermissionInference.isDecline(it.id, it.tone) }

            val primaryDecline = buttons.firstOrNull {
                it.id != primaryAffirmative?.id && InteractionPermissionInference.inferKind(it.id, it.tone) == "reject_once"
            } ?: buttons.firstOrNull {
                it.id != primaryAffirmative?.id && InteractionPermissionInference.isDecline(it.id, it.tone)
            }

            var bottomLeading = primaryDecline
            var bottomTrailing = primaryAffirmative

            if (buttons.size == 2) {
                if (bottomTrailing == null) {
                    bottomTrailing = buttons[0]
                    bottomLeading = buttons[1]
                } else if (bottomLeading == null) {
                    bottomLeading = buttons.firstOrNull { it.id != bottomTrailing.id }
                }
            } else if (buttons.size == 1 && bottomTrailing == null && bottomLeading != null) {
                bottomTrailing = bottomLeading
                bottomLeading = null
            }

            val pinnedIds = setOfNotNull(bottomLeading?.id, bottomTrailing?.id)
            val secondary = buttons.filterNot { it.id in pinnedIds }
            return InteractionPlanAPartition(
                textInputActions = textInputs,
                secondaryButtons = secondary,
                bottomLeadingButton = bottomLeading,
                bottomTrailingPrimary = bottomTrailing,
            )
        }
    }
}

data class InteractionToolContext(
    val toolKind: String = "other",
    val toolTitle: String? = null,
    val command: String? = null,
    val cwd: String? = null,
    val argumentsPreview: String? = null,
) {
    companion object {
        val EMPTY = InteractionToolContext()
        private val winHomeRegex = Regex("""^[A-Za-z]:/Users/[^/]+""")

        fun extract(toolItem: JsonElement?, interactionTitle: String): InteractionToolContext {
            val obj = toolItem.asObj ?: return EMPTY
            val rawKind = (obj["kind"].str ?: "other").lowercase()
            val toolTitle = obj["title"].str
            val input = obj["input"]
            val isExec = rawKind in setOf("execute", "bash", "shell", "command")
            val command = if (isExec) extractCommand(input) else extractCommandIfExplicit(input)
            val cwd = extractCwd(input)?.let(::abbreviateHomePath)
            val hasDiffs = !obj["diffs"].asArr.isNullOrEmpty()
            val argsPreview = if (command == null && !hasDiffs && input != null) {
                formatArgumentsPreview(input, interactionTitle)
            } else {
                null
            }
            return InteractionToolContext(
                toolKind = if (isExec) "execute" else rawKind,
                toolTitle = toolTitle,
                command = command,
                cwd = cwd,
                argumentsPreview = argsPreview,
            )
        }

        fun indexToolItems(snapshot: JsonElement?): Map<String, JsonElement> {
            val out = LinkedHashMap<String, JsonElement>()
            val turns = snapshot.asObj?.get("turns").asArr ?: return out
            for (turn in turns) {
                val items = turn.asObj?.get("items").asArr ?: continue
                for (item in items) {
                    val obj = item.asObj ?: continue
                    if (obj["type"].str == "tool") {
                        val id = obj["id"].str
                        if (!id.isNullOrEmpty()) out[id] = item
                    }
                }
            }
            return out
        }

        fun abbreviateHomePath(raw: String): String {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return trimmed
            if (trimmed.startsWith("/Users/") || trimmed.startsWith("/home/")) {
                val comps = trimmed.split('/').filter { it.isNotEmpty() }
                if (comps.size >= 2) {
                    val tail = comps.drop(2).joinToString("/")
                    return if (tail.isEmpty()) "~" else "~/$tail"
                }
            }
            val norm = trimmed.replace('\\', '/')
            val m = winHomeRegex.find(norm)
            if (m != null) {
                val suffix = norm.substring(m.range.last + 1)
                return if (suffix.isEmpty()) "~" else "~$suffix"
            }
            return trimmed
        }

        private fun extractCommand(input: JsonElement?): String? {
            if (input == null) return null
            input.str?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            val obj = input.asObj ?: return null
            for (key in listOf("command", "cmd", "script", "shell_command", "CommandLine")) {
                obj[key].str?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
                val arr = obj[key].asArr?.mapNotNull { it.str }
                if (!arr.isNullOrEmpty()) return arr.joinToString(" ")
            }
            return null
        }

        private fun extractCommandIfExplicit(input: JsonElement?): String? {
            val obj = input.asObj ?: return null
            for (key in listOf("command", "cmd", "CommandLine")) {
                obj[key].str?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            }
            return null
        }

        private fun extractCwd(input: JsonElement?): String? {
            val obj = input.asObj ?: return null
            for (key in listOf("cwd", "workdir", "working_directory", "Cwd", "directory")) {
                obj[key].str?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            }
            return null
        }

        private fun formatArgumentsPreview(input: JsonElement, skipIfSameAs: String): String? {
            input.str?.trim()?.takeIf { it.isNotEmpty() }?.let { s ->
                return if (s == skipIfSameAs) null else s.take(4_000)
            }
            val obj = input.asObj ?: return null
            if (obj.isEmpty()) return null
            val rendered = AAJson.encodeToString(JsonObject.serializer(), obj).trim()
            return if (rendered.isEmpty() || rendered == "{}") null else rendered.take(4_000)
        }
    }
}

object InteractionUrlFormatter {
    fun displayLabel(rawUrl: String): String {
        val uri = runCatching { URI(rawUrl) }.getOrNull()
        val host = uri?.host?.takeIf { it.isNotEmpty() } ?: return rawUrl
        val path = uri.path.orEmpty()
        if (path.isEmpty() || path == "/") return host
        val combined = "$host$path"
        return if (combined.length > 44) combined.take(43) + "…" else combined
    }
}

sealed interface FormSubmitOutcome {
    data class Submitted(val payload: JsonObject) : FormSubmitOutcome
    data class MissingRequired(val stepIndex: Int, val fieldLabel: String) : FormSubmitOutcome
    data object NotOnLastStep : FormSubmitOutcome
}

data class InteractionFormState(
    val fields: List<AapFormField>,
    val currentStep: Int = 0,
    val singleValues: Map<String, String> = defaultSingleValues(fields),
    val multiValues: Map<String, Set<String>> = defaultMultiValues(fields),
    val textValues: Map<String, String> = defaultTextValues(fields),
    val customInputs: Map<String, String> = emptyMap(),
) {
    val isMultiStep: Boolean get() = fields.size > 1
    val isFirstStep: Boolean get() = currentStep <= 0
    val isLastStep: Boolean get() = fields.isEmpty() || currentStep >= fields.lastIndex
    val activeField: AapFormField? get() = fields.getOrNull(currentStep.coerceIn(0, maxOf(0, fields.lastIndex)))

    fun isFieldAnswered(field: AapFormField): Boolean = when (field.input.type) {
        "multi_select" -> {
            val picked = multiValues[field.id].orEmpty()
            val custom = customInputs[field.id]?.trim().orEmpty()
            picked.isNotEmpty() || (field.input.allowCustom == true && custom.isNotEmpty())
        }
        "single_select" -> {
            val picked = singleValues[field.id].orEmpty()
            if (picked == CUSTOM_SENTINEL) customInputs[field.id]?.trim()?.isNotEmpty() == true
            else picked.isNotEmpty()
        }
        else -> textValues[field.id]?.trim()?.isNotEmpty() == true
    }

    fun jumpToStep(index: Int): InteractionFormState =
        if (fields.isEmpty()) this else copy(currentStep = index.coerceIn(0, fields.lastIndex))

    /** Advances only from [expectedStep] — prevents double-advance or accidental submission. */
    fun advanceStep(expectedStep: Int): InteractionFormState =
        if (expectedStep == currentStep && currentStep < fields.lastIndex) copy(currentStep = currentStep + 1) else this

    fun previousStep(expectedStep: Int): InteractionFormState =
        if (expectedStep == currentStep && currentStep > 0) copy(currentStep = currentStep - 1) else this

    fun validateAndBuildPayload(expectedStep: Int): Pair<InteractionFormState, FormSubmitOutcome> {
        if (fields.isNotEmpty() && !(expectedStep == currentStep && expectedStep == fields.lastIndex)) {
            return this to FormSubmitOutcome.NotOnLastStep
        }
        val payload = LinkedHashMap<String, JsonElement>()
        for ((idx, field) in fields.withIndex()) {
            val required = field.required == true
            when (field.input.type) {
                "multi_select" -> {
                    val list = multiValues[field.id].orEmpty().sorted().toMutableList()
                    val extra = customInputs[field.id]?.trim().orEmpty()
                    if (field.input.allowCustom == true && extra.isNotEmpty()) list.add(extra)
                    if (required && list.isEmpty()) {
                        return copy(currentStep = idx) to FormSubmitOutcome.MissingRequired(idx, field.label)
                    }
                    payload[field.id] = JsonArray(list.map(::JsonPrimitive))
                }
                "single_select" -> {
                    val picked = singleValues[field.id].orEmpty()
                    val resolved = if (picked == CUSTOM_SENTINEL) customInputs[field.id]?.trim().orEmpty() else picked
                    if (required && resolved.isEmpty()) {
                        return copy(currentStep = idx) to FormSubmitOutcome.MissingRequired(idx, field.label)
                    }
                    payload[field.id] = JsonPrimitive(resolved)
                }
                else -> {
                    val value = textValues[field.id]?.trim().orEmpty()
                    if (required && value.isEmpty()) {
                        return copy(currentStep = idx) to FormSubmitOutcome.MissingRequired(idx, field.label)
                    }
                    payload[field.id] = JsonPrimitive(value)
                }
            }
        }
        return this to FormSubmitOutcome.Submitted(JsonObject(payload))
    }

    companion object {
        const val CUSTOM_SENTINEL = "__custom__"

        private fun defaultSingleValues(fields: List<AapFormField>): Map<String, String> = buildMap {
            for (f in fields) {
                if (f.input.type == "single_select") {
                    f.input.options?.firstOrNull()?.let { put(f.id, it.value) }
                }
            }
        }

        private fun defaultMultiValues(fields: List<AapFormField>): Map<String, Set<String>> = buildMap {
            for (f in fields) {
                if (f.input.type == "multi_select") put(f.id, emptySet())
            }
        }

        private fun defaultTextValues(fields: List<AapFormField>): Map<String, String> = buildMap {
            for (f in fields) {
                if (f.input.type !in setOf("single_select", "multi_select")) {
                    f.input.defaultValue?.takeIf { it.isNotEmpty() }?.let { put(f.id, it) }
                }
            }
        }
    }
}

// ── Checklist / Todo Slot Progress Logic ──

data class AapChecklistProgress(
    val done: Int,
    val total: Int,
    val hasInProgress: Boolean,
    val hasFailed: Boolean,
    val activeText: String? = null,
) {
    val fraction: Double get() = if (total <= 0) 0.0 else (done.toDouble() / total.toDouble()).coerceIn(0.0, 1.0)
}

object AapChecklistLogic {
    fun selectPrimarySlot(slots: List<AapSlotSummary>): AapSlotSummary? {
        val checklists = slots.filter { it.kind == "checklist" }
        if (checklists.isEmpty()) return null
        return checklists.firstOrNull { it.id == "todos" }
            ?: checklists.maxByOrNull { it.updatedAt }
    }

    fun parseEntries(rawSlotSnapshot: JsonElement): List<AapChecklistEntry>? {
        val snap = rawSlotSnapshot.asObj?.get("snapshot").asObj ?: rawSlotSnapshot.asObj ?: return null
        if (snap["kind"].str != "checklist") return null
        val arr = snap["entries"].asArr ?: return null
        return arr.mapIndexedNotNull { idx, elem ->
            val obj = elem.asObj ?: return@mapIndexedNotNull null
            val text = obj["text"].str ?: return@mapIndexedNotNull null
            AapChecklistEntry(
                id = obj["id"].str ?: "todo_$idx",
                text = text,
                status = obj["status"].str ?: "pending",
            )
        }
    }

    fun readProgress(slot: AapSlotSummary, entries: List<AapChecklistEntry>? = null): AapChecklistProgress {
        if (entries != null) {
            val done = entries.count { it.status == "completed" }
            val active = entries.firstOrNull { it.status == "in_progress" }?.text
            val hasFailed = entries.any { it.status == "failed" }
            return AapChecklistProgress(done, entries.size, active != null, hasFailed, active)
        }
        val ext = slot.ext.orEmpty()
        val extDone = ext["aap/checklist_done"].int ?: ext["aap/checklist_done"].double?.toInt()
        val extTotal = ext["aap/checklist_total"].int ?: ext["aap/checklist_total"].double?.toInt()
        val extActive = ext["aap/checklist_active"].str
        val extFailed = (ext["aap/checklist_failed"].bool == true) || slot.status == "failed"
        if (extDone != null && extTotal != null) {
            return AapChecklistProgress(
                done = extDone,
                total = extTotal,
                hasInProgress = !extActive.isNullOrEmpty() || (slot.status == "running" && extDone < extTotal),
                hasFailed = extFailed,
                activeText = extActive,
            )
        }
        slot.summary?.trim()?.split('/', limit = 2)?.takeIf { it.size == 2 }?.let { parts ->
            val d = parts[0].trim().toIntOrNull()
            val t = parts[1].trim().toIntOrNull()
            if (d != null && t != null) {
                return AapChecklistProgress(d, t, slot.status == "running" && d < t, extFailed)
            }
        }
        return AapChecklistProgress(0, 0, slot.status == "running", extFailed)
    }

    fun isAllCompleted(progress: AapChecklistProgress, entries: List<AapChecklistEntry>? = null): Boolean {
        if (progress.hasFailed || progress.hasInProgress || progress.total <= 0) return false
        if (progress.done >= progress.total) return true
        return !entries.isNullOrEmpty() && entries.all { it.status == "completed" || it.status == "skipped" }
    }

    /** Hides Todo pill when session is not running OR when all checklist steps are already complete. */
    fun shouldDisplayPill(
        sessionRunning: Boolean,
        slot: AapSlotSummary?,
        progress: AapChecklistProgress?,
        entries: List<AapChecklistEntry>? = null,
    ): Boolean {
        if (!sessionRunning || slot == null || progress == null) return false
        if (isAllCompleted(progress, entries)) return false
        return progress.total > 0 || slot.status == "running"
    }
}
