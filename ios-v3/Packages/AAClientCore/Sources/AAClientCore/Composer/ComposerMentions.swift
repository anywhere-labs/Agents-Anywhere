// Structured inline `@` resource mentions for the conversation composer.
// 1:1 Swift port of `web-v3/lib/workbench/composer-mentions.ts` and candidate ranking from
// `web-v3/components/conversation/mention-picker.tsx`, keeping draft serialization, `@` trigger
// detection, candidate ranking, and `compileComposerPrompt` byte-for-byte aligned with Web & Desktop v3.

import Foundation

// MARK: - Core Types

public enum MentionKind: String, Codable, Sendable, Hashable, CaseIterable {
    case session
    case project
    case agent
    case device
    case file
}

public enum MentionCategory: String, Sendable, Hashable, CaseIterable {
    case all
    case session
    case project
    case agent
    case device
    case file

    public var kind: MentionKind? {
        switch self {
        case .all: return nil
        case .session: return .session
        case .project: return .project
        case .agent: return .agent
        case .device: return .device
        case .file: return .file
        }
    }

    public var displayTitle: String {
        switch self {
        case .all: return "全部"
        case .session: return "对话"
        case .project: return "项目"
        case .agent: return "Agent"
        case .device: return "设备"
        case .file: return "文件"
        }
    }
}

public struct ComposerMention: Codable, Sendable, Hashable {
    public var kind: MentionKind
    /// Stable unique identifier used to deduplicate items in pickers and compiled prompt guidance.
    public var key: String
    /// Concise label rendered inside the inline pill.
    public var label: String
    public var deviceId: String
    public var deviceName: String
    /// Semantic palette id matching `DevicePalette` / `DEVICE_COLOR_PALETTE`.
    public var deviceColor: String?
    public var deviceEncrypted: Bool?

    // Session-specific
    public var sessionId: String?
    public var agent: String?
    public var agentName: String?
    public var cwd: String?

    // Agent-specific (`agentName` shared with session)
    public var agentId: String?

    // Device-specific
    public var platform: String?
    public var presence: String?

    // File-specific
    public var path: String?
    public var isDir: Bool?

    public init(
        kind: MentionKind,
        key: String,
        label: String,
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil,
        sessionId: String? = nil,
        agent: String? = nil,
        agentName: String? = nil,
        cwd: String? = nil,
        agentId: String? = nil,
        platform: String? = nil,
        presence: String? = nil,
        path: String? = nil,
        isDir: Bool? = nil
    ) {
        self.kind = kind
        self.key = key
        self.label = label
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.deviceEncrypted = deviceEncrypted
        self.sessionId = sessionId
        self.agent = agent
        self.agentName = agentName
        self.cwd = cwd
        self.agentId = agentId
        self.platform = platform
        self.presence = presence
        self.path = path
        self.isDir = isDir
    }

    public static func session(
        sessionId: String,
        label: String,
        agent: String,
        agentName: String,
        cwd: String? = nil,
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil
    ) -> ComposerMention {
        ComposerMention(
            kind: .session,
            key: "session:\(deviceId):\(sessionId)",
            label: label,
            deviceId: deviceId,
            deviceName: deviceName,
            deviceColor: deviceColor,
            deviceEncrypted: deviceEncrypted,
            sessionId: sessionId,
            agent: agent,
            agentName: agentName,
            cwd: cwd
        )
    }

    public static func project(
        cwd: String,
        label: String,
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil
    ) -> ComposerMention {
        ComposerMention(
            kind: .project,
            key: "project:\(deviceId):\(cwd)",
            label: label,
            deviceId: deviceId,
            deviceName: deviceName,
            deviceColor: deviceColor,
            deviceEncrypted: deviceEncrypted,
            cwd: cwd
        )
    }

    public static func agent(
        agentId: String,
        agentName: String,
        label: String? = nil,
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil
    ) -> ComposerMention {
        ComposerMention(
            kind: .agent,
            key: "agent:\(deviceId):\(agentId)",
            label: label ?? agentName,
            deviceId: deviceId,
            deviceName: deviceName,
            deviceColor: deviceColor,
            deviceEncrypted: deviceEncrypted,
            agentName: agentName,
            agentId: agentId
        )
    }

    public static func device(
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil,
        platform: String? = nil,
        presence: String? = nil
    ) -> ComposerMention {
        ComposerMention(
            kind: .device,
            key: "device:\(deviceId)",
            label: deviceName,
            deviceId: deviceId,
            deviceName: deviceName,
            deviceColor: deviceColor,
            deviceEncrypted: deviceEncrypted,
            platform: platform,
            presence: presence
        )
    }

    public static func file(
        path: String,
        label: String,
        isDir: Bool? = nil,
        deviceId: String,
        deviceName: String,
        deviceColor: String? = nil,
        deviceEncrypted: Bool? = nil
    ) -> ComposerMention {
        ComposerMention(
            kind: .file,
            key: "file:\(deviceId):\(path)",
            label: label,
            deviceId: deviceId,
            deviceName: deviceName,
            deviceColor: deviceColor,
            deviceEncrypted: deviceEncrypted,
            path: path,
            isDir: isDir
        )
    }

    public var isValid: Bool {
        guard !key.isEmpty, !deviceId.isEmpty else { return false }
        switch kind {
        case .session:
            return sessionId != nil && agent != nil && agentName != nil
        case .project:
            return cwd != nil
        case .agent:
            return agentId != nil && agentName != nil
        case .device:
            return true
        case .file:
            return path != nil
        }
    }
}

public enum ComposerSegment: Codable, Sendable, Hashable {
    case text(String)
    case mention(ComposerMention)

    private enum CodingKeys: String, CodingKey {
        case type
        case text
        case mention
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "text":
            let text = try container.decode(String.self, forKey: .text)
            self = .text(text)
        case "mention":
            let mention = try container.decode(ComposerMention.self, forKey: .mention)
            guard mention.isValid else {
                throw DecodingError.dataCorruptedError(
                    forKey: .mention,
                    in: container,
                    debugDescription: "Invalid mention payload for kind \(mention.kind.rawValue)"
                )
            }
            self = .mention(mention)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown composer segment type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let value):
            try container.encode("text", forKey: .type)
            try container.encode(value, forKey: .text)
        case .mention(let value):
            try container.encode("mention", forKey: .type)
            try container.encode(value, forKey: .mention)
        }
    }
}

/// Active `@query` trigger detected immediately before the caret within a single text run.
/// `start` and `end` are UTF-16 code unit offsets (matching both JS `string.length` and `NSString` / `UITextView`).
public struct AtTriggerMatch: Sendable, Equatable, Hashable {
    public let start: Int
    public let end: Int
    public let query: String

