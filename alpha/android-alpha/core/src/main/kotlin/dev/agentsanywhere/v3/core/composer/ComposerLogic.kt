package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.asArr
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement

/**
 * Pure JVM logic for the v3 Composer:
 * - Width-adaptive ready placeholder tiers (1:1 with iOS `ComposerPlaceholderPolicy`)
 * - Session read-only access classification (1:1 with iOS `ConversationModel.isSessionReadOnly`)
 * - Selection partitioning (model / thought / permission mode / overflow) & clean model names
 * - Responsive chip layout solver (fold Permission icon before folding Model)
 * - `/` slash command matcher + `@` file mention token extraction
 * - Queued message recall back into composer preserving both text and attachments (`6a2e873cd`)
 * - Markdown & pretty-JSON session context export
 */

object ComposerPlaceholderPolicy {
    const val TIER_1 = "@ 添加上下文，/调用技能与指令"
    const val TIER_2 = "@ 添加上下文，/调用指令"
    const val TIER_3 = "@ 上下文，/指令"
    const val DEFAULT_FALLBACK = "发消息…"

    /**
     * Width-adaptive placeholder candidates when the composer is ready for input,
     * ordered from fullest to shortest so narrow phones, collapsed pills, and larger
     * font scales step down cleanly without awkwardly clipping mid-phrase.
     */
    fun readyCandidates(agentLabel: String?): List<String> {
        val trimmed = agentLabel?.trim().orEmpty()
        val shortest = if (trimmed.isEmpty()) DEFAULT_FALLBACK else "$trimmed…"
        return listOf(TIER_1, TIER_2, TIER_3, shortest)
    }

    /**
     * Picks the first candidate whose single-line measured width fits within [availableWidthPx].
     * Falls back to the shortest candidate (rendered with ellipsis if even Tier 4 overflows).
     */
    fun selectFitting(
        candidates: List<String>,
        availableWidthPx: Float,
        measureWidthPx: (String) -> Float,
    ): String = selectFittingIndexed(candidates, availableWidthPx) { idx ->
        measureWidthPx(candidates[idx])
    }

    /**
     * Indexed variant so Compose can reuse a pre-measured `FloatArray` across layout/animation
     * frames with zero `TextMeasurer` invocations per frame.
     */
    fun selectFittingIndexed(
        candidates: List<String>,
        availableWidthPx: Float,
        measureWidthPxAt: (Int) -> Float,
    ): String {
        if (candidates.isEmpty()) return DEFAULT_FALLBACK
        if (candidates.size == 1 || availableWidthPx <= 0f) return candidates.last()
        for (i in 0 until candidates.lastIndex) {
            if (measureWidthPxAt(i) <= availableWidthPx) return candidates[i]
        }
        return candidates.last()
    }
}

object ComposerSessionAccess {
    /**
     * 1:1 with iOS `ConversationModel.isSessionReadOnly` and Web v3 `session-lock.ts`:
     * Running (`turn_running`) and pending approvals (`waiting_interaction`) are NOT read-only states.
     * A session is read-only only when `send` is unsupported, locked by another writer, or unavailable
     * for a non-transient reason.
     */
    fun isSessionReadOnly(
        session: AapSession?,
        isRunning: Boolean,
        isWaitingInteraction: Boolean,
        canQueue: Boolean,
        canSteer: Boolean,
    ): Boolean {
        val current = session ?: return false
        val sendCap = current.capabilities["send"] ?: return false
        if (sendCap.supported && !sendCap.available && sendCap.reason == "locked_by_other_writer") {
            return true
        }
        if (!sendCap.supported) return true
        if (sendCap.isAvailable) return false
        if (sendCap.reason == "waiting_interaction" || isWaitingInteraction) return false
        if (sendCap.reason == "turn_running" || (isRunning && (canQueue || canSteer))) return false
        return true
    }

    /**
     * 1:1 with iOS `ConversationModel.canInteract`:
     * Answering an interaction uses `sessions.interact`, never `sessions.send` (which is unavailable
     * while a blocking interaction is pending). AAP v0.1 `SessionCapabilities` does NOT define a
     * standard `"interact"` key, so a missing key defaults to interactive unless offline, untrusted,
     * or locked by another writer.
     */
    fun canInteract(
        session: AapSession?,
        isOffline: Boolean,
        isDeviceDowngraded: Boolean = false,
        isUnpairedEncrypted: Boolean = false,
    ): Boolean {
        if (isOffline || isDeviceDowngraded || isUnpairedEncrypted) return false
        val sendCap = session?.capabilities?.get("send")
        if (sendCap != null && sendCap.supported && !sendCap.available && sendCap.reason == "locked_by_other_writer") {
            return false
        }
        val interactCap = session?.capabilities?.get("interact")
        if (interactCap != null) {
            if (!interactCap.supported) return false
            if (!interactCap.available && interactCap.reason == "locked_by_other_writer") return false
        }
        return true
    }

