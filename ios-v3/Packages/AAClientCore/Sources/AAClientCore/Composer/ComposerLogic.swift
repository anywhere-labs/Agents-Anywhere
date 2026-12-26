// Pure business logic for the v3 Composer, Slash Commands, Responsive Chip Layout,
// Per-Session Draft Persistence, and Session Context Export.
// 1:1 aligned with `web-v3/components/conversation/config-pickers.tsx` and `v3-client-design-and-pitfalls.md`.

import Foundation
import MeshCall

// MARK: - Adaptive Composer Placeholder Policy

public enum ComposerPlaceholderPolicy {
    /// Width-adaptive placeholder candidates when the composer is ready for input,
    /// ordered from fullest to shortest so narrow phones, collapsed pills, and larger
    /// Dynamic Type sizes step down cleanly without awkwardly clipping mid-phrase.
    public static func readyCandidates(agentLabel: String) -> [String] {
        let trimmed = agentLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let shortest = trimmed.isEmpty ? "发消息…" : "\(trimmed)…"
        return [
            "@ 添加上下文，/调用技能与指令",
            "@ 添加上下文，/调用指令",
            "@ 上下文，/指令",
            shortest,
        ]
    }
}

// MARK: - Outgoing Message Parts Ordering

public enum ComposerMessageParts {
    /// Builds outgoing AAP content parts in canonical cross-client order (Web / Desktop / Android / iOS):
    /// compiled prompt text first (when non-empty), followed by attachment / file_ref parts.
    /// Keeping text before attachments prevents Codex `thread.preview` from starting with
    /// attachment paths such as `@/Users/.../.agents-anywhere/attachments/...`.
    public static func build(
        text: String,
        attachments: [AAPContentPart]
    ) -> [AAPContentPart] {
        var parts: [AAPContentPart] = []
        parts.reserveCapacity((text.isEmpty ? 0 : 1) + attachments.count)
        if !text.isEmpty {
            parts.append(.text(text))
        }
        parts.append(contentsOf: attachments)
        return parts
    }
}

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

    /// 1:1 port of `modeLevel(value, tone)` in `web-v3/components/conversation/config-pickers.tsx`.
    public static func resolve(value: String, tone: String? = nil) -> ComposerModeLevel {
        let v = value.lowercased()
        if tone == "danger" { return .all }
        if tone == "warning" {
            return v.range(of: #"bypass|full|yolo|danger|never|turbo"#, options: .regularExpression) != nil ? .all : .auto
        }
        if v.range(of: #"request[-_]?review"#, options: .regularExpression) != nil {
            return .ask
        }
        if v.range(of: #"plan"#, options: .regularExpression) != nil {
            return .plan
        }
        if v.range(of: #"read|review"#, options: .regularExpression) != nil {
            return .read
        }
        if tone == "default" || tone == "accent" || tone == "success" {
            if v.range(of: #"accept|auto|edit|write|agent|bypass"#, options: .regularExpression) != nil {
                return .auto
            }
            return .ask
        }
        if v.range(of: #"bypass|full|yolo|danger|never|turbo"#, options: .regularExpression) != nil {
            return .all
        }
        if v.range(of: #"accept|auto|edit|write|agent"#, options: .regularExpression) != nil {
            return .auto
        }
        return .ask
    }

    public static func isElevatedWarning(
        value: String,
        choiceTone: String? = nil,
        optionTone: String? = nil,
        anyOptionHasTone: Bool = false
    ) -> Bool {
        let tone = choiceTone ?? optionTone
        if tone == "danger" || tone == "warning" { return true }
        if tone == "default" || tone == "accent" || tone == "success" { return false }
        if anyOptionHasTone { return false }
        return resolve(value: value) == .all
    }
}

public struct ComposerSelectionPartition: Sendable, Equatable {
    public let all: [AAPSelection]
    public let model: AAPSelection?
    public let thought: AAPSelection?
    public let mode: AAPSelection?
    public let rest: [AAPSelection]