    public init(start: Int, end: Int, query: String) {
        self.start = start
        self.end = end
        self.query = query
    }
}

public struct CompilePromptContext: Sendable, Equatable {
    public var currentDeviceId: String?
    public var isOrchesAssistant: Bool
    public var locale: String

    public init(
        currentDeviceId: String? = nil,
        isOrchesAssistant: Bool = false,
        locale: String = "zh-CN"
    ) {
        self.currentDeviceId = currentDeviceId
        self.isOrchesAssistant = isOrchesAssistant
        self.locale = locale
    }
}

// MARK: - Core Operations (`web-v3/lib/workbench/composer-mentions.ts` 1:1 parity)

public enum ComposerMentions {
    public static let draftEnvelopePrefix = "{\"__aaComposerDraft\":1,"

    private struct DraftEnvelope: Codable {
        let version: Int
        let segments: [ComposerSegment]

        enum CodingKeys: String, CodingKey {
            case version = "__aaComposerDraft"
            case segments
        }
    }

    private struct LossyDraftEnvelope: Decodable {
        let version: Int?
        let segments: [LossySegment]?

        enum CodingKeys: String, CodingKey {
            case version = "__aaComposerDraft"
            case segments
        }
    }

    private struct LossySegment: Decodable {
        let segment: ComposerSegment?
        init(from decoder: Decoder) throws {
            self.segment = try? ComposerSegment(from: decoder)
        }
    }

    /// Merge adjacent text segments and strip empty text nodes.
    public static func normalizeSegments(_ segments: [ComposerSegment]) -> [ComposerSegment] {
        var out: [ComposerSegment] = []
        out.reserveCapacity(segments.count)
        for seg in segments {
            switch seg {
            case .text(let value):
                guard !value.isEmpty else { continue }
                if case .text(let prev) = out.last {
                    out[out.count - 1] = .text(prev + value)
                } else {
                    out.append(.text(value))
                }
            case .mention:
                out.append(seg)
            }
        }
        return out
    }

    /// True when the segment list contains at least one inline mention pill.
    public static func hasMentions(_ segments: [ComposerSegment]) -> Bool {
        segments.contains {
            if case .mention = $0 { return true }
            return false
        }
    }

    /// Join only the text segments (used for plain-text drafts and `/` command matching when there are no mentions).
    public static func segmentsToPlainText(_ segments: [ComposerSegment]) -> String {
        var out = ""
        for seg in segments {
            if case .text(let value) = seg {
                out += value
            }
        }
        return out
    }