    /**
     * 1:1 with iOS `ConversationModel.canEditSelections`:
     * Checks device connectivity/trust, read-only status, and optional `set_selections` capability.
     */
    fun canEditSelections(
        session: AapSession?,
        isOffline: Boolean,
        isDeviceDowngraded: Boolean = false,
        isUnpairedEncrypted: Boolean = false,
        isSessionReadOnly: Boolean = false,
    ): Boolean {
        if (isOffline || isDeviceDowngraded || isUnpairedEncrypted || isSessionReadOnly) return false
        val cap = session?.capabilities?.get("set_selections") ?: return true
        return cap.supported && cap.available
    }
}

enum class ComposerModeLevel(val symbolName: String, val isElevatedWarning: Boolean = false) {
    READ("Eye"),
    PLAN("FileText"),
    ASK("Lock"),
    AUTO("ShieldCheck"),
    ALL("ShieldAlert", isElevatedWarning = true);

    companion object {
        private val allRegex = Regex("""bypass|full|yolo|danger|never|turbo""", RegexOption.IGNORE_CASE)
        private val requestReviewRegex = Regex("""request[-_]?review""", RegexOption.IGNORE_CASE)
        private val planRegex = Regex("""plan""", RegexOption.IGNORE_CASE)
        private val readRegex = Regex("""read|review""", RegexOption.IGNORE_CASE)
        private val autoRegex = Regex("""accept|auto|edit|write|agent""", RegexOption.IGNORE_CASE)
        private val neutralAutoRegex = Regex("""accept|auto|edit|write|agent|bypass""", RegexOption.IGNORE_CASE)

        /** 1:1 port of `modeLevel(value, tone)` in `web-v3/components/conversation/config-pickers.tsx`. */
        fun resolve(value: String, tone: String? = null): ComposerModeLevel {
            if (tone == "danger") return ALL
            if (tone == "warning") return if (allRegex.containsMatchIn(value)) ALL else AUTO
            if (requestReviewRegex.containsMatchIn(value)) return ASK
            if (planRegex.containsMatchIn(value)) return PLAN
            if (readRegex.containsMatchIn(value)) return READ
            if (tone == "default" || tone == "accent" || tone == "success") {
                return if (neutralAutoRegex.containsMatchIn(value)) AUTO else ASK
            }
            return when {
                allRegex.containsMatchIn(value) -> ALL
                autoRegex.containsMatchIn(value) -> AUTO
                else -> ASK
            }
        }

        /** 1:1 port of `isWarningModeChoice` in `web-v3/components/conversation/config-pickers.tsx`. */
        fun isElevatedWarning(
            value: String,
            choiceTone: String? = null,
            optionTone: String? = null,
            anyOptionHasTone: Boolean = false,
        ): Boolean {
            val tone = choiceTone ?: optionTone
            if (tone == "danger" || tone == "warning") return true
            if (tone == "default" || tone == "accent" || tone == "success") return false
            if (anyOptionHasTone) return false
            return resolve(value) == ALL
        }
    }
}

