// Pure business logic for the v3 Composer, Slash Commands, Responsive Chip Layout,
// Per-Session Draft Persistence, and Session Context Export.
// 1:1 aligned with `web-v3/components/conversation/config-pickers.tsx` and `v3-client-design-and-pitfalls.md`.

import Foundation
import MeshCall

// MARK: - Selection Partitioning & Permission Mode Levels

public enum ComposerModeLevel: String, Sendable, Hashable {
    case read
    case plan
    case ask
    case auto
    case all

    /// Lucide-mapped AppSymbol name matching Web v3 `LEVEL_ICON`.
    public var symbolName: String {
        switch self {
        case .read: return "eye"
        case .plan: return "list.clipboard"
        case .ask: return "lock"
        case .auto: return "shield"
        case .all: return "exclamationmark.shield"
        }
    }

    public var isElevatedWarning: Bool {
        self == .all
    }

    /// 1:1 port of `modeLevel(value)` in `web-v3/components/conversation/config-pickers.tsx`.
    public static func resolve(value: String) -> ComposerModeLevel {
        let v = value.lowercased()
        if v.range(of: #"bypass|full|yolo|danger|never|turbo"#, options: .regularExpression) != nil {
            return .all
        }
        if v.range(of: #"plan"#, options: .regularExpression) != nil {
            return .plan
        }
        if v.range(of: #"read|review"#, options: .regularExpression) != nil {
            return .read
        }
        if v.range(of: #"accept|auto|edit|write|agent"#, options: .regularExpression) != nil {
            return .auto
        }
        return .ask
    }
}

public struct ComposerSelectionPartition: Sendable, Equatable {
    public let all: [AAPSelection]
    public let model: AAPSelection?
    public let thought: AAPSelection?
    public let mode: AAPSelection?
    public let rest: [AAPSelection]

    public static func partition(_ selections: [AAPSelection]) -> ComposerSelectionPartition {
        let mode = selections.first(where: isPermissionSelection)
            ?? selections.first(where: { isModeSelection($0) && $0.placement != "overflow" })
        let model = selections.first(where: { $0.id != mode?.id && isModelSelection($0) })
        let thought = selections.first(where: { $0.id != mode?.id && $0.id != model?.id && isThoughtSelection($0) })
        let usedIDs = Set([mode?.id, model?.id, thought?.id].compactMap { $0 })
        let rawRest = selections.filter { !usedIDs.contains($0.id) }
        // Non-toggle selections first, boolean toggles second (matches Web v3 `partitionConfigOptions`).
        let rest = rawRest.filter { !isBooleanToggle($0) } + rawRest.filter { isBooleanToggle($0) }
        return ComposerSelectionPartition(
            all: selections,
            model: model,
            thought: thought,
            mode: mode,
            rest: rest
        )
    }

    public static func isPermissionSelection(_ sel: AAPSelection) -> Bool {
        guard sel.kind != "toggle" else { return false }
        return sel.role == "permission" || (sel.role.isEmpty && sel.id == "permission")
    }

    public static func isModeSelection(_ sel: AAPSelection) -> Bool {
        guard sel.kind != "toggle" else { return false }
        if sel.role == "mode" || sel.role == "permission" { return true }
        return sel.role.isEmpty && (sel.id == "mode" || sel.id == "permission")
    }

    public static func isModelSelection(_ sel: AAPSelection) -> Bool {
        sel.role == "model" || (sel.role.isEmpty && sel.id == "model")
    }