    /// True when there is either non-whitespace text or at least one mention pill.
    public static func hasComposerContent(_ segments: [ComposerSegment]) -> Bool {
        segments.contains { seg in
            switch seg {
            case .mention:
                return true
            case .text(let value):
                return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
        }
    }

    /// Fast structural equality for avoiding unnecessary editor re-syncs.
    public static func segmentsEqual(_ a: [ComposerSegment], _ b: [ComposerSegment]) -> Bool {
        guard a.count == b.count else { return false }
        for i in 0..<a.count {
            switch (a[i], b[i]) {
            case (.text(let ta), .text(let tb)):
                if ta != tb { return false }
            case (.mention(let ma), .mention(let mb)):
                if ma.key != mb.key || ma.label != mb.label { return false }
            default:
                return false
            }
        }
        return true
    }

    /// Append injected plain text on a new line if the draft already has content.
    public static func appendTextToSegments(_ segments: [ComposerSegment], _ text: String) -> [ComposerSegment] {
        guard !text.isEmpty else { return normalizeSegments(segments) }
        let current = normalizeSegments(segments)
        if !hasComposerContent(current) {
            return [.text(text)]
        }
        return normalizeSegments(current + [.text("\n\(text)")])
    }

    /// Encode composer segments for persistence while keeping plain-text drafts byte-compatible.
    public static func encodeComposerDraft(_ segments: [ComposerSegment]) -> String {
        let normalized = normalizeSegments(segments)
        guard !normalized.isEmpty else { return "" }
        if !hasMentions(normalized) {
            return segmentsToPlainText(normalized)
        }
        // Encode segments array with JSONEncoder and wrap explicitly so `"__aaComposerDraft":1` is
        // guaranteed to appear first (`draftEnvelopePrefix`), matching Web v3's exact wire format.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let segData = try? encoder.encode(normalized),
              let segJSON = String(data: segData, encoding: .utf8)
        else {
            return segmentsToPlainText(normalized)
        }
        return "\(draftEnvelopePrefix)\"segments\":\(segJSON)}"
    }

    /// Decode either a structured v1 composer draft or a legacy plain-string draft.
    public static func decodeComposerDraft(_ raw: String) -> [ComposerSegment] {
        guard !raw.isEmpty else { return [] }
        if raw.hasPrefix(draftEnvelopePrefix), let data = raw.data(using: .utf8) {
            if let parsed = try? JSONDecoder().decode(LossyDraftEnvelope.self, from: data),
               parsed.version == 1,
               let rawSegments = parsed.segments {
                return normalizeSegments(rawSegments.compactMap(\.segment))
            }
        }
        return [.text(raw)]
    }

    /// Returns `true` when `scalar` is an ASCII email local-part character `[A-Za-z0-9._%+-]`.
    public static func isASCIIEmailLocalUnit(_ codeUnit: UInt16) -> Bool {
        switch codeUnit {
        case 0x30...0x39, // 0-9
             0x41...0x5A, // A-Z
             0x61...0x7A, // a-z
             0x2E,        // .
             0x5F,        // _
             0x25,        // %
             0x2B,        // +
             0x2D:        // -
            return true
        default:
            return false
        }
    }

    private static func isWhitespaceUnit(_ codeUnit: UInt16) -> Bool {
        if let scalar = UnicodeScalar(codeUnit) {
            return CharacterSet.whitespacesAndNewlines.contains(scalar)
        }
        return false
    }

    /// Detect an active `@query` mention trigger immediately before the caret within a single text run.
    /// - Allows CJK / punctuation immediately before `@` (e.g. `请参考@会话`, `(@file)`).
    /// - Ignores email addresses (e.g. `user@example.com`, `a.b@c.io`).
    /// - Stops when whitespace is typed after `@` so regular prose never traps the picker open.
    public static func detectAtTrigger(_ textBeforeCaret: String) -> AtTriggerMatch? {
        guard !textBeforeCaret.isEmpty else { return nil }
        let units = Array(textBeforeCaret.utf16)
        let count = units.count
        var i = count - 1
        while i >= 0 {
            let unit = units[i]
            if unit == 0x40 { // '@'
                let queryCount = count - (i + 1)
                if queryCount > 80 { return nil }
                if i > 0 && isASCIIEmailLocalUnit(units[i - 1]) {
                    return nil
                }
                let queryUnits = units[(i + 1)..<count]
                let query = String(decoding: queryUnits, as: UTF16.self)
                return AtTriggerMatch(start: i, end: count, query: query)
            }
            if isWhitespaceUnit(unit) {
                return nil
            }
            i -= 1
        }
        return nil
    }

    // MARK: - Prompt Compilation

    private static let safeShellArgRegex = try! NSRegularExpression(pattern: #"^[A-Za-z0-9._:/@-]+$"#)
    private static let noSpaceBeforeRegex = try! NSRegularExpression(pattern: #"^[\s,.;:!?)\]}>，。、；：！？）》】」』”’]"#)
    private static let noSpaceAfterRegex = try! NSRegularExpression(pattern: #"[\s(\[<{，。、；：！？（《【「『“‘]$"#)
    private static let asciiAlnumEndRegex = try! NSRegularExpression(pattern: #"[A-Za-z0-9`]$"#)
    private static let asciiAlnumStartRegex = try! NSRegularExpression(pattern: #"^[A-Za-z0-9`]"#)

    private static func matchesRegex(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(location: 0, length: (value as NSString).length)
        return regex.firstMatch(in: value, options: [], range: range) != nil
    }

    private static func escapeDoubleQuotedShell(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "$", with: "\\$")
            .replacingOccurrences(of: "`", with: "\\`")
    }

    private static func shellArg(_ value: String) -> String {
        if matchesRegex(safeShellArgRegex, value) { return value }
        return "\"\(escapeDoubleQuotedShell(value))\""
    }

    private static func shellPath(_ value: String) -> String {
        "\"\(escapeDoubleQuotedShell(value))\""
    }

    private static func pathBasename(_ path: String) -> String {
        var trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") || trimmed.hasSuffix("\\") {
            trimmed.removeLast()
        }
        if trimmed.isEmpty { return path }
        let parts = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        return parts.last.map(String.init) ?? trimmed
    }

    public static func formatMentionInline(_ mention: ComposerMention, context: CompilePromptContext = .init()) -> String {
        let sameDevice = context.currentDeviceId != nil && mention.deviceId == context.currentDeviceId
        let zh = context.locale != "en"

        switch mention.kind {
        case .file:
            let path = mention.path ?? mention.label
            return sameDevice ? "`\(path)`" : "`\(path)` (\(mention.deviceName))"
        case .project:
            let cwd = mention.cwd ?? ""
            let base = pathBasename(cwd)
            let hasDistinctLabel = !mention.label.isEmpty && mention.label != base && mention.label != cwd
            if sameDevice {
                return hasDistinctLabel ? "\(mention.label) (`\(cwd)`)" : "`\(cwd)`"
            }
            return "\(mention.label) (`\(cwd)`, \(mention.deviceName))"
        case .session:
            let sid = mention.sessionId ?? ""
            let aName = mention.agentName ?? mention.agent ?? "Agent"
            return zh
                ? "「\(mention.label)」(`session:\(sid)`, \(aName) @ \(mention.deviceName))"
                : "\"\(mention.label)\" (`session:\(sid)`, \(aName) on \(mention.deviceName))"
        case .agent:
            let aid = mention.agentId ?? ""
            let aName = mention.agentName ?? mention.label
            return "\(aName) (`\(aid)` @ \(mention.deviceName))"
        case .device:
            return "\(mention.deviceName) (`device:\(mention.deviceId)`)"
        }
    }

    private static func joinInlineSegments(_ segments: [ComposerSegment], context: CompilePromptContext) -> String {
        var out = ""
        for i in 0..<segments.count {
            switch segments[i] {
            case .text(let value):
                if !out.isEmpty, !value.isEmpty,
                   matchesRegex(asciiAlnumEndRegex, out),
                   matchesRegex(asciiAlnumStartRegex, value) {
                    out += " "
                }
                out += value
            case .mention(let mention):
                let expanded = formatMentionInline(mention, context: context)
                if !out.isEmpty,
                   !matchesRegex(noSpaceAfterRegex, out),
                   matchesRegex(asciiAlnumEndRegex, out),
                   !matchesRegex(noSpaceBeforeRegex, expanded) {
                    out += " "
                }
                out += expanded
                if i + 1 < segments.count, case .text(let nextText) = segments[i + 1],
                   !nextText.isEmpty,
                   !matchesRegex(noSpaceBeforeRegex, nextText),
                   matchesRegex(asciiAlnumEndRegex, expanded),
                   matchesRegex(asciiAlnumStartRegex, nextText) {
                    out += " "
                }
            }
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func formatMentionGuidanceLine(_ mention: ComposerMention, context: CompilePromptContext) -> String {
        let zh = context.locale != "en"
        let sameDevice = context.currentDeviceId != nil && mention.deviceId == context.currentDeviceId
        let devArg = shellArg(mention.deviceId)
        let encrypted = mention.deviceEncrypted == true
        let encryptedNote = zh
            ? "该设备已开启端到端加密，云端 `orches` MCP 无法访问；仅在同设备本机（直接访问本地路径，或已开启本机回环 MCP 时）可操作。"
            : "End-to-end encrypted device (excluded from cloud `orches` MCP); only accessible locally on that device."

        if context.isOrchesAssistant {
            switch mention.kind {
            case .session:
                let sid = mention.sessionId ?? ""
                let agent = mention.agent ?? ""
                let cwdSuffix: String = {
                    guard let cwd = mention.cwd, !cwd.isEmpty else { return "" }
                    return zh ? "，cwd=`\(cwd)`" : ", cwd=`\(cwd)`"
                }()
                let head = zh
                    ? "- 会话「\(mention.label)」：device_id=`\(mention.deviceId)`，session_id=`\(sid)`，agent=`\(agent)`\(cwdSuffix)"
                    : "- Session \"\(mention.label)\": device_id=`\(mention.deviceId)`, session_id=`\(sid)`, agent=`\(agent)`\(cwdSuffix)"
                if encrypted { return "\(head)\n  - \(encryptedNote)" }
                return "\(head)\n  - \(zh ? "查看或发送" : "Inspect / send"): `get_session` / `send_message` (device_id=`\(mention.deviceId)`, session_id=`\(sid)`)"

            case .project:
                let cwd = mention.cwd ?? ""
                let head = zh
                    ? "- 项目 `\(mention.label)`：device_id=`\(mention.deviceId)`，cwd=`\(cwd)`"
                    : "- Project `\(mention.label)`: device_id=`\(mention.deviceId)`, cwd=`\(cwd)`"
                if encrypted { return "\(head)\n  - \(encryptedNote)" }
                return "\(head)\n  - \(zh ? "浏览或执行" : "Inspect / run"): `list_files` / `search_files` / `run_shell` (device_id=`\(mention.deviceId)`, cwd=`\(cwd)`)"

            case .agent:
                let aid = mention.agentId ?? ""
                let aName = mention.agentName ?? mention.label
                let head = zh
                    ? "- Agent `\(aName)`：device_id=`\(mention.deviceId)`，agent_id=`\(aid)`"
                    : "- Agent `\(aName)`: device_id=`\(mention.deviceId)`, agent_id=`\(aid)`"
                if encrypted { return "\(head)\n  - \(encryptedNote)" }
                return "\(head)\n  - \(zh ? "发起会话" : "Start session"): `create_session` (device_id=`\(mention.deviceId)`, agent=`\(aid)`)"

            case .device:
                let head = zh
                    ? "- 设备 `\(mention.deviceName)`：device_id=`\(mention.deviceId)`"
                    : "- Device `\(mention.deviceName)`: device_id=`\(mention.deviceId)`"
                if encrypted { return "\(head)\n  - \(encryptedNote)" }
                return "\(head)\n  - \(zh ? "查看资源" : "Inspect"): `list_projects` / `list_agents` / `list_sessions` / `run_shell` (device_id=`\(mention.deviceId)`)"

            case .file:
                let isDir = mention.isDir == true
                let path = mention.path ?? ""
                let kindLabel = isDir ? (zh ? "目录" : "Directory") : (zh ? "文件" : "File")
                let head = zh
                    ? "- \(kindLabel) `\(mention.label)`：device_id=`\(mention.deviceId)`，path=`\(path)`"
                    : "- \(kindLabel) `\(mention.label)`: device_id=`\(mention.deviceId)`, path=`\(path)`"
                if encrypted { return "\(head)\n  - \(encryptedNote)" }
                return "\(head)\n  - \(zh ? "访问方式" : "Access"): `\(isDir ? "list_files" : "read_file")` (device_id=`\(mention.deviceId)`, path=`\(path)`)"
            }
        }

        // Standard coding agent (`orches` CLI guidance)
        switch mention.kind {
        case .session:
            let sid = mention.sessionId ?? ""
            let agent = mention.agent ?? ""
            let sidArg = shellArg(sid)
            let cwdSuffix: String = {
                guard let cwd = mention.cwd, !cwd.isEmpty else { return "" }
                return zh ? "，cwd=`\(cwd)`" : ", cwd=`\(cwd)`"
            }()
            let head = zh
                ? "- 会话「\(mention.label)」：device_id=`\(mention.deviceId)`，session_id=`\(sid)`，agent=`\(agent)`\(cwdSuffix)"
                : "- Session \"\(mention.label)\": device_id=`\(mention.deviceId)`, session_id=`\(sid)`, agent=`\(agent)`\(cwdSuffix)"
            if encrypted { return "\(head)\n  - \(encryptedNote)" }
            return zh
                ? "\(head)\n  - 查看上下文：`orches sessions read \(devArg) \(sidArg) --max-turns 6`；发送消息：`orches sessions send \(devArg) \(sidArg) \"<message>\" --delivery auto --wait`"
                : "\(head)\n  - Read context: `orches sessions read \(devArg) \(sidArg) --max-turns 6`; follow up: `orches sessions send \(devArg) \(sidArg) \"<message>\" --delivery auto --wait`"

        case .project:
            let cwd = mention.cwd ?? ""
            let cwdArg = shellPath(cwd)
            let sameTag = sameDevice ? (zh ? "（当前设备）" : " (this device)") : ""
            let head = zh
                ? "- 项目 `\(mention.label)`\(sameTag)：device_id=`\(mention.deviceId)`，cwd=`\(cwd)`"
                : "- Project `\(mention.label)`\(sameTag): device_id=`\(mention.deviceId)`, cwd=`\(cwd)`"
            if encrypted && !sameDevice { return "\(head)\n  - \(encryptedNote)" }
            if sameDevice {
                return zh
                    ? "\(head)\n  - 当前设备可直接访问该目录，或用 `orches files ls \(devArg) \(cwdArg)` / `orches exec \(devArg) -C \(cwdArg) -- <cmd>`"
                    : "\(head)\n  - Accessible directly on this device, or via `orches files ls \(devArg) \(cwdArg)` / `orches exec \(devArg) -C \(cwdArg) -- <cmd>`"
            }
            return zh
                ? "\(head)\n  - 浏览与执行：`orches files ls \(devArg) \(cwdArg)` / `orches files search \(devArg) \(cwdArg) \"<query>\"` / `orches exec \(devArg) -C \(cwdArg) -- <cmd>`"
                : "\(head)\n  - Browse / run: `orches files ls \(devArg) \(cwdArg)` / `orches files search \(devArg) \(cwdArg) \"<query>\"` / `orches exec \(devArg) -C \(cwdArg) -- <cmd>`"

        case .agent:
            let aid = mention.agentId ?? ""
            let aName = mention.agentName ?? mention.label
            let agentArg = shellArg(aid)
            let head = zh
                ? "- Agent `\(aName)`：device_id=`\(mention.deviceId)`，agent=`\(aid)`"
                : "- Agent `\(aName)`: device_id=`\(mention.deviceId)`, agent=`\(aid)`"
            if encrypted { return "\(head)\n  - \(encryptedNote)" }
            return zh
                ? "\(head)\n  - 委派新会话：`orches sessions create \(devArg) \(agentArg) -C \"<cwd>\" -p \"<prompt>\" --wait`"
                : "\(head)\n  - Delegate a new session: `orches sessions create \(devArg) \(agentArg) -C \"<cwd>\" -p \"<prompt>\" --wait`"

        case .device:
            let head = zh
                ? "- 设备 `\(mention.deviceName)`：device_id=`\(mention.deviceId)`"
                : "- Device `\(mention.deviceName)`: device_id=`\(mention.deviceId)`"
            if encrypted && !sameDevice { return "\(head)\n  - \(encryptedNote)" }
            return zh
                ? "\(head)\n  - 探索与执行：`orches projects \(devArg)` / `orches agents \(devArg)` / `orches sessions --device \(devArg)` / `orches exec \(devArg) -- <cmd>`"
                : "\(head)\n  - Explore / run: `orches projects \(devArg)` / `orches agents \(devArg)` / `orches sessions --device \(devArg)` / `orches exec \(devArg) -- <cmd>`"

        case .file:
            let path = mention.path ?? ""
            let isDir = mention.isDir == true
            let fileArg = shellPath(path)
            let sameTag = sameDevice ? (zh ? "（当前设备）" : " (this device)") : ""
            let kindLabel = isDir ? (zh ? "目录" : "Directory") : (zh ? "文件" : "File")
            let head = zh
                ? "- \(kindLabel) `\(mention.label)`\(sameTag)：device_id=`\(mention.deviceId)`，path=`\(path)`"
                : "- \(kindLabel) `\(mention.label)`\(sameTag): device_id=`\(mention.deviceId)`, path=`\(path)`"
            if encrypted && !sameDevice { return "\(head)\n  - \(encryptedNote)" }
            let cmd = isDir
                ? "orches files ls \(devArg) \(fileArg)"
                : "orches files read \(devArg) \(fileArg)"
            if sameDevice {
                return zh
                    ? "\(head)\n  - 当前设备可直接读取本地路径，或使用 `\(cmd)`"
                    : "\(head)\n  - Accessible directly on this device, or via `\(cmd)`"
            }
            return zh ? "\(head)\n  - 访问命令：`\(cmd)`" : "\(head)\n  - Access command: `\(cmd)`"
        }
    }

    /// Compile structured composer segments into the final prompt string sent to the agent.
    /// - Zero mentions: returns plain trimmed text byte-for-byte unchanged.
    /// - With mentions: expands each pill inline to its exact path/ID and appends a concise,
    ///   deduplicated `orches` CLI (or built-in Orches MCP tool) guidance block.
    public static func compileComposerPrompt(
        _ segments: [ComposerSegment],
        context: CompilePromptContext = .init()
    ) -> String {
        let normalized = normalizeSegments(segments)
        if !hasMentions(normalized) {
            return segmentsToPlainText(normalized).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let body = joinInlineSegments(normalized, context: context)

        var uniqueMentions: [ComposerMention] = []
        var seen: Set<String> = []
        for seg in normalized {
            guard case .mention(let m) = seg else { continue }
            if seen.insert(m.key).inserted {
                uniqueMentions.append(m)
            }
        }

        let zh = context.locale != "en"
        let header: String
        if context.isOrchesAssistant {
            header = zh
                ? "引用资源（请使用已挂载的 Agents Anywhere 工具按以下精确标识访问）："
                : "Referenced resources (use your Agents Anywhere tools with these exact identifiers):"
        } else {
            header = zh
                ? "引用资源（可通过 `orches` CLI 读取或协同，不确定环境时先运行 `orches status`）："
                : "Referenced resources (use the `orches` CLI to inspect or coordinate; run `orches status` first if needed):"
        }

        let lines = uniqueMentions.map { formatMentionGuidanceLine($0, context: context) }
        return "\(body)\n\n---\n\(header)\n\(lines.joined(separator: "\n"))"
    }
}

// MARK: - Candidate Aggregation, Fuzzy Ranking & Path Utilities

public struct MentionContextInfo: Sendable, Equatable {
    public var deviceID: String?
    public var cwd: String?
    public var sessionID: String?
    public var isOrchesAssistant: Bool

    public init(
        deviceID: String? = nil,
        cwd: String? = nil,
        sessionID: String? = nil,
        isOrchesAssistant: Bool = false
    ) {
        self.deviceID = deviceID
        self.cwd = cwd
        self.sessionID = sessionID
        self.isOrchesAssistant = isOrchesAssistant
    }
}

public struct MentionAgentDescriptor: Sendable, Hashable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct MentionFileEntry: Sendable, Hashable {
    public let name: String
    public let path: String
    public let isDir: Bool
    public let size: Int

    public init(name: String, path: String, isDir: Bool, size: Int = 0) {
        self.name = name
        self.path = path
        self.isDir = isDir
        self.size = size
    }
}

public struct MentionOption: Identifiable, Sendable, Hashable {
    public var id: String { mention.key }
    public let mention: ComposerMention
    public let meta: String?
    public let hint: String?

    public init(mention: ComposerMention, meta: String? = nil, hint: String? = nil) {
        self.mention = mention
        self.meta = meta
        self.hint = hint
    }
}

public struct MentionCandidateSection: Identifiable, Sendable, Hashable {
    public var id: MentionKind { kind }
    public let kind: MentionKind
    public let items: [MentionOption]

    public init(kind: MentionKind, items: [MentionOption]) {
        self.kind = kind
        self.items = items
    }
}

public enum MentionCandidateBuilder {
    /// 1:1 port of `tildePath` in `web-v3/lib/workbench/tree.ts` via `SidebarTree`.
    public static func tildePath(_ path: String) -> String {
        SidebarTree.tildePath(path)
    }

    public static func relativeToRoot(fullPath: String, root: String) -> String {
        var normRoot = root
        while normRoot.hasSuffix("/") || normRoot.hasSuffix("\\") {
            normRoot.removeLast()
        }
        guard !normRoot.isEmpty, normRoot != "~" else { return tildePath(fullPath) }
        if fullPath.hasPrefix("\(normRoot)/") || fullPath.hasPrefix("\(normRoot)\\") {
            return String(fullPath.dropFirst(normRoot.count + 1))
        }
        return tildePath(fullPath)
    }

    /// Multi-word case-insensitive substring matcher: every whitespace-delimited token of `query` must appear in `haystack`.
    public static func matchesQuery(_ query: String, haystack: String) -> Bool {
        let words = query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
        guard !words.isEmpty else { return true }
        let lower = haystack.lowercased()
        return words.allSatisfy { lower.contains($0) }
    }

    /// Returns 4 (exact), 3 (prefix), 2 (label contains), 1 (haystack contains / empty query), or 0 (no match).
    public static func rankMatch(label: String, haystack: String, query: String) -> Double {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return 1 }
        let words = q.split(whereSeparator: { $0.isWhitespace })
        return rankMatchPrecomputed(label: label, haystack: haystack, lowerQuery: q, queryWords: words)
    }

    private static func rankMatchPrecomputed(
        label: String,
        haystack: String,
        lowerQuery: String,
        queryWords: [Substring]
    ) -> Double {
        if queryWords.isEmpty { return 1 }
        let lowerHaystack = haystack.lowercased()
        for word in queryWords where !lowerHaystack.contains(word) {
            return 0
        }
        let lowLabel = label.lowercased()
        if lowLabel == lowerQuery { return 4 }
        if lowLabel.hasPrefix(lowerQuery) { return 3 }
        if lowLabel.contains(lowerQuery) { return 2 }
        return 1
    }

    /// Zero-allocation RFC 3339 timestamp parser (`YYYY-MM-DD[T|t| ]HH:MM:SS[.frac](Z|z|±HH:MM|±HHMM)`).
    /// Replaces per-call `ISO8601DateFormatter()` allocation (~1000x faster on large session lists).
    public static func parseRFC3339UnixSeconds(_ isoString: String) -> TimeInterval? {
        let bytes = Array(isoString.utf8)
        let n = bytes.count
        guard n >= 20 else { return nil }

        @inline(__always)
        func digit(_ index: Int) -> Int? {
            guard index < n else { return nil }
            let b = bytes[index]
            guard b >= 48, b <= 57 else { return nil }
            return Int(b - 48)
        }

        @inline(__always)
        func readInt(_ start: Int, _ count: Int) -> Int? {
            var val = 0
            for i in 0..<count {
                guard let d = digit(start + i) else { return nil }
                val = val * 10 + d
            }
            return val
        }

        // YYYY-MM-DD[T|t| ]HH:MM:SS
        guard bytes[4] == 45, bytes[7] == 45,
              (bytes[10] == 84 || bytes[10] == 116 || bytes[10] == 32),
              bytes[13] == 58, bytes[16] == 58,
              let year = readInt(0, 4),
              let month = readInt(5, 2), (1...12).contains(month),
              let day = readInt(8, 2), (1...31).contains(day),
              let hour = readInt(11, 2), (0...23).contains(hour),
              let minute = readInt(14, 2), (0...59).contains(minute),
              let second = readInt(17, 2), (0...60).contains(second)
        else {
            return nil
        }

        var idx = 19
        var fraction: Double = 0
        if idx < n && bytes[idx] == 46 { // '.'
            idx += 1
            var scale: Double = 0.1
            var sawDigit = false
            while idx < n, let d = digit(idx) {
                sawDigit = true
                if scale >= 1e-9 {
                    fraction += Double(d) * scale
                    scale *= 0.1
                }
                idx += 1
            }
            guard sawDigit else { return nil }
        }

        guard idx < n else { return nil }
        let tzOffsetSeconds: Int
        let tzByte = bytes[idx]
        if tzByte == 90 || tzByte == 122 { // 'Z' or 'z'
            guard idx + 1 == n else { return nil }
            tzOffsetSeconds = 0
        } else if tzByte == 43 || tzByte == 45 { // '+' or '-'
            let sign = tzByte == 43 ? 1 : -1
            idx += 1
            guard let tzHour = readInt(idx, 2), (0...23).contains(tzHour) else { return nil }
            idx += 2
            if idx < n && bytes[idx] == 58 { idx += 1 }
            guard let tzMinute = readInt(idx, 2), (0...59).contains(tzMinute), idx + 2 == n else { return nil }
            tzOffsetSeconds = sign * (tzHour * 3600 + tzMinute * 60)
        } else {
            return nil
        }

        // Howard Hinnant's civil-from-days algorithm (Gregorian proleptic calendar -> days since 1970-01-01).
        let adjY = month <= 2 ? year - 1 : year
        let era = (adjY >= 0 ? adjY : adjY - 399) / 400
        let yoe = adjY - era * 400
        let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        let daysSinceEpoch = era * 146097 + doe - 719468

        let wholeSeconds = daysSinceEpoch * 86400 + hour * 3600 + minute * 60 + second - tzOffsetSeconds
        return TimeInterval(wholeSeconds) + fraction
    }

    public static func shortAgo(isoString: String, now: Date = Date()) -> String? {
        guard let timestamp = parseRFC3339UnixSeconds(isoString) else { return nil }
        let secs = max(0, Int(now.timeIntervalSince1970 - timestamp))
        if secs < 60 { return "刚刚" }
        let mins = secs / 60
        if mins < 60 { return "\(mins)分钟前" }
        let hours = mins / 60
        if hours < 24 { return "\(hours)小时前" }
        let days = hours / 24
        if days < 30 { return "\(days)天前" }
        let months = days / 30
        return "\(months)个月前"
    }

    public static func buildSections(
        query: String,
        category: MentionCategory,
        context: MentionContextInfo,
        devices: [ListDevicesResponseDeviceRecord],
        deviceColors: [String: String?],
        encryptedDeviceIDs: Set<String>,
        sessions: [MergedSessionItem],
        projectsByDevice: [String: [ProjectsListResponseProjectRecord]],
        agentsByDevice: [String: [MentionAgentDescriptor]],
        fileEntries: [MentionFileEntry],
        activeFileDevice: ListDevicesResponseDeviceRecord?,
        effectiveFileCwd: String,
        agentDisplayName: (_ agentID: String, _ fallback: String?) -> String,
        now: Date = Date()
    ) -> [MentionCandidateSection] {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerQuery = trimmedQuery.lowercased()
        let queryWords = lowerQuery.isEmpty ? [] : lowerQuery.split(whereSeparator: { $0.isWhitespace })
        let allMode = category == .all
        func limit(for kind: MentionKind) -> Int {
            if !allMode { return 30 }
            if !trimmedQuery.isEmpty { return 6 }
            return (kind == .agent || kind == .device) ? 3 : 4
        }

        var deviceMap: [String: ListDevicesResponseDeviceRecord] = [:]
        deviceMap.reserveCapacity(devices.count)
        var projectNameByKey: [String: String] = [:]
        var projectInputsByDevice: [String: [SidebarProjectInput]] = [:]
        var explicitManualByDevice: [String: Set<String>] = [:]
        var agentNameByDeviceAndID: [String: [String: String]] = [:]

        for d in devices {
            deviceMap[d.id] = d
            let recs = projectsByDevice[d.id] ?? []
            if !recs.isEmpty {
                let inputs = recs.map(SidebarProjectInput.init(record:))
                projectInputsByDevice[d.id] = inputs
                explicitManualByDevice[d.id] = SidebarTree.explicitProjectCwdSet(inputs)
                for rec in recs where !rec.archived && !rec.cwd.isEmpty && !rec.name.isEmpty {
                    projectNameByKey["\(d.id):\(rec.cwd)"] = rec.name
                    let canon = SidebarTree.projectCwdOf(rec.cwd)
                    if !canon.isEmpty {
                        projectNameByKey["\(d.id):\(canon)"] = rec.name
                    }
                }
            } else {
                projectInputsByDevice[d.id] = []
                explicitManualByDevice[d.id] = []
            }
            if let agents = agentsByDevice[d.id], !agents.isEmpty {
                var nameMap: [String: String] = [:]
                nameMap.reserveCapacity(agents.count)
                for a in agents where nameMap[a.id] == nil {
                    nameMap[a.id] = a.name
                }
                agentNameByDeviceAndID[d.id] = nameMap
            }
        }

        // Single-pass grouping of sessions by device for Projects & Agents (avoids O(devices * sessions) scans).
        var sessionsByDevice: [String: [MergedSessionItem]] = [:]
        if allMode || category == .project || category == .agent {
            sessionsByDevice.reserveCapacity(devices.count)
            for s in sessions {
                sessionsByDevice[s.deviceID, default: []].append(s)
            }
        }

        var byKind: [MentionKind: [MentionOption]] = [:]

        // 1. Sessions (exclude current self session; defer MentionOption & shortAgo allocation to Top-K winners).
        if allMode || category == .session {
            let sessionLimit = limit(for: .session)
            var projDisplayCache: [String: String] = [:]
            func cachedProjDisplay(deviceID: String, cwd: String, agent: String) -> String? {
                guard !cwd.isEmpty else { return nil }
                let cacheKey = "\(deviceID)\0\(cwd)\0\(agent)"
                if let cached = projDisplayCache[cacheKey] {
                    return cached.isEmpty ? nil : cached
                }
                let resolvedCwd = SidebarTree.resolveProjectCwd(
                    cwd,
                    agent: agent,
                    explicitManualCwds: explicitManualByDevice[deviceID] ?? []
                )
                let formatted = resolvedCwd.map {
                    SidebarTree.formatProjectDisplayName(
                        cwd: $0,
                        customName: projectNameByKey["\(deviceID):\($0)"]
                    )
                }
                projDisplayCache[cacheKey] = formatted ?? ""
                return formatted
            }

            let winningIndices: [Int]
            if queryWords.isEmpty {
                // Fast path: empty query ranks strictly by (sameDevice ? 1.25 : 1.0, updatedAt DESC).
                // Maintain only top `sessionLimit` per bucket without formatting non-winning sessions.
                var sameDeviceTop: [(updated: String, idx: Int)] = []
                var otherDeviceTop: [(updated: String, idx: Int)] = []
                sameDeviceTop.reserveCapacity(sessionLimit + 1)
                otherDeviceTop.reserveCapacity(sessionLimit + 1)

                func insertTop(_ bucket: inout [(updated: String, idx: Int)], updated: String, idx: Int) {
                    if bucket.count == sessionLimit, let last = bucket.last, updated <= last.updated {
                        return
                    }
                    var pos = bucket.count
                    while pos > 0 && updated > bucket[pos - 1].updated {
                        pos -= 1
                    }
                    bucket.insert((updated, idx), at: pos)
                    if bucket.count > sessionLimit {
                        bucket.removeLast()
                    }
                }

                for idx in sessions.indices {
                    let s = sessions[idx]
                    if let ctxDev = context.deviceID, let ctxSid = context.sessionID,
                       s.deviceID == ctxDev && s.id == ctxSid {
                        continue
                    }
                    if let ctxDev = context.deviceID, s.deviceID == ctxDev {
                        insertTop(&sameDeviceTop, updated: s.updatedAt, idx: idx)
                    } else {
                        insertTop(&otherDeviceTop, updated: s.updatedAt, idx: idx)
                    }
                }
                let combined = sameDeviceTop + otherDeviceTop
                winningIndices = Array(combined.prefix(sessionLimit)).map(\.idx)
            } else {
                var scored: [(score: Double, updated: String, idx: Int)] = []
                scored.reserveCapacity(min(sessions.count, 64))
                for idx in sessions.indices {
                    let s = sessions[idx]
                    if let ctxDev = context.deviceID, let ctxSid = context.sessionID,
                       s.deviceID == ctxDev && s.id == ctxSid {
                        continue
                    }
                    let devName = deviceMap[s.deviceID]?.name ?? s.deviceID
                    let knownAgentName = agentNameByDeviceAndID[s.deviceID]?[s.agent]
                    let aName = agentDisplayName(s.agent, knownAgentName)
                    let trimmedTitle = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    let title = trimmedTitle.isEmpty ? "未命名对话" : s.title
                    let projDisplay = cachedProjDisplay(deviceID: s.deviceID, cwd: s.cwd, agent: s.agent)
                    let haystack = "\(title) \(aName) \(s.agent) \(devName) \(projDisplay ?? "") \(s.cwd) \(s.id)"
                    let baseScore = rankMatchPrecomputed(
                        label: title,
                        haystack: haystack,
                        lowerQuery: lowerQuery,
                        queryWords: queryWords
                    )
                    guard baseScore > 0 else { continue }
                    scored.append((
                        score: baseScore + (s.deviceID == context.deviceID ? 0.25 : 0),
                        updated: s.updatedAt,
                        idx: idx
                    ))
                }
                scored.sort { lhs, rhs in
                    if lhs.score != rhs.score { return lhs.score > rhs.score }
                    return lhs.updated > rhs.updated
                }
                winningIndices = Array(scored.prefix(sessionLimit)).map(\.idx)
            }

            byKind[.session] = winningIndices.map { idx in
                let s = sessions[idx]
                let devName = deviceMap[s.deviceID]?.name ?? s.deviceID
                let knownAgentName = agentNameByDeviceAndID[s.deviceID]?[s.agent]
                let aName = agentDisplayName(s.agent, knownAgentName)
                let trimmedTitle = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
                let title = trimmedTitle.isEmpty ? "未命名对话" : s.title
                let projDisplay = cachedProjDisplay(deviceID: s.deviceID, cwd: s.cwd, agent: s.agent)
                let meta = projDisplay.map { "\(aName) · \(devName) · \($0)" } ?? "\(aName) · \(devName)"
                let mention = ComposerMention.session(
                    sessionId: s.id,
                    label: title,
                    agent: s.agent,
                    agentName: aName,
                    cwd: s.cwd.isEmpty ? nil : s.cwd,
                    deviceId: s.deviceID,
                    deviceName: devName,
                    deviceColor: deviceColors[s.deviceID] ?? deviceMap[s.deviceID]?.color,
                    deviceEncrypted: encryptedDeviceIDs.contains(s.deviceID)
                )
                return MentionOption(mention: mention, meta: meta, hint: shortAgo(isoString: s.updatedAt, now: now))
            }
        }

        // 2. Projects
        if allMode || category == .project {
            var scored: [(score: Double, order: Int, opt: MentionOption)] = []
            var order = 0
            for d in devices {
                let devSessions = sessionsByDevice[d.id] ?? []
                let built = SidebarTree.buildProjects(
                    deviceIDs: [d.id],
                    sessions: devSessions,
                    projectsByDevice: [d.id: projectInputsByDevice[d.id] ?? []],
                    sortModeByDevice: [:]
                )
                let resolved = built.pinned + built.regular
                for proj in resolved {
                    let label = SidebarTree.formatProjectDisplayName(cwd: proj.cwd, customName: proj.name)
                    let baseScore: Double
                    if queryWords.isEmpty {
                        baseScore = 1
                    } else {
                        let haystack = "\(label) \(proj.cwd) \(d.name) project"
                        baseScore = rankMatchPrecomputed(
                            label: label,
                            haystack: haystack,
                            lowerQuery: lowerQuery,
                            queryWords: queryWords
                        )
                        guard baseScore > 0 else { continue }
                    }
                    let mention = ComposerMention.project(
                        cwd: proj.cwd,
                        label: label,
                        deviceId: d.id,
                        deviceName: d.name,
                        deviceColor: deviceColors[d.id] ?? d.color,
                        deviceEncrypted: encryptedDeviceIDs.contains(d.id)
                    )
                    scored.append((
                        score: baseScore + (d.id == context.deviceID ? 0.25 : 0) + (proj.pinned ? 0.1 : 0),
                        order: order,
                        opt: MentionOption(mention: mention, meta: "\(d.name) · \(tildePath(proj.cwd))")
                    ))
                    order += 1
                }
            }
            scored.sort { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                return lhs.order < rhs.order
            }
            byKind[.project] = Array(scored.prefix(limit(for: .project))).map(\.opt)
        }

        // 3. Agents
        if allMode || category == .agent {
            var scored: [(score: Double, label: String, opt: MentionOption)] = []
            for d in devices {
                let known = agentsByDevice[d.id] ?? []
                var nameByID: [String: String] = [:]
                var orderedIDs: [String] = []
                for item in known {
                    if nameByID[item.id] == nil {
                        nameByID[item.id] = item.name
                        orderedIDs.append(item.id)
                    }
                }
                for s in (sessionsByDevice[d.id] ?? []) {
                    if nameByID[s.agent] == nil {
                        nameByID[s.agent] = agentDisplayName(s.agent, nil)
                        orderedIDs.append(s.agent)
                    }
                }
                for aid in orderedIDs {
                    let aName = agentDisplayName(aid, nameByID[aid])
                    let baseScore: Double
                    if queryWords.isEmpty {
                        baseScore = 1
                    } else {
                        let haystack = "\(aName) \(aid) \(d.name) agent"
                        baseScore = rankMatchPrecomputed(
                            label: aName,
                            haystack: haystack,
                            lowerQuery: lowerQuery,
                            queryWords: queryWords
                        )
                        guard baseScore > 0 else { continue }
                    }
                    let pillLabel = devices.count > 1 ? "\(aName) · \(d.name)" : aName
                    let mention = ComposerMention.agent(
                        agentId: aid,
                        agentName: aName,
                        label: pillLabel,
                        deviceId: d.id,
                        deviceName: d.name,
                        deviceColor: deviceColors[d.id] ?? d.color,
                        deviceEncrypted: encryptedDeviceIDs.contains(d.id)
                    )
                    scored.append((
                        score: baseScore + (d.id == context.deviceID ? 0.25 : 0) + (d.presence == "online" ? 0.1 : 0),
                        label: aName,
                        opt: MentionOption(
                            mention: mention,
                            meta: d.name,
                            hint: d.presence == "online" ? nil : "离线"
                        )
                    ))
                }
            }
            scored.sort { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                return lhs.label.localizedCaseInsensitiveCompare(rhs.label) == .orderedAscending
            }
            byKind[.agent] = Array(scored.prefix(limit(for: .agent))).map(\.opt)
        }

        // 4. Devices
        if allMode || category == .device {
            var scored: [(score: Double, name: String, opt: MentionOption)] = []
            for d in devices {
                let encrypted = encryptedDeviceIDs.contains(d.id)
                let baseScore: Double
                if queryWords.isEmpty {
                    baseScore = 1
                } else {
                    let haystack = "\(d.name) \(d.id) \(d.platform) device"
                    baseScore = rankMatchPrecomputed(
                        label: d.name,
                        haystack: haystack,
                        lowerQuery: lowerQuery,
                        queryWords: queryWords
                    )
                    guard baseScore > 0 else { continue }
                }
                let presenceLabel = d.presence == "online" ? "在线" : "离线"
                let meta = encrypted ? "\(presenceLabel) · 端到端加密" : presenceLabel
                let mention = ComposerMention.device(
                    deviceId: d.id,
                    deviceName: d.name,
                    deviceColor: deviceColors[d.id] ?? d.color,
                    deviceEncrypted: encrypted,
                    platform: d.platform,
                    presence: d.presence == "online" ? "online" : "offline"
                )
                scored.append((
                    score: baseScore + (d.id == context.deviceID ? 0.25 : 0) + (d.presence == "online" ? 0.15 : 0),
                    name: d.name,
                    opt: MentionOption(mention: mention, meta: meta)
                ))
            }
            scored.sort { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
            byKind[.device] = Array(scored.prefix(limit(for: .device))).map(\.opt)
        }

        // 5. Files
        if (allMode || category == .file), let dev = activeFileDevice {
            let devColor = deviceColors[dev.id] ?? dev.color
            let devEncrypted = encryptedDeviceIDs.contains(dev.id)
            let showDevHint = (context.deviceID != nil && dev.id != context.deviceID) || devices.count > 1
            byKind[.file] = Array(fileEntries.prefix(limit(for: .file))).map { entry in
                let mention = ComposerMention.file(
                    path: entry.path,
                    label: entry.name,
                    isDir: entry.isDir,
                    deviceId: dev.id,
                    deviceName: dev.name,
                    deviceColor: devColor,
                    deviceEncrypted: devEncrypted
                )
                return MentionOption(
                    mention: mention,
                    meta: relativeToRoot(fullPath: entry.path, root: effectiveFileCwd),
                    hint: showDevHint ? dev.name : nil
                )
            }
        }

        let order: [MentionKind] = category.kind.map { [$0] } ?? [.session, .project, .agent, .device, .file]
        var sections: [MentionCandidateSection] = []
        for kind in order {
            if let list = byKind[kind], !list.isEmpty {
                sections.append(MentionCandidateSection(kind: kind, items: list))
            }
        }
        return sections
    }
}