data class ComposerSelectionPartition(
    val all: List<AapSelection>,
    val model: AapSelection?,
    val thought: AapSelection?,
    val mode: AapSelection?,
    val rest: List<AapSelection>,
) {
    val hasModelSheetContent: Boolean get() = model != null || thought != null || rest.isNotEmpty()

    val activeModeLevel: ComposerModeLevel?
        get() = mode?.let {
            val opt = currentOption(it)
            ComposerModeLevel.resolve(currentStringValue(it), opt?.tone ?: it.tone)
        }

    val isModeWarning: Boolean
        get() = mode?.let { isModeWarning(it) } ?: false

    val navModelPillLabel: String?
        get() {
            val m = model ?: return null
            val optLabel = currentOption(m)?.label.orEmpty()
            if (optLabel.isNotEmpty()) return cleanModelName(optLabel)
            val raw = currentStringValue(m)
            return raw.takeIf { it.isNotEmpty() && it != "default" }?.let(::cleanModelName)
        }

    fun composerModelParts(
        agentLabel: String = "Agent",
        defaultModelLabel: String = "默认模型",
    ): Pair<String, String?>? {
        if (!hasModelSheetContent) return null
        val modelText = if (model != null) {
            val optLabel = currentOption(model)?.label.orEmpty()
            if (optLabel.isNotEmpty()) {
                cleanModelName(optLabel)
            } else {
                val raw = currentStringValue(model)
                if (raw.isEmpty() || raw == "default") defaultModelLabel else cleanModelName(raw)
            }
        } else {
            agentLabel
        }
        val thoughtText = thought?.let { t ->
            currentOption(t)?.takeIf { it.value != "default" && it.label.isNotEmpty() }?.label
        }
        return modelText to thoughtText
    }

    companion object {
        private val thoughtIdRegex = Regex("""^(effort|reasoning_effort|thought_level)$""")
        private val onRegex = Regex("""^(true|on|enabled?)$""", RegexOption.IGNORE_CASE)
        private val offRegex = Regex("""^(false|off|disabled?)$""", RegexOption.IGNORE_CASE)
        private val modelSuffixRegex = Regex("""\s*\((recommended|latest)\)\s*$""", RegexOption.IGNORE_CASE)
        private val modelRoutingGroupSuffixRegex = Regex("""\s*·\s*routing group\s*$""", RegexOption.IGNORE_CASE)
        private val modelWrapperPrefixRegexes = listOf(
            Regex("""^custom_provider:magpie/""", RegexOption.IGNORE_CASE),
            Regex("""^custom_provider:[^/]+/""", RegexOption.IGNORE_CASE),
            Regex("""^magpie/""", RegexOption.IGNORE_CASE),
            Regex("""^auto/""", RegexOption.IGNORE_CASE),
            Regex("""^group/""", RegexOption.IGNORE_CASE),
            Regex("""^aa-[a-z0-9._-]+/""", RegexOption.IGNORE_CASE),
            Regex("""^aa-[a-z0-9._-]+~""", RegexOption.IGNORE_CASE),
        )

        fun partition(selections: List<AapSelection>): ComposerSelectionPartition {
            val nonEmpty = selections.filter { sel ->
                if (sel.kind == "toggle") true
                else !sel.options.isNullOrEmpty() || currentStringValue(sel).isNotEmpty() || !sel.values.isNullOrEmpty()
            }
            val mode = nonEmpty.firstOrNull(::isPermissionSelection)
                ?: nonEmpty.firstOrNull { isModeSelection(it) && it.placement != "overflow" }
            val model = nonEmpty.firstOrNull { it.id != mode?.id && isModelSelection(it) }
            val thought = nonEmpty.firstOrNull { it.id != mode?.id && it.id != model?.id && isThoughtSelection(it) }
            val used = setOfNotNull(mode?.id, model?.id, thought?.id)
            val rawRest = nonEmpty.filterNot { it.id in used }
            val rest = rawRest.filterNot(::isBooleanToggle) + rawRest.filter(::isBooleanToggle)
            return ComposerSelectionPartition(nonEmpty, model, thought, mode, rest)
        }

        fun isPermissionSelection(sel: AapSelection): Boolean =
            sel.kind != "toggle" && (sel.role == "permission" || (sel.role.isEmpty() && sel.id == "permission"))

        fun isModeSelection(sel: AapSelection): Boolean =
            sel.kind != "toggle" && (sel.role == "mode" || sel.role == "permission" || (sel.role.isEmpty() && (sel.id == "mode" || sel.id == "permission")))

        fun isModelSelection(sel: AapSelection): Boolean =
            sel.role == "model" || (sel.role.isEmpty() && sel.id == "model")

        fun isThoughtSelection(sel: AapSelection): Boolean =
            sel.role in setOf("thought_level", "effort", "reasoning") ||
                (sel.role.isEmpty() && thoughtIdRegex.matches(sel.id))

        fun isBooleanToggle(sel: AapSelection): Boolean =
            sel.kind == "toggle" || switchPair(sel) != null

        fun switchPair(sel: AapSelection): Pair<String, String>? {
            val opts = sel.options ?: return null
            if (opts.size != 2) return null
            val onOpt = opts.firstOrNull { onRegex.matches(it.value) || onRegex.matches(it.label) }
            val offOpt = opts.firstOrNull { offRegex.matches(it.value) || offRegex.matches(it.label) }
            return if (onOpt != null && offOpt != null && onOpt.value != offOpt.value) onOpt.value to offOpt.value else null
        }

        fun currentStringValue(sel: AapSelection): String =
            sel.stringValue ?: sel.values?.firstOrNull().orEmpty()

        fun currentOption(sel: AapSelection): AapSelectionOption? {
            val cur = currentStringValue(sel)
            return sel.options?.firstOrNull { it.value == cur }
        }

        fun cleanModelName(raw: String): String {
            var cleaned = modelSuffixRegex.replace(raw, "").trim()
            if (cleaned.any { it.isWhitespace() }) {
                return modelRoutingGroupSuffixRegex.replace(cleaned, "").trim()
            }
            repeat(4) {
                var changed = false
                for (pattern in modelWrapperPrefixRegexes) {
                    val next = pattern.replace(cleaned, "")
                    if (next != cleaned) {
                        cleaned = next
                        changed = true
                    }
                }
                if (!changed) return cleaned.trim()
            }
            return cleaned.trim()
        }

        fun displayLabel(sel: AapSelection, emptyFallback: String? = null): String {
            val optLabel = currentOption(sel)?.label.orEmpty()
            if (optLabel.isNotEmpty()) return optLabel
            val raw = currentStringValue(sel)
            if (raw.isNotEmpty()) {
                if (raw == "default" && isModelSelection(sel)) {
                    return emptyFallback ?: "默认模型"
                }
                return raw
            }
            return emptyFallback ?: if (isModelSelection(sel)) "默认模型" else "—"
        }

        fun isModeWarning(sel: AapSelection): Boolean {
            val cur = currentStringValue(sel)
            val opt = currentOption(sel)
            val anyOptionHasTone = sel.options.orEmpty().any { it.tone != null }
            return ComposerModeLevel.isElevatedWarning(
                value = cur,
                choiceTone = opt?.tone,
                optionTone = sel.tone,
                anyOptionHasTone = anyOptionHasTone,
            )
        }

        fun groupedOptions(sel: AapSelection): List<Pair<String?, List<AapSelectionOption>>> {
            val out = mutableListOf<Pair<String?, MutableList<AapSelectionOption>>>()
            for (opt in sel.options.orEmpty()) {
                val last = out.lastOrNull()
                if (last != null && last.first == opt.group) {
                    last.second.add(opt)
                } else {
                    out.add(opt.group to mutableListOf(opt))
                }
            }
            return out
        }
    }
}

