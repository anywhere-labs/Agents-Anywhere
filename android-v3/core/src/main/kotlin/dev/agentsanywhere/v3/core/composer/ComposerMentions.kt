package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.AAJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/**
 * Structured inline `@` resource mentions for the conversation composer.
 * 1:1 Kotlin port of `web-v3/lib/workbench/composer-mentions.ts` (zero Android dependencies) so
 * trigger detection, structured draft codec, atomic inline token editing, and `compileComposerPrompt`
 * match Web / Desktop v3 byte-for-byte.
 */
enum class MentionKind(val wire: String) {
    SESSION("session"),
    PROJECT("project"),
    AGENT("agent"),
    DEVICE("device"),
    FILE("file");

    companion object {
        fun fromWire(raw: String?): MentionKind? = entries.firstOrNull { it.wire == raw }
    }
}

@Serializable
sealed interface ComposerMention {
    val kind: MentionKind
    val key: String
    val label: String
    val deviceId: String
    val deviceName: String
    val deviceColor: String?
    val deviceEncrypted: Boolean

    @Serializable
    @SerialName("session")
    data class Session(
        override val key: String,
        override val label: String,
        override val deviceId: String,
        override val deviceName: String,
        override val deviceColor: String? = null,
        override val deviceEncrypted: Boolean = false,
        val sessionId: String,
        val agent: String,
        val agentName: String,
        val cwd: String? = null,
    ) : ComposerMention {
        override val kind: MentionKind get() = MentionKind.SESSION
    }

    @Serializable
    @SerialName("project")
    data class Project(
        override val key: String,
        override val label: String,
        override val deviceId: String,
        override val deviceName: String,
        override val deviceColor: String? = null,
        override val deviceEncrypted: Boolean = false,
        val cwd: String,
    ) : ComposerMention {
        override val kind: MentionKind get() = MentionKind.PROJECT
    }

    @Serializable
    @SerialName("agent")
    data class Agent(
        override val key: String,
        override val label: String,
        override val deviceId: String,
        override val deviceName: String,
        override val deviceColor: String? = null,
        override val deviceEncrypted: Boolean = false,
        val agentId: String,
        val agentName: String,
    ) : ComposerMention {
        override val kind: MentionKind get() = MentionKind.AGENT
    }

    @Serializable
    @SerialName("device")
    data class Device(
        override val key: String,
        override val label: String,
        override val deviceId: String,
        override val deviceName: String,
        override val deviceColor: String? = null,
        override val deviceEncrypted: Boolean = false,
        val platform: String? = null,
        val presence: String? = null,
    ) : ComposerMention {
        override val kind: MentionKind get() = MentionKind.DEVICE
    }

    @Serializable
    @SerialName("file")
    data class File(
        override val key: String,
        override val label: String,
        override val deviceId: String,
        override val deviceName: String,
        override val deviceColor: String? = null,
        override val deviceEncrypted: Boolean = false,
        val path: String,
        val isDir: Boolean = false,
    ) : ComposerMention {
        override val kind: MentionKind get() = MentionKind.FILE
    }
}

sealed interface ComposerSegment {
    data class Text(val text: String) : ComposerSegment
    data class Mention(val mention: ComposerMention) : ComposerSegment
}

data class AtTriggerMatch(
    /** Offset of `@` inside the current text run (or full token text when using [detectAtTriggerInTokenText]). */
    val start: Int,
    /** End offset (caret offset). */
    val end: Int,
    /** Search query immediately after `@` (without `@`). */
    val query: String,
)

data class CompilePromptContext(
    val currentDeviceId: String? = null,
    val isOrchesAssistant: Boolean = false,
    val locale: String = "zh-CN",
)

data class TokenEditorState(
    val text: String,
    val mentions: List<ComposerMention>,
    val caret: Int = text.length,
)

object ComposerMentions {
    /** Single-character atomic sentinel placed inside `BasicTextField` text for each inline mention pill. */
    const val MENTION_TOKEN: Char = '\uFFFC'

