package dev.agentsanywhere.v3.core.merge

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.composer.ComposerMentions

/**
 * 1:1 Kotlin port of `web-v3/lib/workbench/title.ts` (PR #1074 / `docs/api/v3-session-titles.md`):
 * - Computes a local-only preview title from the user's first message (`titleFromMessage`).
 * - Detects adapter placeholder titles (`isInitialTitle`).
 * - Resolves conversation header title (`conversationTitle`) so a backend placeholder never clobbers
 *   the local preview during the first few seconds before the Agent publishes a real title.
 */
object SessionTitles {
    const val DEFAULT_MAX_CHARS: Int = 40

    private val whitespaceRegex = Regex("\\s+")

    /** Default names returned by adapters before they know a conversation's title. */
    val PLACEHOLDERS: Set<String> = setOf(
        "",
        "Untitled",
        "Untitled session",
        "New session",
        "New conversation",
        l10n("新对话"),
    )

    /**
     * Takes the first non-empty line, collapses runs of whitespace to single spaces, trims,
     * and truncates at [max] Unicode code points with a trailing `…`. Blank text returns `null`.
     * Compiled `@` mention prompts are resolved to their clean `@label` display text first.
     */
    fun titleFromMessage(text: String?, max: Int = DEFAULT_MAX_CHARS): String? {
        if (text.isNullOrEmpty() || max <= 0) return null
        val normalized = ComposerMentions.parseCompiledComposerPrompt(text)?.displayText ?: text
        val line = normalized
            .split("\r\n", "\n", "\r")
            .asSequence()
            .map { whitespaceRegex.replace(it, " ").trim() }
            .firstOrNull { it.isNotEmpty() }
            ?: return null
        val codePoints = line.codePointCount(0, line.length)
        if (codePoints <= max) return line
        val cutIndex = line.offsetByCodePoints(0, max)
        return "${line.substring(0, cutIndex).trimEnd()}…"
    }

    /** True when [title] is null/empty or its trimmed value matches a known adapter placeholder. */
    fun isInitialTitle(title: String?): Boolean =
        title.isNullOrEmpty() || title.trim() in PLACEHOLDERS

    /**
     * Picks the live session title once it is non-empty and non-placeholder; otherwise falls back to
     * [summary] (which carries the local first-message preview from `SessionMerge.mergedSessions`),
     * and finally [live].
     */
    fun conversationTitle(live: String?, summary: String?): String? =
        if (!live.isNullOrEmpty() && !isInitialTitle(live)) {
            live
        } else {
            summary?.takeIf { it.isNotEmpty() } ?: live
        }
}