object ComposerSelectionDiff {
    fun withSelectionUpdates(
        selections: List<AapSelection>,
        picks: Map<String, AapSelectionUpdate>,
    ): List<AapSelection> = withPicks(selections, picks.mapValues { it.value.toJsonElement() })

    fun withPicks(selections: List<AapSelection>, picks: Map<String, JsonElement>): List<AapSelection> =
        selections.map { sel ->
            if (sel.disabled == true) return@map sel
            val picked = picks[sel.id] ?: return@map sel
            when (sel.kind) {
                "multi" -> {
                    val arr = picked.asArr ?: return@map sel
                    val allowed = sel.options.orEmpty().map { it.value }.toSet()
                    val filtered = arr.mapNotNull { it.str }.filter { it in allowed }
                    sel.copy(values = filtered, value = null)
                }
                "toggle" -> {
                    val b = picked.bool ?: when (picked.str) {
                        "true" -> true
                        "false" -> false
                        else -> null
                    }
                    if (b != null) sel.copy(value = JsonPrimitive(b)) else sel
                }
                else -> {
                    val s = picked.str
                    if (s != null && sel.options.orEmpty().any { it.value == s }) sel.copy(value = JsonPrimitive(s)) else sel
                }
            }
        }

    fun applyDraftPick(
        picks: Map<String, AapSelectionUpdate>,
        id: String,
        update: AapSelectionUpdate,
        selections: List<AapSelection>,
    ): Map<String, AapSelectionUpdate> {
        val next = LinkedHashMap(picks)
        next[id] = update
        val target = selections.firstOrNull { it.id == id }
        if (target != null && ComposerSelectionPartition.isModelSelection(target)) {
            for (sel in selections) {
                if (sel.id != id && ComposerSelectionPartition.isThoughtSelection(sel)) {
                    next.remove(sel.id)
                }
            }
        }
        return next
    }