    private const val DRAFT_ENVELOPE_PREFIX = """{"__aaComposerDraft":1,"""
    private val ASCII_EMAIL_LOCAL_CHAR = Regex("[A-Za-z0-9._%+-]")
    private val SAFE_SHELL_ARG = Regex("^[A-Za-z0-9._:/@-]+$")
    private val NO_SPACE_BEFORE = Regex("""^[\s,.;:!?)\]}>，。、；：！？）》】」』”’]""")
    private val NO_SPACE_AFTER = Regex("""[\s(\[<{，。、；：！？（《【「『“‘]$""")
    private val ASCII_ALNUM_END = Regex("[A-Za-z0-9`]$")
    private val ASCII_ALNUM_START = Regex("^[A-Za-z0-9`]")

    /** Merge adjacent text segments and drop empty text nodes. */
    fun normalizeSegments(segments: List<ComposerSegment>): List<ComposerSegment> {
        val out = ArrayList<ComposerSegment>(segments.size)
        for (seg in segments) {
            when (seg) {
                is ComposerSegment.Text -> {
                    if (seg.text.isEmpty()) continue
                    val prev = out.lastOrNull()
                    if (prev is ComposerSegment.Text) {
                        out[out.lastIndex] = ComposerSegment.Text(prev.text + seg.text)
                    } else {
                        out.add(seg)
                    }
                }
                is ComposerSegment.Mention -> out.add(seg)
            }
        }
        return out
    }

    fun hasMentions(segments: List<ComposerSegment>): Boolean = segments.any { it is ComposerSegment.Mention }

    fun segmentsToPlainText(segments: List<ComposerSegment>): String = buildString {
        for (seg in segments) {
            if (seg is ComposerSegment.Text) append(seg.text)
        }
    }

    fun hasComposerContent(segments: List<ComposerSegment>): Boolean =
        segments.any { it is ComposerSegment.Mention || (it is ComposerSegment.Text && it.text.isNotBlank()) }

    fun appendTextToSegments(segments: List<ComposerSegment>, text: String): List<ComposerSegment> {
        if (text.isEmpty()) return normalizeSegments(segments)
        val cur = normalizeSegments(segments)
        if (!hasComposerContent(cur)) return listOf(ComposerSegment.Text(text))
        return normalizeSegments(cur + ComposerSegment.Text("\n$text"))
    }

    // ── Structured Draft Codec (100% Web `composer-mentions.ts` compatible) ──

    fun encodeComposerDraft(segments: List<ComposerSegment>): String {
        val normalized = normalizeSegments(segments)
        if (normalized.isEmpty()) return ""
        if (!hasMentions(normalized)) return segmentsToPlainText(normalized)
        val obj = buildJsonObject {
            put("__aaComposerDraft", 1)
            put(
                "segments",
                buildJsonArray {
                    for (seg in normalized) {
                        when (seg) {
                            is ComposerSegment.Text -> add(
                                buildJsonObject {
                                    put("type", "text")
                                    put("text", seg.text)
                                },
                            )
                            is ComposerSegment.Mention -> add(
                                buildJsonObject {
                                    put("type", "mention")
                                    put("mention", encodeMentionJson(seg.mention))
                                },
                            )
                        }
                    }
                },
            )
        }
        return obj.toString()
    }

    fun decodeComposerDraft(raw: String): List<ComposerSegment> {
        if (raw.isEmpty()) return emptyList()
        if (raw.startsWith(DRAFT_ENVELOPE_PREFIX)) {
            val decoded = runCatching {
                val root = AAJson.parseToJsonElement(raw).jsonObject
                val version = (root["__aaComposerDraft"] as? JsonPrimitive)?.content?.toIntOrNull()
                val arr = root["segments"] as? JsonArray
                if (version == 1 && arr != null) {
                    val out = ArrayList<ComposerSegment>(arr.size)
                    for (item in arr) {
                        val obj = item as? JsonObject ?: continue
                        val type = (obj["type"] as? JsonPrimitive)?.contentOrNull
                        if (type == "text") {
                            val text = (obj["text"] as? JsonPrimitive)?.contentOrNull ?: continue
                            out.add(ComposerSegment.Text(text))
                        } else if (type == "mention") {
                            val m = decodeMentionJson(obj["mention"] as? JsonObject) ?: continue
                            out.add(ComposerSegment.Mention(m))
                        }
                    }
                    normalizeSegments(out)
                } else {
                    null
                }
            }.getOrNull()
            if (decoded != null) return decoded
        }
        return listOf(ComposerSegment.Text(raw))
    }