    public static func partition(_ selections: [AAPSelection]) -> ComposerSelectionPartition {
        // 1:1 with `mapAapSelectionsToConfig` in `web-v3/lib/aap/timeline-adapter.ts`: skip empty non-toggle selections.
        let nonEmpty = selections.filter { sel in
            if sel.kind == "toggle" { return true }
            let hasOpts = !(sel.options ?? []).isEmpty
            let hasCur = !currentStringValue(for: sel).isEmpty
            let hasVals = !(sel.values ?? []).isEmpty
            return hasOpts || hasCur || hasVals
        }
        let mode = nonEmpty.first(where: isPermissionSelection)
            ?? nonEmpty.first(where: { isModeSelection($0) && $0.placement != "overflow" })
        let model = nonEmpty.first(where: { $0.id != mode?.id && isModelSelection($0) })
        let thought = nonEmpty.first(where: { $0.id != mode?.id && $0.id != model?.id && isThoughtSelection($0) })
        let usedIDs = Set([mode?.id, model?.id, thought?.id].compactMap { $0 })
        let rawRest = nonEmpty.filter { !usedIDs.contains($0.id) }
        // Non-toggle selections first, boolean toggles second (matches Web v3 `partitionConfigOptions`).
        let rest = rawRest.filter { !isBooleanToggle($0) } + rawRest.filter { isBooleanToggle($0) }
        return ComposerSelectionPartition(
            all: nonEmpty,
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

    /// 1:1 port of `modelName` + `cleanModelDisplayName` in `web-v3/components/conversation/config-pickers.tsx`
    /// and `web-v3/lib/providers/vendor-models.ts`:
    /// - Strips trailing `(recommended)` / `(latest)` and ` · routing group`.
    /// - Strips raw provider/gateway wrappers when an agent echoes a bare prefixed ID (no whitespace),
    ///   while keeping human-friendly display names intact.
    public static func cleanModelName(_ raw: String) -> String {
        let strippedSuffix = raw.replacingOccurrences(
            of: #"\s*\((recommended|latest)\)\s*$"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !strippedSuffix.isEmpty else { return strippedSuffix }
        if strippedSuffix.rangeOfCharacter(from: .whitespacesAndNewlines) != nil {
            return strippedSuffix.replacingOccurrences(
                of: #"\s*·\s*routing group\s*$"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            ).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let wrapperPatterns = [
            #"^custom_provider:magpie/"#,
            #"^custom_provider:[^/]+/"#,
            #"^magpie/"#,
            #"^auto/"#,
            #"^group/"#,
            #"^aa-[a-z0-9._-]+/"#,
            #"^aa-[a-z0-9._-]+~"#,
        ]
        var cleaned = strippedSuffix
        for _ in 0..<4 {
            var changed = false
            for pattern in wrapperPatterns {
                let next = cleaned.replacingOccurrences(
                    of: pattern,
                    with: "",
                    options: [.regularExpression, .caseInsensitive]
                )
                if next != cleaned {
                    cleaned = next
                    changed = true
                }
            }
            if !changed { break }
        }
        return cleaned
    }

    public static func displayLabel(for sel: AAPSelection, emptyFallback: String? = nil) -> String {
        if let opt = currentOption(for: sel), !opt.label.isEmpty {
            return opt.label
        }
        let raw = currentStringValue(for: sel)
        if !raw.isEmpty {
            if raw == "default" && isModelSelection(sel) {
                return emptyFallback ?? "默认模型"
            }
            return raw
        }
        return emptyFallback ?? (isModelSelection(sel) ? "默认模型" : "—")
    }

    /// Backwards-compatible alias for `displayLabel(for:)`.
    public static func shortLabel(for sel: AAPSelection) -> String {
        displayLabel(for: sel)
    }

    public var hasModelSheetContent: Bool {
        model != nil || thought != nil || !rest.isEmpty
    }

    /// Compact label for the top nav bar pill (1:1 with Web v3 `resolveConfigPickerSummary`).
    public var navModelPillLabel: String? {
        guard let model else { return nil }
        if let opt = Self.currentOption(for: model), !opt.label.isEmpty {
            return Self.cleanModelName(opt.label)
        }
        let raw = Self.currentStringValue(for: model)
        return raw.isEmpty ? nil : Self.cleanModelName(raw)
    }

    /// 1:1 port of `resolveConfigPickerSummary` in `web-v3/components/conversation/config-pickers.tsx`:
    /// - Strips trailing `(recommended)` / `(latest)` from the active model option label.
    /// - Falls back to `defaultModelLabel` ("默认模型") when `model` has no active value, or `agentLabel` when no model option exists.
    /// - Omits thought level on the chip when its value is `"default"`.
    public func composerModelParts(
        agentLabel: String = "Agent",
        defaultModelLabel: String = "默认模型"
    ) -> (model: String, thought: String?)? {
        guard hasModelSheetContent else { return nil }
        let modelText: String
        if let model {
            if let cur = Self.currentOption(for: model), !cur.label.isEmpty {
                modelText = Self.cleanModelName(cur.label)
            } else {
                let raw = Self.currentStringValue(for: model)
                modelText = (raw.isEmpty || raw == "default") ? defaultModelLabel : Self.cleanModelName(raw)
            }
        } else {
            modelText = agentLabel
        }
        let thoughtText: String? = {
            guard let thought, let cur = Self.currentOption(for: thought) else { return nil }
            guard cur.value != "default", !cur.label.isEmpty else { return nil }
            return cur.label
        }()
        return (modelText, thoughtText)
    }

    /// Convenience accessor using default fallback labels.
    public var composerModelParts: (model: String, thought: String?)? {
        composerModelParts()
    }

    public var activeModeLevel: ComposerModeLevel? {
        guard let mode else { return nil }
        let opt = Self.currentOption(for: mode)
        return ComposerModeLevel.resolve(value: Self.currentStringValue(for: mode), tone: opt?.tone ?? mode.tone)
    }

    public static func isModeWarning(_ mode: AAPSelection) -> Bool {
        let cur = currentStringValue(for: mode)
        let opt = currentOption(for: mode)
        let anyTone = (mode.options ?? []).contains(where: { $0.tone != nil })
        return ComposerModeLevel.isElevatedWarning(
            value: cur,
            choiceTone: opt?.tone,
            optionTone: mode.tone,
            anyOptionHasTone: anyTone
        )
    }

    /// Groups options consecutively by `option.group` (1:1 with Web v3 `Radio` in `config-pickers.tsx`).
    public static func groupedOptions(for sel: AAPSelection) -> [(name: String?, items: [AAPSelectionOption])] {
        var groups: [(name: String?, items: [AAPSelectionOption])] = []
        for opt in sel.options ?? [] {
            if let last = groups.last, last.name == opt.group {
                groups[groups.count - 1].items.append(opt)
            } else {
                groups.append((name: opt.group, items: [opt]))
            }
        }
        return groups
    }
}

// MARK: - Pre-Session Selection Overrides & Diff (1:1 with `web-v3/lib/workbench/prepared-agent.ts`)

public enum ComposerSelectionDiff {
    private static let dependentEffortIDs: Set<String> = ["effort", "reasoning_effort", "thought_level", "thinking"]
    private static let dependentEffortRoles: Set<String> = ["effort", "thought_level", "reasoning"]

    /// Updates ephemeral `/new` draft picks; changing `model` clears stale dependent effort/thinking picks.
    public static func applyDraftPick(
        _ prev: [String: JSONValue],
        id: String,
        value: JSONValue,
        selections: [AAPSelection] = []
    ) -> [String: JSONValue] {
        var next = prev
        next[id] = value
        let picked = selections.first(where: { $0.id == id })
        let isModel = picked.map(ComposerSelectionPartition.isModelSelection) ?? (id == "model")
        if isModel {
            for key in Array(next.keys) where key != id {
                let candidate = selections.first(where: { $0.id == key })
                if dependentEffortIDs.contains(key) || (candidate != nil && dependentEffortRoles.contains(candidate!.role)) {
                    next.removeValue(forKey: key)
                }
            }
        }
        return next
    }

    /// Prunes draft picks whose selection ID disappeared or whose value(s) are no longer offered.
    public static func pruneDraftPicks(
        _ picks: [String: JSONValue],
        against selections: [AAPSelection]
    ) -> [String: JSONValue] {
        let byID = Dictionary(uniqueKeysWithValues: selections.map { ($0.id, $0) })
        var out: [String: JSONValue] = [:]
        for (id, value) in picks {
            guard let sel = byID[id], sel.disabled != true else { continue }
            if sel.kind == "multi" {
                guard let arr = value.arrayValue else { continue }
                let allowed = Set((sel.options ?? []).map(\.value))
                let filtered = arr.compactMap(\.stringValue).filter { allowed.isEmpty || allowed.contains($0) }
                if !filtered.isEmpty || arr.isEmpty {
                    out[id] = .array(filtered.map { .string($0) })
                }
            } else if sel.kind == "toggle" {
                if value.boolValue != nil || value.stringValue == "true" || value.stringValue == "false" {
                    out[id] = value
                }
            } else if let str = value.stringValue {
                let opts = sel.options ?? []
                if opts.isEmpty || opts.contains(where: { $0.value == str }) {
                    out[id] = value
                }
            }
        }
        return out
    }

    /// Applies draft user picks onto the agent's reported selections without mutating disabled or unsupported values.
    public static func withPicks(
        _ selections: [AAPSelection],
        picks: [String: JSONValue]
    ) -> [AAPSelection] {
        selections.map { sel in
            guard sel.disabled != true, let picked = picks[sel.id] else { return sel }
            var copy = sel
            if sel.kind == "multi" {
                guard let arr = picked.arrayValue else { return sel }
                let allowed = Set((sel.options ?? []).map(\.value))
                let filtered = arr.compactMap(\.stringValue).filter { allowed.contains($0) }
                copy.values = filtered
                copy.value = .string(filtered.joined(separator: ","))
                return copy
            }
            if sel.kind == "toggle" {
                let boolVal: Bool? = {
                    if let b = picked.boolValue { return b }
                    if picked.stringValue == "true" { return true }
                    if picked.stringValue == "false" { return false }
                    return nil
                }()
                if let boolVal {
                    copy.value = .bool(boolVal)
                }
                return copy
            }
            if let str = picked.stringValue,
               (sel.options ?? []).contains(where: { $0.value == str }) {
                copy.value = .string(str)
            }
            return copy
        }
    }

    /// Returns only selections that differ from `baseline`, appeared dynamically, or were explicitly picked.
    public static func changedPicks(
        baseline: [AAPSelection],
        shown: [AAPSelection],
        explicitPicks: [String: JSONValue]? = nil
    ) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        for sel in shown {
            guard sel.disabled != true else { continue }
            let was = baseline.first(where: { $0.id == sel.id })
            let explicit = explicitPicks?[sel.id] != nil
            if sel.kind == "multi" {
                let prev = was.map { $0.values ?? ($0.stringValue.map { [$0] } ?? []) }
                let next = sel.values ?? (sel.stringValue.map { [$0] } ?? [])
                if explicit || prev == nil || prev != next {
                    out[sel.id] = .array(next.map { .string($0) })
                }
            } else if sel.kind == "toggle" {
                let prev = was?.boolValue
                let next = sel.boolValue ?? false
                if explicit || was == nil || prev != next {
                    out[sel.id] = .bool(next)
                }
            } else {
                let prev = was.map(ComposerSelectionPartition.currentStringValue)
                let next = ComposerSelectionPartition.currentStringValue(for: sel)
                let validEmpty = next.isEmpty && (sel.options ?? []).contains(where: { $0.value == "" })
                if (explicit || was == nil || prev != next), (!next.isEmpty || validEmpty) {
                    out[sel.id] = .string(next)
                }
            }
        }
        return out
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
    /// 1:1 port of `commandToken` in `web-v3/components/conversation/composer.tsx`:
    /// Matches `/`, `/comp`, `/git:commit`, but NOT file paths like `/Users/foo`.
    public static func activeQuery(in text: String) -> String? {
        guard text.hasPrefix("/"),
              text.range(of: #"^/([A-Za-z][A-Za-z0-9_:.-]*)?$"#, options: .regularExpression) != nil
        else { return nil }
        return String(text.dropFirst())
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
    public static let canonicalPrefix = "composer.draft."
    public static let legacyPrefix = "aa.v3.composerDraft."

    private let config: any LocalConfigDomain
    private let keyPrefix: String

    public init(
        config: any LocalConfigDomain = LocalConfigService(storage: InMemoryKvStorage()),
        keyPrefix: String = ComposerDraftStore.canonicalPrefix
    ) {
        self.config = config
        self.keyPrefix = keyPrefix
    }

    public static func sessionKey(deviceID: String, sessionID: String) -> String {
        "\(deviceID):\(sessionID)"
    }

    public static let newSessionKey = "new"

    private func configKey(for key: String) -> ConfigKey<String> {
        ConfigKey<String>.dynamicString(
            prefix: keyPrefix,
            suffix: key,
            defaultValue: "",
            legacyKeys: ["\(Self.legacyPrefix)\(key)"]
        )
    }

    public func load(for key: String) -> String {
        config.get(configKey(for: key))
    }

    public func save(_ text: String, for key: String) {
        let draftKey = configKey(for: key)
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            config.remove(draftKey)
        } else {
            config.set(draftKey, text)
        }
    }

    public func clear(for key: String) {
        config.remove(configKey(for: key))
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