    fun pruneDraftPicks(
        picks: Map<String, AapSelectionUpdate>,
        against: List<AapSelection>,
    ): Map<String, AapSelectionUpdate> {
        if (picks.isEmpty() || against.isEmpty()) return picks
        val byId = against.associateBy { it.id }
        val next = LinkedHashMap<String, AapSelectionUpdate>()
        for ((id, upd) in picks) {
            val sel = byId[id] ?: continue
            if (sel.disabled == true) continue
            when (sel.kind) {
                "multi" -> {
                    val vals = (upd as? AapSelectionUpdate.Multi)?.values ?: continue
                    val allowed = sel.options.orEmpty().map { it.value }.toSet()
                    val filtered = vals.filter { it in allowed }
                    next[id] = AapSelectionUpdate.Multi(filtered)
                }
                "toggle" -> {
                    if (upd is AapSelectionUpdate.Toggle) next[id] = upd
                }
                else -> {
                    val s = (upd as? AapSelectionUpdate.Text)?.value ?: continue
                    if (sel.options.orEmpty().any { it.value == s }) {
                        next[id] = upd
                    }
                }
            }
        }
        return next
    }

    fun changedPicks(
        baseline: List<AapSelection>,
        shown: List<AapSelection>,
        explicitPicks: Map<String, JsonElement>? = null,
    ): Map<String, JsonElement> {
        val out = LinkedHashMap<String, JsonElement>()
        for (sel in shown) {
            if (sel.disabled == true) continue
            val was = baseline.firstOrNull { it.id == sel.id }
            val explicit = explicitPicks?.containsKey(sel.id) == true
            when (sel.kind) {
                "multi" -> {
                    val prev = was?.let { it.values ?: it.stringValue?.let(::listOf) ?: emptyList() }
                    val next = sel.values ?: sel.stringValue?.let(::listOf) ?: emptyList()
                    if (explicit || prev == null || prev != next) {
                        out[sel.id] = JsonArray(next.map(::JsonPrimitive))
                    }
                }
                "toggle" -> {
                    val prev = was?.boolValue
                    val next = sel.boolValue ?: false
                    if (explicit || was == null || prev != next) {
                        out[sel.id] = JsonPrimitive(next)
                    }
                }
                else -> {
                    val prev = was?.let { ComposerSelectionPartition.currentStringValue(it) }
                    val next = ComposerSelectionPartition.currentStringValue(sel)
                    val isValidEmpty = next.isEmpty() && sel.options.orEmpty().any { it.value == "" }
                    if ((explicit || was == null || prev != next) && (next.isNotEmpty() || isValidEmpty)) {
                        out[sel.id] = JsonPrimitive(next)
                    }
                }
            }
        }
        return out
    }

    fun changedSelectionUpdates(
        baseline: List<AapSelection>,
        shown: List<AapSelection>,
        explicitPicks: Map<String, AapSelectionUpdate>? = null,
    ): Map<String, AapSelectionUpdate> {
        val explicitJson = explicitPicks?.mapValues { it.value.toJsonElement() }
        val diff = changedPicks(baseline, shown, explicitJson)
        val out = LinkedHashMap<String, AapSelectionUpdate>()
        for ((id, el) in diff) {
            val sel = shown.firstOrNull { it.id == id } ?: continue
            when (sel.kind) {
                "multi" -> el.asArr?.mapNotNull { it.str }?.let { out[id] = AapSelectionUpdate.Multi(it) }
                "toggle" -> el.bool?.let { out[id] = AapSelectionUpdate.Toggle(it) }
                else -> el.str?.let { out[id] = AapSelectionUpdate.Text(it) }
            }
        }
        return out
    }
}

data class ComposerChipLayoutResult(
    val compactModel: Boolean,
    val compactMode: Boolean,
)

object ComposerChipLayoutSolver {
    fun resolve(
        availableWidth: Double,
        hasModel: Boolean,
        modelFullWidth: Double,
        hasMode: Boolean,
        modeFullWidth: Double,
        iconWidth: Double = 32.0,
        alwaysCompactMode: Boolean = false,
    ): ComposerChipLayoutResult {
        if (availableWidth <= 0.0) {
            return ComposerChipLayoutResult(compactModel = false, compactMode = alwaysCompactMode && hasMode)
        }
        val mFull = if (hasModel) modelFullWidth else 0.0
        val pFull = if (hasMode) modeFullWidth else 0.0
        val pIcon = if (hasMode) minOf(iconWidth, if (pFull > 0.0) pFull else iconWidth) else 0.0

        if (!alwaysCompactMode && mFull + pFull <= availableWidth) {
            return ComposerChipLayoutResult(compactModel = false, compactMode = false)
        }
        if (hasMode && mFull + pIcon <= availableWidth) {
            return ComposerChipLayoutResult(compactModel = false, compactMode = true)
        }
        if (!hasMode && mFull <= availableWidth) {
            return ComposerChipLayoutResult(compactModel = false, compactMode = false)
        }
        return ComposerChipLayoutResult(compactModel = hasModel, compactMode = hasMode)
    }
}

