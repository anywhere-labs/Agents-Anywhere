/*
 * `@`-mention segment model (`Session`/`Project`/`Agent`/`Device`/`File`), structured draft codec,
 * `\uFFFC` token-editor reconciliation, and compiled `<aa-refs>` prompt parser/emitter shared with
 * `contracts/aa-v3/composer-mentions-vectors.json`, `web-v3`, and `ios-v3`.
 *
 * Invariants:
 * - Structured draft encoding and compiled prompt syntax MUST remain 100% wire-compatible with
 *   `web-v3/lib/workbench/composer-mentions.ts` and iOS `ComposerMentions.swift`.
 * - `reconcileTokenEdit` strips raw `\uFFFC` pasted from clipboard so object-replacement token
 *   indices never drift from the `mentions` list; `normalizeSegments` merges adjacent text nodes.
 *
 * Gotchas:
 * - Cursor/trigger offsets operate on UTF-16 `String` indices (`Char`); changing compiled prompt
 *   delimiters requires updating the cross-platform SSOT fixtures in `contracts/aa-v3/`.
 */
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

data class ParsedCompiledPrompt(
    val segments: List<ComposerSegment>,
    val mentions: List<ComposerMention>,
    val displayText: String,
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
        parseCompiledComposerPrompt(raw)?.let { return it.segments }
        return listOf(ComposerSegment.Text(raw))
    }

    fun segmentsToDisplayText(segments: List<ComposerSegment>): String {
        val sb = StringBuilder()
        for (seg in segments) {
            when (seg) {
                is ComposerSegment.Text -> sb.append(seg.text)
                is ComposerSegment.Mention -> sb.append('@').append(seg.mention.label)
            }
        }
        return sb.toString()
    }

    /**
     * Append a previously sent or queued prompt onto an existing draft, restoring structured
     * `@` mention pills when [raw] is a compiled `<aa-refs>` prompt.
     */
    fun appendPromptToSegments(segments: List<ComposerSegment>, raw: String): List<ComposerSegment> {
        if (raw.isEmpty()) return normalizeSegments(segments)
        val incoming = parseCompiledComposerPrompt(raw)?.segments ?: listOf(ComposerSegment.Text(raw))
        val current = normalizeSegments(segments)
        if (!hasComposerContent(current)) return normalizeSegments(incoming)
        return normalizeSegments(current + ComposerSegment.Text("\n") + incoming)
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

    // ── Prompt Compiler & Parser (`<aa-refs>` v1, byte-for-byte aligned with `web-v3` & `ios-v3`) ──

    private val REF_ID_REGEX = Regex("^r[1-9][0-9]*$")
    private val REF_LINE_REGEX = Regex("^<ref\\s+([^>]+?)(?:\\s*/>|>([\\s\\S]*?)</ref>)$")
    private val XML_ATTR_REGEX = Regex("([a-zA-Z_][a-zA-Z0-9_-]*)=\"([^\"]*)\"")
    private val XML_ENTITY_REGEX = Regex("&(?:quot|apos|lt|gt|amp|#10|#13);")

    fun compileComposerPrompt(
        segments: List<ComposerSegment>,
        context: CompilePromptContext = CompilePromptContext(),
    ): String {
        val normalized = normalizeSegments(segments)
        if (!hasMentions(normalized)) {
            return segmentsToPlainText(normalized).trim()
        }

        val refIdByKey = LinkedHashMap<String, String>()
        val uniqueEntries = ArrayList<Pair<String, ComposerMention>>()
        val body = StringBuilder()

        for (seg in normalized) {
            when (seg) {
                is ComposerSegment.Text -> body.append(seg.text)
                is ComposerSegment.Mention -> {
                    val refId = refIdByKey.getOrPut(seg.mention.key) {
                        val id = "r${uniqueEntries.size + 1}"
                        uniqueEntries.add(id to seg.mention)
                        id
                    }
                    body.append("@[").append(escapeInlineLabel(seg.mention.label)).append("](#").append(refId).append(')')
                }
            }
        }

        val trimmedBody = body.toString().trim()
        val zh = context.locale != "en"
        val comment = if (context.isOrchesAssistant) {
            if (zh) {
                "<!-- 引用资源：请使用已挂载的 Agents Anywhere 工具按以下精确标识访问 -->"
            } else {
                "<!-- Referenced resources: use your Agents Anywhere tools with these exact identifiers -->"
            }
        } else {
            if (zh) {
                "<!-- 引用资源：通过 orches CLI 访问或协同（先运行 orches status 检查环境；多行发送请用管道/heredoc 传入 -，重试时复用输出的 client_msg_id 防重） -->"
            } else {
                "<!-- Referenced resources: use orches CLI to inspect or coordinate (run orches status first; pipe multi-line text via stdin '-', and reuse the printed client_msg_id on retries) -->"
            }
        }

        val refLines = uniqueEntries.joinToString("\n") { (id, m) -> serializeRefElement(id, m, context) }
        return "$trimmedBody\n\n<aa-refs>\n$comment\n$refLines\n</aa-refs>"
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

    private fun escapeInlineLabel(label: String): String =
        label
            .replace("\r\n", " ")
            .replace("\r", " ")
            .replace("\n", " ")
            .replace("\\", "\\\\")
            .replace("]", "\\]")

    private fun escapeXmlAttr(value: String): String =
        value
            .replace("&", "&amp;")
            .replace("\"", "&quot;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\r", "&#13;")
            .replace("\n", "&#10;")

    private fun escapeXmlText(value: String): String =
        value
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")

    private fun unescapeXml(value: String): String =
        XML_ENTITY_REGEX.replace(value) { m ->
            when (m.value) {
                "&quot;" -> "\""
                "&apos;" -> "'"
                "&lt;" -> "<"
                "&gt;" -> ">"
                "&#10;" -> "\n"
                "&#13;" -> "\r"
                "&amp;" -> "&"
                else -> m.value
            }
        }

    private fun formatRefGuidance(mention: ComposerMention, context: CompilePromptContext): String {
        val zh = context.locale != "en"
        val sameDevice = !context.currentDeviceId.isNullOrBlank() && mention.deviceId == context.currentDeviceId
        val devArg = shellArg(mention.deviceId)
        val encryptedNote = if (zh) {
            "端到端加密设备（云端 orches MCP 不可访问；仅在本机同设备或本机显式开启回环 MCP 时可用）"
        } else {
            "End-to-end encrypted device (excluded from cloud orches MCP; only accessible locally on that device)"
        }

        if (context.isOrchesAssistant) {
            if (mention.deviceEncrypted) return encryptedNote
            return when (mention) {
                is ComposerMention.Session -> "read_session / send_message (device_id=${mention.deviceId}, session_id=${mention.sessionId})"
                is ComposerMention.Project -> "list_files / search_files / run_shell (device_id=${mention.deviceId}, cwd=${mention.cwd})"
                is ComposerMention.Agent -> "create_session (device_id=${mention.deviceId}, agent=${mention.agentId})"
                is ComposerMention.Device -> "list_projects / list_agents / list_sessions / run_shell (device_id=${mention.deviceId})"
                is ComposerMention.File -> "${if (mention.isDir) "list_files" else "read_file"} (device_id=${mention.deviceId}, path=${mention.path})"
            }
        }

        return when (mention) {
            is ComposerMention.Session -> {
                if (mention.deviceEncrypted && !sameDevice) return encryptedNote
                val sidArg = shellArg(mention.sessionId)
                "orches sessions read $devArg $sidArg --max-turns 6 | orches sessions send $devArg $sidArg - --delivery auto --wait"
            }

            is ComposerMention.Project -> {
                if (mention.deviceEncrypted && !sameDevice) return encryptedNote
                val cwdArg = shellPath(mention.cwd)
                if (sameDevice) {
                    if (zh) {
                        "当前设备可直接访问本地目录，或 orches files ls $devArg $cwdArg | orches exec $devArg -C $cwdArg -- <cmd>"
                    } else {
                        "Local on this device, or orches files ls $devArg $cwdArg | orches exec $devArg -C $cwdArg -- <cmd>"
                    }
                } else {
                    "orches files ls $devArg $cwdArg | orches files search $devArg $cwdArg \"<query>\" | orches exec $devArg -C $cwdArg -- <cmd>"
                }
            }

            is ComposerMention.Agent -> {
                if (mention.deviceEncrypted && !sameDevice) return encryptedNote
                val agentArg = shellArg(mention.agentId)
                "orches sessions create $devArg $agentArg -C \"<cwd>\" -p \"<prompt>\" --wait (or --prompt-file <file>)"
            }

            is ComposerMention.Device -> {
                if (mention.deviceEncrypted && !sameDevice) return encryptedNote
                "orches projects $devArg | orches agents $devArg | orches sessions --device $devArg | orches exec $devArg -- <cmd>"
            }

            is ComposerMention.File -> {
                if (mention.deviceEncrypted && !sameDevice) return encryptedNote
                val fileArg = shellPath(mention.path)
                val cmd = if (mention.isDir) "orches files ls $devArg $fileArg" else "orches files read $devArg $fileArg"
                if (sameDevice) {
                    if (zh) "当前设备可直接读取本地路径，或 $cmd" else "Local on this device, or $cmd"
                } else {
                    cmd
                }
            }
        }
    }

    private fun serializeRefElement(
        refId: String,
        mention: ComposerMention,
        context: CompilePromptContext,
    ): String {
        val attrs = ArrayList<Pair<String, String>>(12)
        attrs.add("id" to refId)
        attrs.add("kind" to mention.kind.wire)
        attrs.add("label" to mention.label)
        attrs.add("device" to mention.deviceId)
        attrs.add("device_name" to mention.deviceName)
        if (!mention.deviceColor.isNullOrEmpty()) attrs.add("color" to mention.deviceColor!!)
        if (mention.deviceEncrypted) attrs.add("encrypted" to "true")

        when (mention) {
            is ComposerMention.Session -> {
                attrs.add("session" to mention.sessionId)
                attrs.add("agent" to mention.agent)
                attrs.add("agent_name" to mention.agentName)
                if (!mention.cwd.isNullOrEmpty()) attrs.add("cwd" to mention.cwd)
            }
            is ComposerMention.Project -> attrs.add("cwd" to mention.cwd)
            is ComposerMention.Agent -> {
                attrs.add("agent" to mention.agentId)
                attrs.add("agent_name" to mention.agentName)
            }
            is ComposerMention.Device -> {
                if (!mention.platform.isNullOrEmpty()) attrs.add("platform" to mention.platform)
                if (!mention.presence.isNullOrEmpty()) attrs.add("presence" to mention.presence)
            }
            is ComposerMention.File -> {
                attrs.add("path" to mention.path)
                if (mention.isDir) attrs.add("is_dir" to "true")
            }
        }

        val attrStr = attrs.joinToString(" ") { (k, v) -> "$k=\"${escapeXmlAttr(v)}\"" }
        val guidance = escapeXmlText(formatRefGuidance(mention, context))
        return "<ref $attrStr>$guidance</ref>"
    }

    private fun parseXmlAttributes(rawAttrs: String): Map<String, String>? {
        val attrs = LinkedHashMap<String, String>()
        var cursor = 0
        for (m in XML_ATTR_REGEX.findAll(rawAttrs)) {
            if (rawAttrs.substring(cursor, m.range.first).isNotBlank()) return null
            attrs[m.groupValues[1]] = unescapeXml(m.groupValues[2])
            cursor = m.range.last + 1
        }
        if (rawAttrs.substring(cursor).isNotBlank()) return null
        return attrs
    }

    private fun buildMentionFromAttrs(attrs: Map<String, String>): Pair<String, ComposerMention>? {
        val id = attrs["id"] ?: return null
        if (!REF_ID_REGEX.matches(id)) return null
        val kind = MentionKind.fromWire(attrs["kind"]) ?: return null
        val label = attrs["label"]?.takeIf { it.isNotEmpty() } ?: return null
        val deviceId = attrs["device"]?.takeIf { it.isNotEmpty() } ?: return null
        val deviceName = attrs["device_name"]?.takeIf { it.isNotEmpty() } ?: return null
        val color = attrs["color"]?.takeIf { it.isNotEmpty() }
        val encrypted = attrs["encrypted"] == "true"

        val mention: ComposerMention = when (kind) {
            MentionKind.SESSION -> {
                val sessionId = attrs["session"]?.takeIf { it.isNotEmpty() } ?: return null
                val agent = attrs["agent"]?.takeIf { it.isNotEmpty() } ?: return null
                val agentName = attrs["agent_name"]?.takeIf { it.isNotEmpty() } ?: return null
                val cwd = attrs["cwd"]?.takeIf { it.isNotEmpty() }
                ComposerMention.Session(
                    key = "session:$deviceId:$sessionId",
                    label = label,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    deviceColor = color,
                    deviceEncrypted = encrypted,
                    sessionId = sessionId,
                    agent = agent,
                    agentName = agentName,
                    cwd = cwd,
                )
            }
            MentionKind.PROJECT -> {
                val cwd = attrs["cwd"]?.takeIf { it.isNotEmpty() } ?: return null
                ComposerMention.Project(
                    key = "project:$deviceId:$cwd",
                    label = label,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    deviceColor = color,
                    deviceEncrypted = encrypted,
                    cwd = cwd,
                )
            }
            MentionKind.AGENT -> {
                val agentId = attrs["agent"]?.takeIf { it.isNotEmpty() } ?: return null
                val agentName = attrs["agent_name"]?.takeIf { it.isNotEmpty() } ?: return null
                ComposerMention.Agent(
                    key = "agent:$deviceId:$agentId",
                    label = label,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    deviceColor = color,
                    deviceEncrypted = encrypted,
                    agentId = agentId,
                    agentName = agentName,
                )
            }
            MentionKind.DEVICE -> {
                val platform = attrs["platform"]?.takeIf { it.isNotEmpty() }
                val presence = attrs["presence"]?.takeIf { it == "online" || it == "offline" }
                ComposerMention.Device(
                    key = "device:$deviceId",
                    label = label,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    deviceColor = color,
                    deviceEncrypted = encrypted,
                    platform = platform,
                    presence = presence,
                )
            }
            MentionKind.FILE -> {
                val path = attrs["path"]?.takeIf { it.isNotEmpty() } ?: return null
                val isDir = attrs["is_dir"] == "true"
                ComposerMention.File(
                    key = "file:$deviceId:$path",
                    label = label,
                    deviceId = deviceId,
                    deviceName = deviceName,
                    deviceColor = color,
                    deviceEncrypted = encrypted,
                    path = path,
                    isDir = isDir,
                )
            }
        }
        return id to mention
    }

    private fun parseBodyWithRefs(
        body: String,
        refsById: Map<String, ComposerMention>,
    ): Pair<List<ComposerSegment>, Int> {
        val segments = ArrayList<ComposerSegment>()
        var matchedCount = 0
        var textStart = 0
        var i = 0
        var fenceChar: Char? = null
        var fenceLen = 0

        fun flushText(end: Int) {
            if (end > textStart) {
                segments.add(ComposerSegment.Text(body.substring(textStart, end)))
            }
        }

        while (i < body.length) {
            if (i == 0 || body[i - 1] == '\n') {
                var lead = i
                while (lead < body.length && lead - i < 3 && body[lead] == ' ') lead++
                if (lead < body.length && (body[lead] == '`' || body[lead] == '~')) {
                    val ch = body[lead]
                    var runEnd = lead
                    while (runEnd < body.length && body[runEnd] == ch) runEnd++
                    val runLen = runEnd - lead
                    if (runLen >= 3) {
                        val nl = body.indexOf('\n', runEnd)
                        val lineEnd = if (nl < 0) body.length else nl
                        val rest = body.substring(runEnd, lineEnd)
                        if (fenceChar == null) {
                            if (ch == '~' || !rest.contains('`')) {
                                fenceChar = ch
                                fenceLen = runLen
                                i = if (nl < 0) body.length else nl + 1
                                continue
                            }
                        } else if (fenceChar == ch && runLen >= fenceLen && rest.isBlank()) {
                            fenceChar = null
                            fenceLen = 0
                            i = if (nl < 0) body.length else nl + 1
                            continue
                        }
                    }
                }
            }

            if (fenceChar == null && body[i] == '@' && i + 1 < body.length && body[i + 1] == '[') {
                var j = i + 2
                var closed = false
                while (j < body.length) {
                    val c = body[j]
                    if (c == '\\' && j + 1 < body.length && (body[j + 1] == ']' || body[j + 1] == '\\')) {
                        j += 2
                        continue
                    }
                    if (c == ']') {
                        closed = true
                        break
                    }
                    if (c == '\n' || c == '\r') break
                    j++
                }
                if (closed && j + 2 < body.length && body[j + 1] == '(' && body[j + 2] == '#') {
                    val closeParen = body.indexOf(')', j + 3)
                    if (closeParen > j + 3) {
                        val refId = body.substring(j + 3, closeParen)
                        val ref = refsById[refId]
                        if (ref != null) {
                            flushText(i)
                            segments.add(ComposerSegment.Mention(ref))
                            matchedCount++
                            i = closeParen + 1
                            textStart = i
                            continue
                        }
                    }
                }
            }
            i++
        }

        flushText(body.length)
        return normalizeSegments(segments) to matchedCount
    }

    /**
     * Deterministically parse a compiled `<aa-refs>` prompt back into inline text & mention pills.
     * Returns `null` for plain text, legacy messages, or any malformed block.
     */
    fun parseCompiledComposerPrompt(raw: String): ParsedCompiledPrompt? {
        val closeTag = "</aa-refs>"
        if (raw.isEmpty() || !raw.contains(closeTag)) return null
        val trimmed = raw.trimEnd()
        if (!trimmed.endsWith(closeTag)) return null

        val closeIdx = trimmed.length - closeTag.length
        val openTag = "<aa-refs>\n"
        val openIdx = trimmed.lastIndexOf(openTag, closeIdx)
        if (openIdx <= 0) return null
        if (trimmed[openIdx - 1] != '\n') return null

        val bodyEnd = if (openIdx >= 2 && trimmed[openIdx - 2] == '\n') openIdx - 2 else openIdx - 1
        val body = trimmed.substring(0, bodyEnd)
        if (body.isBlank()) return null

        val refsInner = trimmed.substring(openIdx + openTag.length, closeIdx)
        val refsById = LinkedHashMap<String, ComposerMention>()
        val mentions = ArrayList<ComposerMention>()

        for (rawLine in refsInner.split('\n')) {
            val line = rawLine.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("<!--") && line.endsWith("-->")) continue
            val m = REF_LINE_REGEX.matchEntire(line) ?: return null
            val attrs = parseXmlAttributes(m.groupValues[1]) ?: return null
            val (id, mention) = buildMentionFromAttrs(attrs) ?: return null
            if (refsById.containsKey(id)) return null
            refsById[id] = mention
            mentions.add(mention)
        }

        if (mentions.isEmpty()) return null
        val (segments, matchedCount) = parseBodyWithRefs(body, refsById)
        if (matchedCount == 0) return null

        return ParsedCompiledPrompt(
            segments = segments,
            mentions = mentions,
            displayText = segmentsToDisplayText(segments),
        )
    }
}