    public static func isThoughtSelection(_ sel: AAPSelection) -> Bool {
        if sel.role == "thought_level" || sel.role == "effort" || sel.role == "reasoning" {
            return true
        }
        return sel.role.isEmpty
            && sel.id.range(of: #"^(effort|reasoning_effort|thought_level)$"#, options: .regularExpression) != nil
    }

    public static func isBooleanToggle(_ sel: AAPSelection) -> Bool {
        if sel.kind == "toggle" { return true }
        return switchPair(for: sel) != nil
    }

    public static func switchPair(for sel: AAPSelection) -> (on: String, off: String)? {
        guard let opts = sel.options, opts.count == 2 else { return nil }
        let onPattern = #"^(true|on|enabled?)$"#
        let offPattern = #"^(false|off|disabled?)$"#
        let onOpt = opts.first {
            $0.value.range(of: onPattern, options: [.regularExpression, .caseInsensitive]) != nil
                || $0.label.range(of: onPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        let offOpt = opts.first {
            $0.value.range(of: offPattern, options: [.regularExpression, .caseInsensitive]) != nil
                || $0.label.range(of: offPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        if let onOpt, let offOpt, onOpt.value != offOpt.value {
            return (onOpt.value, offOpt.value)
        }
        return nil
    }

    public static func currentStringValue(for sel: AAPSelection) -> String {
        sel.stringValue ?? sel.values?.first ?? ""
    }

    public static func currentOption(for sel: AAPSelection) -> AAPSelectionOption? {
        let cur = currentStringValue(for: sel)
        return sel.options?.first(where: { $0.value == cur })
    }

    public static func shortLabel(for sel: AAPSelection) -> String {
        if let opt = currentOption(for: sel) {
            if let short = opt.shortLabel, !short.isEmpty { return short }
            if !opt.label.isEmpty { return opt.label }
        }
        let raw = currentStringValue(for: sel)
        return raw.isEmpty ? sel.label : raw
    }

    public var hasModelSheetContent: Bool {
        model != nil || thought != nil || !rest.isEmpty
    }

    /// Compact label for the top nav bar pill (e.g., `"Opus 4.6"`).
    public var navModelPillLabel: String? {
        guard let model else { return nil }
        let text = Self.shortLabel(for: model)
        return text.isEmpty ? nil : text
    }

    /// Primary label for the expanded composer model chip (e.g., `"Opus 4.6"` + optional `"高"`).
    public var composerModelParts: (model: String, thought: String?)? {
        if let model {
            let m = Self.shortLabel(for: model)
            let t = thought.map { Self.shortLabel(for: $0) }
            let cleanT = (t?.isEmpty == false) ? t : nil
            return (m.isEmpty ? model.label : m, cleanT)
        }
        if let thought {
            return (Self.shortLabel(for: thought), nil)
        }
        if !rest.isEmpty {
            return ("选项", nil)
        }
        return nil
    }

    public var activeModeLevel: ComposerModeLevel? {
        guard let mode else { return nil }
        return ComposerModeLevel.resolve(value: Self.currentStringValue(for: mode))
    }
}

// MARK: - Responsive Chip Layout Solver (1:1 port of Web v3 `resolveChipLayout`)

public struct ComposerChipLayoutResult: Sendable, Equatable {
    public let compactModel: Bool
    public let compactMode: Bool

    public init(compactModel: Bool, compactMode: Bool) {
        self.compactModel = compactModel
        self.compactMode = compactMode
    }
}

public enum ComposerChipLayoutSolver {
    /// Priority:
    /// 1. Keep both Model & Permission full if both fit.
    /// 2. Fold Permission to a single semantic icon first, keeping full Model label intact.
    /// 3. Never fold Model while leaving Permission expanded: if full Model still cannot fit
    ///    beside the Permission icon, fold both to compact circular icons.
    public static func resolve(
        availableWidth: Double,
        hasModel: Bool,
        modelFullWidth: Double,
        hasMode: Bool,
        modeFullWidth: Double,
        iconWidth: Double = 32,
        alwaysCompactMode: Bool = false
    ) -> ComposerChipLayoutResult {
        guard availableWidth > 0 else {
            return ComposerChipLayoutResult(compactModel: false, compactMode: alwaysCompactMode && hasMode)
        }
        let mFull = hasModel ? modelFullWidth : 0
        let pFull = hasMode ? modeFullWidth : 0
        let pIcon = hasMode ? min(iconWidth, pFull > 0 ? pFull : iconWidth) : 0

        if !alwaysCompactMode && mFull + pFull <= availableWidth {
            return ComposerChipLayoutResult(compactModel: false, compactMode: false)
        }
        if hasMode && mFull + pIcon <= availableWidth {
            return ComposerChipLayoutResult(compactModel: false, compactMode: true)
        }
        if !hasMode && mFull <= availableWidth {
            return ComposerChipLayoutResult(compactModel: false, compactMode: false)
        }
        return ComposerChipLayoutResult(compactModel: hasModel, compactMode: hasMode)
    }
}

// MARK: - Slash Command Matching & Parsing

public struct ParsedSlashSubmission: Sendable, Equatable {
    public let command: AAPCommand
    public let args: String?

    public init(command: AAPCommand, args: String?) {
        self.command = command
        self.args = args
    }
}

public enum SlashCommandMatcher {
    /// Extracts the active slash command prefix query when the user is typing `/...` on the first line
    /// without spaces yet (e.g., `"/"` -> `""`, `"/comp"` -> `"comp"`, `"/compact now"` -> `nil`).
    public static func activeQuery(in text: String) -> String? {
        guard text.hasPrefix("/"), !text.contains("\n") else { return nil }
        let afterSlash = text.dropFirst()
        if afterSlash.contains(where: { $0.isWhitespace }) {
            return nil
        }
        return String(afterSlash)
    }

    /// Filters available commands matching `query` (exact prefix hits ranked ahead of substring matches).
    public static func filter(_ commands: [AAPCommand], query: String) -> [AAPCommand] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let enabled = commands.filter { $0.disabled != true }
        guard !q.isEmpty else { return enabled }
        let prefixHits = enabled.filter { cmd in
            cmd.name.lowercased().hasPrefix(q) || (cmd.title?.lowercased().hasPrefix(q) ?? false)
        }
        let prefixIDs = Set(prefixHits.map(\.id))
        let containsHits = enabled.filter { cmd in
            guard !prefixIDs.contains(cmd.id) else { return false }
            return cmd.name.lowercased().contains(q)
                || (cmd.title?.lowercased().contains(q) ?? false)
                || (cmd.description?.lowercased().contains(q) ?? false)
        }
        return prefixHits + containsHits
    }

    /// Parses a committed message like `"/compact keep summary"` into a matching `AAPCommand` + optional `args`.
    public static func parseSubmission(_ text: String, commands: [AAPCommand]) -> ParsedSlashSubmission? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        let body = trimmed.dropFirst()
        guard !body.isEmpty else { return nil }

        let namePart: String
        let argsPart: String?
        if let splitIndex = body.firstIndex(where: { $0.isWhitespace }) {
            namePart = String(body[..<splitIndex])
            let rest = String(body[splitIndex...]).trimmingCharacters(in: .whitespacesAndNewlines)
            argsPart = rest.isEmpty ? nil : rest
        } else {
            namePart = String(body)
            argsPart = nil
        }

        let lower = namePart.lowercased()
        guard let matched = commands.first(where: {
            $0.disabled != true && ($0.name.lowercased() == lower || $0.id.lowercased() == lower)
        }) else {
            return nil
        }
        return ParsedSlashSubmission(command: matched, args: argsPart)
    }
}

// MARK: - Per-Session Composer Draft Persistence

public final class ComposerDraftStore: @unchecked Sendable {
    private let defaults: UserDefaults
    private let keyPrefix: String
    private let lock = NSLock()

    public init(defaults: UserDefaults = .standard, keyPrefix: String = "aa.v3.composerDraft.") {
        self.defaults = defaults
        self.keyPrefix = keyPrefix
    }

    public static func sessionKey(deviceID: String, sessionID: String) -> String {
        "\(deviceID):\(sessionID)"
    }

    public static let newSessionKey = "new"

    public func load(for key: String) -> String {
        lock.lock()
        defer { lock.unlock() }
        return defaults.string(forKey: keyPrefix + key) ?? ""
    }

    public func save(_ text: String, for key: String) {
        lock.lock()
        defer { lock.unlock() }
        let storageKey = keyPrefix + key
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            defaults.removeObject(forKey: storageKey)
        } else {
            defaults.set(text, forKey: storageKey)
        }
    }

    public func clear(for key: String) {
        lock.lock()
        defer { lock.unlock() }
        defaults.removeObject(forKey: keyPrefix + key)
    }
}

// MARK: - Session Context & JSON Export Builder

public struct SessionExportArtifact: Sendable, Equatable {
    public let fileName: String
    public let content: String
    public let estimatedTokens: Int
    public let turnCount: Int

    public init(fileName: String, content: String, estimatedTokens: Int, turnCount: Int) {
        self.fileName = fileName
        self.content = content
        self.estimatedTokens = estimatedTokens
        self.turnCount = turnCount
    }
}

public enum SessionExportBuilder {
    public static func safeFileStem(title: String?, sessionID: String) -> String {
        let base = (title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? sessionID
        let sanitized = base.replacingOccurrences(of: #"[\\/:*?"<>|\s]+"#, with: "_", options: .regularExpression)
        let clipped = String(sanitized.prefix(64)).trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        return clipped.isEmpty ? "conversation" : clipped
    }

    public static func buildPrettyJSON(
        snapshot: JSONValue?,
        session: AAPSession?
    ) -> SessionExportArtifact? {
        let stem = safeFileStem(title: session?.title, sessionID: session?.id ?? "session")
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data: Data?
        if let snapshot {
            data = try? enc.encode(snapshot)
        } else if let session {
            data = try? enc.encode(session)
        } else {
            data = nil
        }
        guard let data, let text = String(data: data, encoding: .utf8) else { return nil }
        let turns = snapshot?["turns"]?.arrayValue?.count ?? session?.turnCount ?? 0
        return SessionExportArtifact(
            fileName: "\(stem).json",
            content: text,
            estimatedTokens: max(1, text.count / 4),
            turnCount: turns
        )
    }

    /// Generates clean, portable Markdown context from the loaded AAP snapshot for sharing or handoff.
    public static func buildContextMarkdown(
        snapshot: JSONValue?,
        session: AAPSession?,
        deviceName: String?,
        includeMetadata: Bool = true,
        includeToolSummary: Bool = true
    ) -> SessionExportArtifact {
        let title = session?.title ?? snapshot?["session"]?["title"]?.stringValue ?? "对话上下文"
        let sessionID = session?.id ?? snapshot?["session"]?["id"]?.stringValue ?? "session"
        let agentName = session?.agent.title ?? session?.agent.id ?? snapshot?["session"]?["agent"]?["id"]?.stringValue
        let cwd = session?.cwd ?? snapshot?["session"]?["cwd"]?.stringValue

        var lines: [String] = []
        lines.append("# \(title)")
        if includeMetadata {
            lines.append("")
            if let agentName, !agentName.isEmpty { lines.append("- Agent: `\(agentName)`") }
            if let deviceName, !deviceName.isEmpty { lines.append("- 设备: \(deviceName)") }
            if let cwd, !cwd.isEmpty { lines.append("- 工作目录: `\(cwd)`") }
            lines.append("- 对话 ID: `\(sessionID)`")
        }

        let turns = snapshot?["turns"]?.arrayValue ?? []
        var extractedTurns = 0
        for turn in turns {
            guard let items = turn["items"]?.arrayValue else { continue }
            var turnSections: [String] = []
            for item in items {
                let kind = item["kind"]?.stringValue ?? item["type"]?.stringValue ?? ""
                switch kind {
                case "user_message", "user":
                    let text = extractTextParts(from: item)
                    if !text.isEmpty {
                        turnSections.append("## User\n\n\(text)")
                    }
                case "assistant_message", "assistant", "message":
                    let role = item["role"]?.stringValue?.lowercased()
                    let heading = role == "user" ? "## User" : "## Assistant"
                    let text = extractTextParts(from: item)
                    if !text.isEmpty {
                        turnSections.append("\(heading)\n\n\(text)")
                    }
                case "tool_call", "tool":
                    if includeToolSummary {
                        let name = item["name"]?.stringValue ?? item["title"]?.stringValue ?? "tool"
                        let status = item["status"]?.stringValue ?? ""
                        let summary = item["summary"]?.stringValue
                        var line = "> Tool `\(name)`"
                        if !status.isEmpty { line += " (\(status))" }
                        if let summary, !summary.isEmpty { line += ": \(summary)" }
                        turnSections.append(line)
                    }
                default:
                    if let text = item["text"]?.stringValue, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        turnSections.append(text)
                    }
                }
            }
            if !turnSections.isEmpty {
                extractedTurns += 1
                lines.append("")
                lines.append(contentsOf: turnSections)
            }
        }

        let markdown = lines.joined(separator: "\n") + "\n"
        let stem = safeFileStem(title: title, sessionID: sessionID)
        return SessionExportArtifact(
            fileName: "\(stem)-context.md",
            content: markdown,
            estimatedTokens: max(1, markdown.count / 4),
            turnCount: extractedTurns
        )
    }

    private static func extractTextParts(from item: JSONValue) -> String {
        if let direct = item["text"]?.stringValue, !direct.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return direct.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let parts = item["parts"]?.arrayValue ?? item["content"]?.arrayValue ?? []
        var chunks: [String] = []
        for part in parts {
            let pType = part["type"]?.stringValue ?? ""
            if pType == "text", let t = part["text"]?.stringValue, !t.isEmpty {
                chunks.append(t)
            } else if pType == "file_ref", let path = part["path"]?.stringValue {
                chunks.append("[File: \(path)]")
            } else if pType == "attachment", let name = part["name"]?.stringValue ?? part["path"]?.stringValue {
                chunks.append("[Attachment: \(name)]")
            } else if let t = part["text"]?.stringValue, !t.isEmpty {
                chunks.append(t)
            }
        }
        return chunks.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