data class ParsedSlashSubmission(
    val command: AapCommand,
    val args: String?,
)

/** A `/command` word right before the caret, anywhere in the message (aligned with Web `detectSlashTrigger`). */
data class ActiveSlashTrigger(
    /** Offset of `/` in the token text. */
    val start: Int,
    /** Caret offset. */
    val end: Int,
    /** Typed after `/`, possibly empty. */
    val query: String,
    /** Only whitespace comes before `/`: the message itself starts with this command. */
    val leading: Boolean,
)

/** Token text and caret after completing an inline `/command` in place. */
data class SlashCompletion(
    val text: String,
    val caret: Int,
)

object SlashCommandMatcher {
    private val activeRegex = Regex("""^/([A-Za-z][A-Za-z0-9_:.-]*)?$""")

    fun activeQuery(text: String): String? =
        if (text.startsWith("/") && activeRegex.matches(text)) text.drop(1) else null

    private val inlineQueryRegex = Regex("""^(?:[A-Za-z][A-Za-z0-9_:.-]*)?$""")
    private val nameCharRegex = Regex("""[A-Za-z0-9_:.-]""")

    /**
     * The `/command` word right before [caret] in an inline-token editor string, anywhere in the message, so several
     * commands or skills can be completed in one message (Claude Code style; 1:1 with Web `detectSlashTrigger`):
     * `/` must open a word (start of text, after whitespace or after a mention pill) and be followed by a
     * command-like name, never a path (`/Users/foo`), URL or `and/or`.
     */
    fun activeTrigger(tokenText: String, caret: Int): ActiveSlashTrigger? {
        val safeCaret = caret.coerceIn(0, tokenText.length)
        var i = safeCaret - 1
        while (i >= 0) {
            val ch = tokenText[i]
            if (ch == '/') {
                val prev = if (i > 0) tokenText[i - 1] else null
                if (prev != null && !prev.isWhitespace() && prev != ComposerMentions.MENTION_TOKEN) return null
                val query = tokenText.substring(i + 1, safeCaret)
                if (query.length > 80 || !inlineQueryRegex.matches(query)) return null
                return ActiveSlashTrigger(
                    start = i,
                    end = safeCaret,
                    query = query,
                    leading = tokenText.substring(0, i).isBlank(),
                )
            }
            if (ch.isWhitespace() || ch == ComposerMentions.MENTION_TOKEN) return null
            i -= 1
        }
        return null
    }

    /** Commands the agent reads as text (skills, prompt commands): the ones offered later in a message. */
    fun inlineCommands(commands: List<AapCommand>): List<AapCommand> = commands.filter { it.execution != "action" }

    /** Replace the trigger word (also name characters after the caret) with `/name ` and put the caret after it. */
    fun completeInline(tokenText: String, trigger: ActiveSlashTrigger, name: String): SlashCompletion {
        var wordEnd = trigger.end.coerceIn(0, tokenText.length)
        while (wordEnd < tokenText.length && nameCharRegex.matches(tokenText[wordEnd].toString())) wordEnd += 1
        val nextIsSpace = wordEnd < tokenText.length && tokenText[wordEnd].isWhitespace()
        val inserted = "/$name"
        val text = tokenText.substring(0, trigger.start) + inserted + (if (nextIsSpace) "" else " ") + tokenText.substring(wordEnd)
        return SlashCompletion(text = text, caret = trigger.start + inserted.length + 1)
    }

    fun filter(commands: List<AapCommand>, query: String): List<AapCommand> {
        val q = query.trim().lowercase()
        val enabled = commands.filter { it.disabled != true }
        if (q.isEmpty()) return enabled
        val prefixHits = enabled.filter { cmd ->
            cmd.name.lowercase().startsWith(q) || cmd.title?.lowercase()?.startsWith(q) == true
        }
        val prefixIds = prefixHits.map { it.id }.toSet()
        val containsHits = enabled.filter { cmd ->
            cmd.id !in prefixIds && (
                cmd.name.lowercase().contains(q) ||
                    cmd.title?.lowercase()?.contains(q) == true ||
                    cmd.description?.lowercase()?.contains(q) == true
                )
        }
        return prefixHits + containsHits
    }