    private fun encodeMentionJson(m: ComposerMention): JsonObject = buildJsonObject {
        put("kind", m.kind.wire)
        put("key", m.key)
        put("label", m.label)
        put("deviceId", m.deviceId)
        put("deviceName", m.deviceName)
        m.deviceColor?.let { put("deviceColor", it) }
        if (m.deviceEncrypted) put("deviceEncrypted", true)
        when (m) {
            is ComposerMention.Session -> {
                put("sessionId", m.sessionId)
                put("agent", m.agent)
                put("agentName", m.agentName)
                m.cwd?.let { put("cwd", it) }
            }
            is ComposerMention.Project -> put("cwd", m.cwd)
            is ComposerMention.Agent -> {
                put("agentId", m.agentId)
                put("agentName", m.agentName)
            }
            is ComposerMention.Device -> {
                m.platform?.let { put("platform", it) }
                m.presence?.let { put("presence", it) }
            }
            is ComposerMention.File -> {
                put("path", m.path)
                if (m.isDir) put("isDir", true)
            }
        }
    }

    private fun decodeMentionJson(obj: JsonObject?): ComposerMention? {
        if (obj == null) return null
        fun str(k: String): String? = (obj[k] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        fun bool(k: String): Boolean = (obj[k] as? JsonPrimitive)?.booleanOrNull == true

        val kind = MentionKind.fromWire(str("kind")) ?: return null
        val key = str("key") ?: return null
        val label = str("label") ?: return null
        val deviceId = str("deviceId") ?: return null
        val deviceName = str("deviceName") ?: return null
        val deviceColor = str("deviceColor")
        val deviceEncrypted = bool("deviceEncrypted")

        return when (kind) {
            MentionKind.SESSION -> ComposerMention.Session(
                key = key,
                label = label,
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                deviceEncrypted = deviceEncrypted,
                sessionId = str("sessionId") ?: return null,
                agent = str("agent") ?: return null,
                agentName = str("agentName") ?: return null,
                cwd = str("cwd"),
            )
            MentionKind.PROJECT -> ComposerMention.Project(
                key = key,
                label = label,
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                deviceEncrypted = deviceEncrypted,
                cwd = str("cwd") ?: return null,
            )
            MentionKind.AGENT -> ComposerMention.Agent(
                key = key,
                label = label,
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                deviceEncrypted = deviceEncrypted,
                agentId = str("agentId") ?: return null,
                agentName = str("agentName") ?: return null,
            )
            MentionKind.DEVICE -> ComposerMention.Device(
                key = key,
                label = label,
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                deviceEncrypted = deviceEncrypted,
                platform = str("platform"),
                presence = str("presence"),
            )
            MentionKind.FILE -> ComposerMention.File(
                key = key,
                label = label,
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                deviceEncrypted = deviceEncrypted,
                path = str("path") ?: return null,
                isDir = bool("isDir"),
            )
        }
    }

    // ── `@` Trigger Detection (exact mirror of `detectAtTrigger`) ──

    fun detectAtTrigger(textBeforeCaret: String): AtTriggerMatch? {
        if (textBeforeCaret.isEmpty()) return null
        for (i in textBeforeCaret.length - 1 downTo 0) {
            val ch = textBeforeCaret[i]
            if (ch == '@') {
                val query = textBeforeCaret.substring(i + 1)
                if (query.length > 80) return null
                if (i > 0 && ASCII_EMAIL_LOCAL_CHAR.matches(textBeforeCaret[i - 1].toString())) {
                    return null
                }
                return AtTriggerMatch(start = i, end = textBeforeCaret.length, query = query)
            }
            if (ch.isWhitespace() || ch == MENTION_TOKEN) {
                return null
            }
        }
        return null
    }

    /** Detect `@query` immediately before [caret] inside an inline-token editor string. */
    fun detectAtTriggerInTokenText(tokenText: String, caret: Int): AtTriggerMatch? {
        val safeCaret = caret.coerceIn(0, tokenText.length)
        if (safeCaret == 0) return null
        val beforeCaret = tokenText.substring(0, safeCaret)
        val lastTokenIdx = beforeCaret.lastIndexOf(MENTION_TOKEN)
        val runStart = lastTokenIdx + 1
        val run = beforeCaret.substring(runStart)
        val match = detectAtTrigger(run) ?: return null
        return AtTriggerMatch(
            start = runStart + match.start,
            end = runStart + match.end,
            query = match.query,
        )
    }

    // ── Atomic `\uFFFC` Token Editor Helpers ──

    fun segmentsFromTokenText(tokenText: String, mentions: List<ComposerMention>): List<ComposerSegment> {
        if (tokenText.isEmpty() && mentions.isEmpty()) return emptyList()
        val out = ArrayList<ComposerSegment>()
        val buf = StringBuilder()
        var mIdx = 0
        for (ch in tokenText) {
            if (ch == MENTION_TOKEN) {
                if (buf.isNotEmpty()) {
                    out.add(ComposerSegment.Text(buf.toString()))
                    buf.setLength(0)
                }
                if (mIdx < mentions.size) {
                    out.add(ComposerSegment.Mention(mentions[mIdx]))
                    mIdx++
                }
            } else {
                buf.append(ch)
            }
        }
        if (buf.isNotEmpty()) out.add(ComposerSegment.Text(buf.toString()))
        // Append any trailing mentions defensively (should stay 1:1 in normal flow)
        while (mIdx < mentions.size) {
            out.add(ComposerSegment.Mention(mentions[mIdx]))
            mIdx++
        }
        return normalizeSegments(out)
    }

    fun tokenTextFromSegments(segments: List<ComposerSegment>): TokenEditorState {
        val sb = StringBuilder()
        val mentions = ArrayList<ComposerMention>()
        for (seg in normalizeSegments(segments)) {
            when (seg) {
                is ComposerSegment.Text -> sb.append(seg.text)
                is ComposerSegment.Mention -> {
                    sb.append(MENTION_TOKEN)
                    mentions.add(seg.mention)
                }
            }
        }
        val text = sb.toString()
        return TokenEditorState(text = text, mentions = mentions, caret = text.length)
    }

    /**
     * Reconcile a user text edit against the existing `\uFFFC` token list so:
     * - Typing normal text (including IME composition) preserves every mention untouched.
     * - Pressing Backspace or deleting a range containing `\uFFFC` atomically removes those exact mentions.
     * - Pasting raw `\uFFFC` characters from clipboard is stripped cleanly so token indices never drift.
     */
    fun reconcileTokenEdit(
        oldText: String,
        oldMentions: List<ComposerMention>,
        newText: String,
    ): Pair<String, List<ComposerMention>> {
        if (oldText == newText) return newText to oldMentions
        val oldTokens = oldText.count { it == MENTION_TOKEN }
        val newTokens = newText.count { it == MENTION_TOKEN }
        if (newTokens == oldTokens && oldTokens == oldMentions.size) {
            return newText to oldMentions
        }

        // Longest common prefix & suffix diff to locate the exact edited span in oldText / newText.
        var prefix = 0
        val minLen = minOf(oldText.length, newText.length)
        while (prefix < minLen && oldText[prefix] == newText[prefix]) prefix++

        var oldSuffix = oldText.length
        var newSuffix = newText.length
        while (oldSuffix > prefix && newSuffix > prefix && oldText[oldSuffix - 1] == newText[newSuffix - 1]) {
            oldSuffix--
            newSuffix--
        }

        val tokensBeforeEdit = oldText.substring(0, prefix).count { it == MENTION_TOKEN }
        val tokensRemoved = oldText.substring(prefix, oldSuffix).count { it == MENTION_TOKEN }
        val insertedSlice = newText.substring(prefix, newSuffix)
        val sanitizedInserted = insertedSlice.replace(MENTION_TOKEN.toString(), "")
        val sanitizedText = newText.substring(0, prefix) + sanitizedInserted + newText.substring(newSuffix)

        val nextMentions = ArrayList<ComposerMention>(oldMentions.size)
        val removeStart = tokensBeforeEdit.coerceIn(0, oldMentions.size)
        val removeEnd = (removeStart + tokensRemoved).coerceIn(removeStart, oldMentions.size)
        for (i in oldMentions.indices) {
            if (i < removeStart || i >= removeEnd) {
                nextMentions.add(oldMentions[i])
            }
        }
        return sanitizedText to nextMentions
    }

    fun insertMentionAtTrigger(
        currentText: String,
        currentMentions: List<ComposerMention>,
        trigger: AtTriggerMatch?,
        fallbackCaret: Int,
        mention: ComposerMention,
    ): TokenEditorState {
        val replaceStart = (trigger?.start ?: fallbackCaret).coerceIn(0, currentText.length)
        val replaceEnd = (trigger?.end ?: fallbackCaret).coerceIn(replaceStart, currentText.length)
        val tokenIndex = currentText.substring(0, replaceStart).count { it == MENTION_TOKEN }.coerceIn(0, currentMentions.size)
        val tokensInReplaced = currentText.substring(replaceStart, replaceEnd).count { it == MENTION_TOKEN }

        val nextMentions = ArrayList<ComposerMention>(currentMentions.size + 1)
        nextMentions.addAll(currentMentions.subList(0, tokenIndex))
        nextMentions.add(mention)
        val afterIdx = (tokenIndex + tokensInReplaced).coerceAtMost(currentMentions.size)
        nextMentions.addAll(currentMentions.subList(afterIdx, currentMentions.size))

        val trailing = currentText.substring(replaceEnd)
        val needsSpace = trailing.isEmpty() || !trailing[0].isWhitespace()
        val inserted = if (needsSpace) "$MENTION_TOKEN " else "$MENTION_TOKEN"
        val nextText = currentText.substring(0, replaceStart) + inserted + trailing
        return TokenEditorState(
            text = nextText,
            mentions = nextMentions,
            caret = replaceStart + inserted.length,
        )
    }

    fun removeMentionAtIndex(
        currentText: String,
        currentMentions: List<ComposerMention>,
        mentionIndex: Int,
    ): TokenEditorState {
        if (mentionIndex !in currentMentions.indices) {
            return TokenEditorState(currentText, currentMentions, currentText.length)
        }
        var seen = 0
        var charPos = -1
        for (i in currentText.indices) {
            if (currentText[i] == MENTION_TOKEN) {
                if (seen == mentionIndex) {
                    charPos = i
                    break
                }
                seen++
            }
        }
        val nextMentions = currentMentions.filterIndexed { i, _ -> i != mentionIndex }
        if (charPos < 0) {
            return TokenEditorState(currentText, nextMentions, currentText.length)
        }
        val removeEnd = if (charPos + 1 < currentText.length && currentText[charPos + 1] == ' ') charPos + 2 else charPos + 1
        val nextText = currentText.removeRange(charPos, removeEnd)
        return TokenEditorState(nextText, nextMentions, charPos.coerceIn(0, nextText.length))
    }

    // ── Prompt Compiler (byte-for-byte aligned with `compileComposerPrompt` in `web-v3`) ──

    fun compileComposerPrompt(
        segments: List<ComposerSegment>,
        context: CompilePromptContext = CompilePromptContext(),
    ): String {
        val normalized = normalizeSegments(segments)
        if (!hasMentions(normalized)) {
            return segmentsToPlainText(normalized).trim()
        }

        val body = joinInlineSegments(normalized, context)

        val uniqueMentions = ArrayList<ComposerMention>()
        val seen = HashSet<String>()
        for (seg in normalized) {
            if (seg is ComposerSegment.Mention && seen.add(seg.mention.key)) {
                uniqueMentions.add(seg.mention)
            }
        }

        val zh = context.locale != "en"
        val header = if (context.isOrchesAssistant) {
            if (zh) {
                "引用资源（请使用已挂载的 Agents Anywhere 工具按以下精确标识访问）："
            } else {
                "Referenced resources (use your Agents Anywhere tools with these exact identifiers):"
            }
        } else {
            if (zh) {
                "引用资源（可通过 `orches` CLI 读取或协同，不确定环境时先运行 `orches status`）："
            } else {
                "Referenced resources (use the `orches` CLI to inspect or coordinate; run `orches status` first if needed):"
            }
        }

        val lines = uniqueMentions.joinToString("\n") { formatMentionGuidanceLine(it, context) }
        return "$body\n\n---\n$header\n$lines"
    }

    private fun shellArg(value: String): String {
        if (SAFE_SHELL_ARG.matches(value)) return value
        val escaped = value.replace("\\", "\\\\").replace("\"", "\\\"").replace("$", "\\$").replace("`", "\\`")
        return "\"$escaped\""
    }

    private fun shellPath(value: String): String {
        val escaped = value.replace("\\", "\\\\").replace("\"", "\\\"").replace("$", "\\$").replace("`", "\\`")
        return "\"$escaped\""
    }

    private fun pathBasename(p: String): String {
        val trimmed = p.trim().trimEnd('/', '\\')
        if (trimmed.isEmpty()) return p
        val parts = trimmed.split('/', '\\')
        return parts.lastOrNull()?.ifEmpty { trimmed } ?: trimmed
    }

    private fun formatMentionInline(mention: ComposerMention, context: CompilePromptContext): String {
        val sameDevice = !context.currentDeviceId.isNullOrBlank() && mention.deviceId == context.currentDeviceId
        val zh = context.locale != "en"

        return when (mention) {
            is ComposerMention.File ->
                if (sameDevice) "`${mention.path}`" else "`${mention.path}` (${mention.deviceName})"

            is ComposerMention.Project -> {
                val base = pathBasename(mention.cwd)
                val hasDistinctLabel = mention.label.isNotEmpty() && mention.label != base && mention.label != mention.cwd
                if (sameDevice) {
                    if (hasDistinctLabel) "${mention.label} (`${mention.cwd}`)" else "`${mention.cwd}`"
                } else {
                    "${mention.label} (`${mention.cwd}`, ${mention.deviceName})"
                }
            }

            is ComposerMention.Session -> if (zh) {
                "「${mention.label}」(`session:${mention.sessionId}`, ${mention.agentName} @ ${mention.deviceName})"
            } else {
                "\"${mention.label}\" (`session:${mention.sessionId}`, ${mention.agentName} on ${mention.deviceName})"
            }

            is ComposerMention.Agent ->
                "${mention.agentName} (`${mention.agentId}` @ ${mention.deviceName})"

            is ComposerMention.Device ->
                "${mention.deviceName} (`device:${mention.deviceId}`)"
        }
    }

    private fun joinInlineSegments(segments: List<ComposerSegment>, context: CompilePromptContext): String {
        val out = StringBuilder()
        for (i in segments.indices) {
            val seg = segments[i]
            when (seg) {
                is ComposerSegment.Text -> {
                    val cur = out.toString()
                    if (cur.isNotEmpty() && seg.text.isNotEmpty() &&
                        ASCII_ALNUM_END.containsMatchIn(cur) && ASCII_ALNUM_START.containsMatchIn(seg.text)
                    ) {
                        out.append(' ')
                    }
                    out.append(seg.text)
                }
                is ComposerSegment.Mention -> {
                    val expanded = formatMentionInline(seg.mention, context)
                    val cur = out.toString()
                    if (cur.isNotEmpty() && !NO_SPACE_AFTER.containsMatchIn(cur) &&
                        ASCII_ALNUM_END.containsMatchIn(cur) && !NO_SPACE_BEFORE.containsMatchIn(expanded)
                    ) {
                        out.append(' ')
                    }
                    out.append(expanded)
                    val next = segments.getOrNull(i + 1)
                    if (next is ComposerSegment.Text && next.text.isNotEmpty() &&
                        !NO_SPACE_BEFORE.containsMatchIn(next.text) &&
                        ASCII_ALNUM_END.containsMatchIn(expanded) &&
                        ASCII_ALNUM_START.containsMatchIn(next.text)
                    ) {
                        out.append(' ')
                    }
                }
            }
        }
        return out.toString().trim()
    }

    private fun formatMentionGuidanceLine(mention: ComposerMention, context: CompilePromptContext): String {
        val zh = context.locale != "en"
        val sameDevice = !context.currentDeviceId.isNullOrBlank() && mention.deviceId == context.currentDeviceId
        val devArg = shellArg(mention.deviceId)
        val encryptedNote = if (zh) {
            "该设备已开启端到端加密，云端 `orches` MCP 无法访问；仅在同设备本机（直接访问本地路径，或已开启本机回环 MCP 时）可操作。"
        } else {
            "End-to-end encrypted device (excluded from cloud `orches` MCP); only accessible locally on that device."
        }

        if (context.isOrchesAssistant) {
            return when (mention) {
                is ComposerMention.Session -> {
                    val cwdPart = if (!mention.cwd.isNullOrBlank()) {
                        if (zh) "，cwd=`${mention.cwd}`" else ", cwd=`${mention.cwd}`"
                    } else ""
                    val head = if (zh) {
                        "- 会话「${mention.label}」：device_id=`${mention.deviceId}`，session_id=`${mention.sessionId}`，agent=`${mention.agent}`$cwdPart"
                    } else {
                        "- Session \"${mention.label}\": device_id=`${mention.deviceId}`, session_id=`${mention.sessionId}`, agent=`${mention.agent}`$cwdPart"
                    }
                    if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                    else "$head\n  - ${if (zh) "查看或发送" else "Inspect / send"}: `get_session` / `send_message` (device_id=`${mention.deviceId}`, session_id=`${mention.sessionId}`)"
                }

                is ComposerMention.Project -> {
                    val head = if (zh) {
                        "- 项目 `${mention.label}`：device_id=`${mention.deviceId}`，cwd=`${mention.cwd}`"
                    } else {
                        "- Project `${mention.label}`: device_id=`${mention.deviceId}`, cwd=`${mention.cwd}`"
                    }
                    if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                    else "$head\n  - ${if (zh) "浏览或执行" else "Inspect / run"}: `list_files` / `search_files` / `run_shell` (device_id=`${mention.deviceId}`, cwd=`${mention.cwd}`)"
                }

                is ComposerMention.Agent -> {
                    val head = if (zh) {
                        "- Agent `${mention.agentName}`：device_id=`${mention.deviceId}`，agent_id=`${mention.agentId}`"
                    } else {
                        "- Agent `${mention.agentName}`: device_id=`${mention.deviceId}`, agent_id=`${mention.agentId}`"
                    }
                    if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                    else "$head\n  - ${if (zh) "发起会话" else "Start session"}: `create_session` (device_id=`${mention.deviceId}`, agent=`${mention.agentId}`)"
                }

                is ComposerMention.Device -> {
                    val head = if (zh) {
                        "- 设备 `${mention.deviceName}`：device_id=`${mention.deviceId}`"
                    } else {
                        "- Device `${mention.deviceName}`: device_id=`${mention.deviceId}`"
                    }
                    if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                    else "$head\n  - ${if (zh) "查看资源" else "Inspect"}: `list_projects` / `list_agents` / `list_sessions` / `run_shell` (device_id=`${mention.deviceId}`)"
                }

                is ComposerMention.File -> {
                    val kindLabel = if (mention.isDir) (if (zh) "目录" else "Directory") else (if (zh) "文件" else "File")
                    val head = if (zh) {
                        "- $kindLabel `${mention.label}`：device_id=`${mention.deviceId}`，path=`${mention.path}`"
                    } else {
                        "- $kindLabel `${mention.label}`: device_id=`${mention.deviceId}`, path=`${mention.path}`"
                    }
                    if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                    else "$head\n  - ${if (zh) "访问方式" else "Access"}: `${if (mention.isDir) "list_files" else "read_file"}` (device_id=`${mention.deviceId}`, path=`${mention.path}`)"
                }
            }
        }

        // Standard coding agent (`orches` CLI guidance)
        return when (mention) {
            is ComposerMention.Session -> {
                val sidArg = shellArg(mention.sessionId)
                val cwdPart = if (!mention.cwd.isNullOrBlank()) {
                    if (zh) "，cwd=`${mention.cwd}`" else ", cwd=`${mention.cwd}`"
                } else ""
                val head = if (zh) {
                    "- 会话「${mention.label}」：device_id=`${mention.deviceId}`，session_id=`${mention.sessionId}`，agent=`${mention.agent}`$cwdPart"
                } else {
                    "- Session \"${mention.label}\": device_id=`${mention.deviceId}`, session_id=`${mention.sessionId}`, agent=`${mention.agent}`$cwdPart"
                }
                if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                else if (zh) {
                    "$head\n  - 查看上下文：`orches sessions read $devArg $sidArg --max-turns 6`；发送消息：`orches sessions send $devArg $sidArg \"<message>\" --delivery auto --wait`"
                } else {
                    "$head\n  - Read context: `orches sessions read $devArg $sidArg --max-turns 6`; follow up: `orches sessions send $devArg $sidArg \"<message>\" --delivery auto --wait`"
                }
            }

            is ComposerMention.Project -> {
                val cwdArg = shellPath(mention.cwd)
                val sameTag = if (sameDevice) (if (zh) "（当前设备）" else " (this device)") else ""
                val head = if (zh) {
                    "- 项目 `${mention.label}`$sameTag：device_id=`${mention.deviceId}`，cwd=`${mention.cwd}`"
                } else {
                    "- Project `${mention.label}`$sameTag: device_id=`${mention.deviceId}`, cwd=`${mention.cwd}`"
                }
                if (mention.deviceEncrypted && !sameDevice) "$head\n  - $encryptedNote"
                else if (sameDevice) {
                    if (zh) {
                        "$head\n  - 当前设备可直接访问该目录，或用 `orches files ls $devArg $cwdArg` / `orches exec $devArg -C $cwdArg -- <cmd>`"
                    } else {
                        "$head\n  - Accessible directly on this device, or via `orches files ls $devArg $cwdArg` / `orches exec $devArg -C $cwdArg -- <cmd>`"
                    }
                } else if (zh) {
                    "$head\n  - 浏览与执行：`orches files ls $devArg $cwdArg` / `orches files search $devArg $cwdArg \"<query>\"` / `orches exec $devArg -C $cwdArg -- <cmd>`"
                } else {
                    "$head\n  - Browse / run: `orches files ls $devArg $cwdArg` / `orches files search $devArg $cwdArg \"<query>\"` / `orches exec $devArg -C $cwdArg -- <cmd>`"
                }
            }

            is ComposerMention.Agent -> {
                val agentArg = shellArg(mention.agentId)
                val head = if (zh) {
                    "- Agent `${mention.agentName}`：device_id=`${mention.deviceId}`，agent=`${mention.agentId}`"
                } else {
                    "- Agent `${mention.agentName}`: device_id=`${mention.deviceId}`, agent=`${mention.agentId}`"
                }
                if (mention.deviceEncrypted) "$head\n  - $encryptedNote"
                else if (zh) {
                    "$head\n  - 委派新会话：`orches sessions create $devArg $agentArg -C \"<cwd>\" -p \"<prompt>\" --wait`"
                } else {
                    "$head\n  - Delegate a new session: `orches sessions create $devArg $agentArg -C \"<cwd>\" -p \"<prompt>\" --wait`"
                }
            }

            is ComposerMention.Device -> {
                val head = if (zh) {
                    "- 设备 `${mention.deviceName}`：device_id=`${mention.deviceId}`"
                } else {
                    "- Device `${mention.deviceName}`: device_id=`${mention.deviceId}`"
                }
                if (mention.deviceEncrypted && !sameDevice) "$head\n  - $encryptedNote"
                else if (zh) {
                    "$head\n  - 探索与执行：`orches projects $devArg` / `orches agents $devArg` / `orches sessions --device $devArg` / `orches exec $devArg -- <cmd>`"
                } else {
                    "$head\n  - Explore / run: `orches projects $devArg` / `orches agents $devArg` / `orches sessions --device $devArg` / `orches exec $devArg -- <cmd>`"
                }
            }

            is ComposerMention.File -> {
                val fileArg = shellPath(mention.path)
                val sameTag = if (sameDevice) (if (zh) "（当前设备）" else " (this device)") else ""
                val kindLabel = if (mention.isDir) (if (zh) "目录" else "Directory") else (if (zh) "文件" else "File")
                val head = if (zh) {
                    "- $kindLabel `${mention.label}`$sameTag：device_id=`${mention.deviceId}`，path=`${mention.path}`"
                } else {
                    "- $kindLabel `${mention.label}`$sameTag: device_id=`${mention.deviceId}`, path=`${mention.path}`"
                }
                if (mention.deviceEncrypted && !sameDevice) "$head\n  - $encryptedNote"
                else {
                    val cmd = if (mention.isDir) "orches files ls $devArg $fileArg" else "orches files read $devArg $fileArg"
                    if (sameDevice) {
                        if (zh) {
                            "$head\n  - 当前设备可直接读取本地路径，或使用 `$cmd`"
                        } else {
                            "$head\n  - Accessible directly on this device, or via `$cmd`"
                        }
                    } else if (zh) {
                        "$head\n  - 访问命令：`$cmd`"
                    } else {
                        "$head\n  - Access command: `$cmd`"
                    }
                }
            }
        }
    }
}
