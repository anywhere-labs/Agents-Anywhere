// Session title preview & placeholder resolution aligned 1:1 with `web-v3/lib/workbench/title.ts`
// and `docs/api/v3-session-titles.md`.

import Foundation

public enum SessionTitles {
    public static let defaultMaxPreviewLength = 40

    private static let placeholders: Set<String> = [
        "",
        "Untitled",
        "Untitled session",
        "New session",
        "New conversation",
        "新对话",
    ]

    /// Computes a local preview title from a new conversation's first message:
    /// the first non-empty line, internal whitespace collapsed to single spaces, truncated at `max`
    /// characters (grapheme clusters) with a trailing `…`. Returns `nil` when empty.
    /// Compiled `@` mention prompts are resolved to their clean `@label` display text first.
    public static func titleFromMessage(_ text: String, max: Int = defaultMaxPreviewLength) -> String? {
        let normalized = ComposerMentions.parseCompiledComposerPrompt(text)?.displayText ?? text
        let limit = Swift.max(1, max)
        var firstNonEmptyLine: String?
        for rawLine in normalized.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            let collapsed = rawLine
                .split(whereSeparator: \.isWhitespace)
                .joined(separator: " ")
            if !collapsed.isEmpty {
                firstNonEmptyLine = collapsed
                break
            }
        }
        guard let line = firstNonEmptyLine else { return nil }
        if line.count <= limit {
            return line
        }
        var prefix = String(line.prefix(limit))
        while prefix.last?.isWhitespace == true {
            prefix.removeLast()
        }
        return "\(prefix)…"
    }

    /// Returns `true` when `title` is `nil`, empty, or matches a known adapter placeholder after trimming.
    public static func isInitialTitle(_ title: String?) -> Bool {
        guard let title else { return true }
        return placeholders.contains(title.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Resolves the conversation header title: prefers `live` when non-empty and not an initial placeholder,
    /// otherwise falls back to non-empty `summary` (which may hold a local first-line preview), then `live`.
    public static func conversationTitle(live: String?, summary: String?) -> String? {
        if let live, !live.isEmpty, !isInitialTitle(live) {
            return live
        }
        if let summary, !summary.isEmpty {
            return summary
        }
        if let live, !live.isEmpty {
            return live
        }
        return nil
    }
}