    fun parseSubmission(text: String, commands: List<AapCommand>): ParsedSlashSubmission? {
        val trimmed = text.trim()
        if (!trimmed.startsWith("/")) return null
        val body = trimmed.drop(1)
        if (body.isEmpty()) return null
        val wsIdx = body.indexOfFirst { it.isWhitespace() }
        val namePart = if (wsIdx >= 0) body.substring(0, wsIdx) else body
        val argsPart = if (wsIdx >= 0) body.substring(wsIdx).trim().ifEmpty { null } else null
        val lower = namePart.lowercase()
        val matched = commands.firstOrNull {
            it.disabled != true && (it.name.lowercase() == lower || it.id.lowercase() == lower)
        } ?: return null
        return ParsedSlashSubmission(command = matched, args = argsPart)
    }
}

/** Extracts an active `@file` mention query right before the caret (aligned with `#1038` `@` mentions). */
data class ActiveMentionMatch(
    val startIndex: Int,
    val endIndex: Int,
    val query: String,
)

object FileMentionMatcher {
    fun activeMention(text: String, cursor: Int = text.length): ActiveMentionMatch? {
        val safeCursor = cursor.coerceIn(0, text.length)
        var i = safeCursor - 1
        while (i >= 0) {
            val ch = text[i]
            if (ch == '@') {
                val boundaryOk = i == 0 || text[i - 1].isWhitespace() || text[i - 1] in "([{"
                if (!boundaryOk) return null
                val query = text.substring(i + 1, safeCursor)
                if (query.any { it.isWhitespace() }) return null
                return ActiveMentionMatch(startIndex = i, endIndex = safeCursor, query = query)
            }
            if (ch.isWhitespace()) return null
            i -= 1
        }
        return null
    }
}

/** Lossless recall payload when pulling a queued message back into the native composer for editing (`6a2e873cd`). */
data class RecalledQueuedDraft(
    val text: String,
    val attachmentParts: List<AapContentPart>,
)

object QueuedMessageRecall {
    fun extractDraft(queued: AapQueuedMessage): RecalledQueuedDraft {
        val textChunks = mutableListOf<String>()
        val attachments = mutableListOf<AapContentPart>()
        queued.command?.let { cmd ->
            val line = if (!cmd.args.isNullOrBlank()) "/${cmd.name} ${cmd.args}" else "/${cmd.name}"
            textChunks.add(line)
        }
        for (part in queued.parts) {
            when (part.type) {
                "text" -> part.text?.takeIf { it.isNotEmpty() }?.let { textChunks.add(it) }
                "attachment", "file_ref", "snippet" -> attachments.add(part)
            }
        }
        return RecalledQueuedDraft(
            text = textChunks.joinToString("\n"),
            attachmentParts = attachments,
        )
    }

    fun previewText(queued: AapQueuedMessage): String {
        val raw = queued.parts.firstOrNull { it.type == "text" && !it.text.isNullOrBlank() }?.text?.trim()
        if (!raw.isNullOrEmpty()) {
            val readable = ComposerMentions.parseCompiledComposerPrompt(raw)?.displayText ?: raw
            val singleLine = readable.replace("\r\n", " ").replace("\n", " ").trim()
            if (singleLine.isNotEmpty()) return singleLine
        }
        queued.command?.let { return "/${it.name}" }
        val attCount = queued.parts.count { it.type == "attachment" || it.type == "file_ref" }
        return if (attCount > 0) "已附带 $attCount 个附件" else "排队消息"
    }

    fun copyableText(queued: AapQueuedMessage): String {
        val chunks = mutableListOf<String>()
        queued.command?.let { cmd ->
            val line = if (!cmd.args.isNullOrBlank()) "/${cmd.name} ${cmd.args}" else "/${cmd.name}"
            chunks.add(line)
        }
        for (part in queued.parts) {
            if (part.type == "text") {
                val t = part.text?.takeIf { it.isNotEmpty() } ?: continue
                chunks.add(ComposerMentions.parseCompiledComposerPrompt(t)?.displayText ?: t)
            }
        }
        return chunks.joinToString("\n")
    }

    fun attachmentCount(queued: AapQueuedMessage): Int =
        queued.parts.count { it.type == "attachment" || it.type == "file_ref" }
}

data class SessionExportArtifact(
    val fileName: String,
    val content: String,
    val estimatedTokens: Int,
    val turnCount: Int,
)

object SessionExportBuilder {
    private val unsafeFilenameRegex = Regex("""[\\/:*?"<>|\s]+""")

    fun safeFileStem(title: String?, sessionId: String): String {
        val base = title?.trim()?.ifEmpty { null } ?: sessionId
        val sanitized = unsafeFilenameRegex.replace(base, "_").take(64).trim('_')
        return sanitized.ifEmpty { "conversation" }
    }

    fun buildContextMarkdown(
        snapshot: JsonElement?,
        session: AapSession?,
        deviceName: String?,
        includeMetadata: Boolean = true,
        includeToolSummary: Boolean = true,
    ): SessionExportArtifact {
        val title = session?.title ?: snapshot.asObj?.get("session").asObj?.get("title").str ?: "对话上下文"
        val sessionId = session?.id ?: snapshot.asObj?.get("session").asObj?.get("id").str ?: "session"
        val agentName = session?.agent?.title ?: session?.agent?.id
        val cwd = session?.cwd ?: snapshot.asObj?.get("session").asObj?.get("cwd").str

        val lines = mutableListOf("# $title")
        if (includeMetadata) {
            lines.add("")
            if (!agentName.isNullOrEmpty()) lines.add("- Agent: `$agentName`")
            if (!deviceName.isNullOrEmpty()) lines.add("- 设备: $deviceName")
            if (!cwd.isNullOrEmpty()) lines.add("- 工作目录: `$cwd`")
            lines.add("- 对话 ID: `$sessionId`")
        }

        val turns = snapshot.asObj?.get("turns").asArr.orEmpty()
        var extractedTurns = 0
        for (turn in turns) {
            val items = turn.asObj?.get("items").asArr ?: continue
            val sections = mutableListOf<String>()
            for (item in items) {
                val obj = item.asObj ?: continue
                when (obj["kind"].str ?: obj["type"].str.orEmpty()) {
                    "user_message", "user" -> {
                        val txt = extractTextParts(obj)
                        if (txt.isNotEmpty()) sections.add("## User\n\n$txt")
                    }
                    "assistant_message", "assistant", "message" -> {
                        val role = obj["role"].str?.lowercase()
                        val heading = if (role == "user") "## User" else "## Assistant"
                        val txt = extractTextParts(obj)
                        if (txt.isNotEmpty()) sections.add("$heading\n\n$txt")
                    }
                    "tool_call", "tool" -> if (includeToolSummary) {
                        val name = obj["name"].str ?: obj["title"].str ?: "tool"
                        val status = obj["status"].str.orEmpty()
                        val summary = obj["summary"].str
                        val line = buildString {
                            append("> Tool `").append(name).append('`')
                            if (status.isNotEmpty()) append(" (").append(status).append(')')
                            if (!summary.isNullOrEmpty()) append(": ").append(summary)
                        }
                        sections.add(line)
                    }
                }
            }
            if (sections.isNotEmpty()) {
                extractedTurns += 1
                lines.add("")
                lines.addAll(sections)
            }
        }
        val markdown = lines.joinToString("\n") + "\n"
        val stem = safeFileStem(title, sessionId)
        return SessionExportArtifact(
            fileName = "$stem-context.md",
            content = markdown,
            estimatedTokens = maxOf(1, markdown.length / 4),
            turnCount = extractedTurns,
        )
    }

    fun buildPrettyJson(snapshot: JsonElement?, session: AapSession?): SessionExportArtifact? {
        val stem = safeFileStem(session?.title, session?.id ?: "session")
        val elem = snapshot ?: session?.let { AAJson.encodeToJsonElement(it) } ?: return null
        val text = AAJson.encodeToString(JsonElement.serializer(), elem)
        val turns = snapshot.asObj?.get("turns").asArr?.size ?: session?.turnCount ?: 0
        return SessionExportArtifact(
            fileName = "$stem.json",
            content = text,
            estimatedTokens = maxOf(1, text.length / 4),
            turnCount = turns,
        )
    }

    private fun extractTextParts(obj: Map<String, JsonElement>): String {
        obj["text"].str?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val parts = obj["parts"].asArr ?: obj["content"].asArr ?: return ""
        val chunks = mutableListOf<String>()
        for (part in parts) {
            val pObj = part.asObj ?: continue
            when (pObj["type"].str.orEmpty()) {
                "text" -> pObj["text"].str?.takeIf { it.isNotEmpty() }?.let(chunks::add)
                "file_ref" -> pObj["path"].str?.let { chunks.add("[File: $it]") }
                "attachment" -> (pObj["name"].str ?: pObj["path"].str)?.let { chunks.add("[Attachment: $it]") }
                else -> pObj["text"].str?.takeIf { it.isNotEmpty() }?.let(chunks::add)
            }
        }
        return chunks.joinToString("\n\n").trim()
    }
}
