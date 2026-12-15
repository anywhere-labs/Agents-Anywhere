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

public struct ParsedCompiledPrompt: Sendable, Equatable {
    public var segments: [ComposerSegment]
    public var mentions: [ComposerMention]
    public var displayText: String

    public init(segments: [ComposerSegment], mentions: [ComposerMention], displayText: String) {
        self.segments = segments
        self.mentions = mentions
        self.displayText = displayText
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

    /// Append a previously sent / queued prompt onto an existing draft, restoring structured
    /// `@` mention pills when `raw` is a compiled `<aa-refs>` prompt.
    public static func appendPromptToSegments(_ segments: [ComposerSegment], _ raw: String) -> [ComposerSegment] {
        guard !raw.isEmpty else { return normalizeSegments(segments) }
        let incoming = parseCompiledComposerPrompt(raw)?.segments ?? [.text(raw)]
        let current = normalizeSegments(segments)
        if !hasComposerContent(current) {
            return normalizeSegments(incoming)
        }
        return normalizeSegments(current + [.text("\n")] + incoming)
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
        if let compiled = parseCompiledComposerPrompt(raw) {
            return compiled.segments
        }
        return [.text(raw)]
    }

    public static func segmentsToDisplayText(_ segments: [ComposerSegment]) -> String {
        var out = ""
        for seg in segments {
            switch seg {
            case .text(let value): out += value
            case .mention(let mention): out += "@\(mention.label)"
            }
        }
        return out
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

    // MARK: - Prompt Compilation & Parsing (`<aa-refs>` v1)

    private static let safeShellArgRegex = try! NSRegularExpression(pattern: #"^[A-Za-z0-9._:/@-]+$"#)
    private static let refIdRegex = try! NSRegularExpression(pattern: #"^r[1-9][0-9]*$"#)
    private static let refLineRegex = try! NSRegularExpression(pattern: #"^<ref\s+([^>]+?)(?:\s*\/>|>([\s\S]*?)<\/ref>)$"#)
    private static let xmlAttrRegex = try! NSRegularExpression(pattern: #"([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)""#)
    private static let xmlEntityRegex = try! NSRegularExpression(pattern: #"&(?:quot|apos|lt|gt|amp|#10|#13);"#)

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

    private static func escapeInlineLabel(_ label: String) -> String {
        label
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "]", with: "\\]")
    }

    private static func escapeXmlAttr(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\r", with: "&#13;")
            .replacingOccurrences(of: "\n", with: "&#10;")
    }

    private static func escapeXmlText(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    private static func unescapeXml(_ value: String) -> String {
        let ns = value as NSString
        let matches = xmlEntityRegex.matches(in: value, options: [], range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return value }
        var out = ""
        var cursor = 0
        for m in matches {
            if m.range.location > cursor {
                out += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
            }
            let entity = ns.substring(with: m.range)
            switch entity {
            case "&quot;": out += "\""
            case "&apos;": out += "'"
            case "&lt;": out += "<"
            case "&gt;": out += ">"
            case "&#10;": out += "\n"
            case "&#13;": out += "\r"
            case "&amp;": out += "&"
            default: out += entity
            }
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            out += ns.substring(from: cursor)
        }
        return out
    }

    private static func formatRefGuidance(_ mention: ComposerMention, context: CompilePromptContext) -> String {
        let zh = context.locale != "en"
        let sameDevice = context.currentDeviceId != nil && mention.deviceId == context.currentDeviceId
        let devArg = shellArg(mention.deviceId)
        let encrypted = mention.deviceEncrypted == true
        let encryptedNote = zh
            ? "端到端加密设备（云端 orches MCP 不可访问；仅在本机同设备或本机显式开启回环 MCP 时可用）"
            : "End-to-end encrypted device (excluded from cloud orches MCP; only accessible locally on that device)"

        if context.isOrchesAssistant {
            if encrypted { return encryptedNote }
            switch mention.kind {
            case .session:
                return "read_session / send_message (device_id=\(mention.deviceId), session_id=\(mention.sessionId ?? ""))"
            case .project:
                return "list_files / search_files / run_shell (device_id=\(mention.deviceId), cwd=\(mention.cwd ?? ""))"
            case .agent:
                return "create_session (device_id=\(mention.deviceId), agent=\(mention.agentId ?? ""))"
            case .device:
                return "list_projects / list_agents / list_sessions / run_shell (device_id=\(mention.deviceId))"
            case .file:
                let tool = mention.isDir == true ? "list_files" : "read_file"
                return "\(tool) (device_id=\(mention.deviceId), path=\(mention.path ?? ""))"
            }
        }

        switch mention.kind {
        case .session:
            if encrypted && !sameDevice { return encryptedNote }
            let sidArg = shellArg(mention.sessionId ?? "")
            return "orches sessions read \(devArg) \(sidArg) --max-turns 6 | orches sessions send \(devArg) \(sidArg) - --delivery auto --wait"

        case .project:
            if encrypted && !sameDevice { return encryptedNote }
            let cwdArg = shellPath(mention.cwd ?? "")
            if sameDevice {
                return zh
                    ? "当前设备可直接访问本地目录，或 orches files ls \(devArg) \(cwdArg) | orches exec \(devArg) -C \(cwdArg) -- <cmd>"
                    : "Local on this device, or orches files ls \(devArg) \(cwdArg) | orches exec \(devArg) -C \(cwdArg) -- <cmd>"
            }
            return "orches files ls \(devArg) \(cwdArg) | orches files search \(devArg) \(cwdArg) \"<query>\" | orches exec \(devArg) -C \(cwdArg) -- <cmd>"

        case .agent:
            if encrypted && !sameDevice { return encryptedNote }
            let agentArg = shellArg(mention.agentId ?? "")
            return "orches sessions create \(devArg) \(agentArg) -C \"<cwd>\" -p \"<prompt>\" --wait (or --prompt-file <file>)"

        case .device:
            if encrypted && !sameDevice { return encryptedNote }
            return "orches projects \(devArg) | orches agents \(devArg) | orches sessions --device \(devArg) | orches exec \(devArg) -- <cmd>"

        case .file:
            if encrypted && !sameDevice { return encryptedNote }
            let fileArg = shellPath(mention.path ?? "")
            let cmd = mention.isDir == true
                ? "orches files ls \(devArg) \(fileArg)"
                : "orches files read \(devArg) \(fileArg)"
            if sameDevice {
                return zh ? "当前设备可直接读取本地路径，或 \(cmd)" : "Local on this device, or \(cmd)"
            }
            return cmd
        }
    }

    private static func serializeRefElement(_ refId: String, _ mention: ComposerMention, context: CompilePromptContext) -> String {
        var attrs: [(String, String)] = [
            ("id", refId),
            ("kind", mention.kind.rawValue),
            ("label", mention.label),
            ("device", mention.deviceId),
            ("device_name", mention.deviceName),
        ]
        if let color = mention.deviceColor, !color.isEmpty { attrs.append(("color", color)) }
        if mention.deviceEncrypted == true { attrs.append(("encrypted", "true")) }

        switch mention.kind {
        case .session:
            attrs.append(("session", mention.sessionId ?? ""))
            attrs.append(("agent", mention.agent ?? ""))
            attrs.append(("agent_name", mention.agentName ?? ""))
            if let cwd = mention.cwd, !cwd.isEmpty { attrs.append(("cwd", cwd)) }
        case .project:
            attrs.append(("cwd", mention.cwd ?? ""))
        case .agent:
            attrs.append(("agent", mention.agentId ?? ""))
            attrs.append(("agent_name", mention.agentName ?? ""))
        case .device:
            if let platform = mention.platform, !platform.isEmpty { attrs.append(("platform", platform)) }
            if let presence = mention.presence, !presence.isEmpty { attrs.append(("presence", presence)) }
        case .file:
            attrs.append(("path", mention.path ?? ""))
            if mention.isDir == true { attrs.append(("is_dir", "true")) }
        }

        let attrStr = attrs.map { "\($0.0)=\"\(escapeXmlAttr($0.1))\"" }.joined(separator: " ")
        let guidance = escapeXmlText(formatRefGuidance(mention, context: context))
        return "<ref \(attrStr)>\(guidance)</ref>"
    }

    /// Compile structured composer segments into the self-contained prompt string sent to the agent.
    /// - Zero mentions: returns plain trimmed text byte-for-byte unchanged.
    /// - With mentions: writes compact inline `@[label](#rN)` anchors and appends a structured,
    ///   deduplicated `<aa-refs>...</aa-refs>` block aligned byte-for-byte with Web & Android v3.
    public static func compileComposerPrompt(
        _ segments: [ComposerSegment],
        context: CompilePromptContext = .init()
    ) -> String {
        let normalized = normalizeSegments(segments)
        if !hasMentions(normalized) {
            return segmentsToPlainText(normalized).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        var refIdByKey: [String: String] = [:]
        var uniqueEntries: [(id: String, mention: ComposerMention)] = []
        var body = ""

        for seg in normalized {
            switch seg {
            case .text(let value):
                body += value
            case .mention(let mention):
                let refId: String
                if let existing = refIdByKey[mention.key] {
                    refId = existing
                } else {
                    refId = "r\(uniqueEntries.count + 1)"
                    refIdByKey[mention.key] = refId
                    uniqueEntries.append((refId, mention))
                }
                body += "@[\(escapeInlineLabel(mention.label))](#\(refId))"
            }
        }

        let trimmedBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        let zh = context.locale != "en"
        let comment: String
        if context.isOrchesAssistant {
            comment = zh
                ? "<!-- 引用资源：请使用已挂载的 Agents Anywhere 工具按以下精确标识访问 -->"
                : "<!-- Referenced resources: use your Agents Anywhere tools with these exact identifiers -->"
        } else {
            comment = zh
                ? "<!-- 引用资源：通过 orches CLI 访问或协同（先运行 orches status 检查环境；多行发送请用管道/heredoc 传入 -，重试时复用输出的 client_msg_id 防重） -->"
                : "<!-- Referenced resources: use orches CLI to inspect or coordinate (run orches status first; pipe multi-line text via stdin '-', and reuse the printed client_msg_id on retries) -->"
        }

        let refLines = uniqueEntries.map { serializeRefElement($0.id, $0.mention, context: context) }
        return "\(trimmedBody)\n\n<aa-refs>\n\(comment)\n\(refLines.joined(separator: "\n"))\n</aa-refs>"
    }

    private static func parseXmlAttributes(_ rawAttrs: String) -> [String: String]? {
        let ns = rawAttrs as NSString
        let matches = xmlAttrRegex.matches(in: rawAttrs, options: [], range: NSRange(location: 0, length: ns.length))
        var attrs: [String: String] = [:]
        var cursor = 0
        for m in matches {
            if m.range.location > cursor {
                let gap = ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                if !gap.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
            }
            let name = ns.substring(with: m.range(at: 1))
            let val = unescapeXml(ns.substring(with: m.range(at: 2)))
            attrs[name] = val
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            let tail = ns.substring(from: cursor)
            if !tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        }
        return attrs
    }

    private static func buildMention(from attrs: [String: String]) -> (id: String, mention: ComposerMention)? {
        guard let id = attrs["id"], !id.isEmpty, matchesRegex(refIdRegex, id),
              let kindRaw = attrs["kind"], let kind = MentionKind(rawValue: kindRaw),
              let label = attrs["label"], !label.isEmpty,
              let deviceId = attrs["device"], !deviceId.isEmpty,
              let deviceName = attrs["device_name"], !deviceName.isEmpty
        else { return nil }

        let color = attrs["color"].flatMap { $0.isEmpty ? nil : $0 }
        let encrypted: Bool? = attrs["encrypted"] == "true" ? true : nil

        switch kind {
        case .session:
            guard let sessionId = attrs["session"], !sessionId.isEmpty,
                  let agent = attrs["agent"], !agent.isEmpty,
                  let agentName = attrs["agent_name"], !agentName.isEmpty
            else { return nil }
            let cwd = attrs["cwd"].flatMap { $0.isEmpty ? nil : $0 }
            let m = ComposerMention(
                kind: .session,
                key: "session:\(deviceId):\(sessionId)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                sessionId: sessionId,
                agent: agent,
                agentName: agentName,
                cwd: cwd
            )
            return (id, m)

        case .project:
            guard let cwd = attrs["cwd"], !cwd.isEmpty else { return nil }
            let m = ComposerMention(
                kind: .project,
                key: "project:\(deviceId):\(cwd)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                cwd: cwd
            )
            return (id, m)

        case .agent:
            guard let agentId = attrs["agent"], !agentId.isEmpty,
                  let agentName = attrs["agent_name"], !agentName.isEmpty
            else { return nil }
            let m = ComposerMention(
                kind: .agent,
                key: "agent:\(deviceId):\(agentId)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                agentName: agentName,
                agentId: agentId
            )
            return (id, m)

        case .device:
            let platform = attrs["platform"].flatMap { $0.isEmpty ? nil : $0 }
            let presence: String? = (attrs["presence"] == "online" || attrs["presence"] == "offline") ? attrs["presence"] : nil
            let m = ComposerMention(
                kind: .device,
                key: "device:\(deviceId)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                platform: platform,
                presence: presence
            )
            return (id, m)

        case .file:
            guard let path = attrs["path"], !path.isEmpty else { return nil }
            let isDir: Bool? = attrs["is_dir"] == "true" ? true : nil
            let m = ComposerMention(
                kind: .file,
                key: "file:\(deviceId):\(path)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                path: path,
                isDir: isDir
            )
            return (id, m)
        }
    }

    private static func parseBodyWithRefs(
        _ body: String,
        refsById: [String: ComposerMention]
    ) -> (segments: [ComposerSegment], matchedCount: Int) {
        let chars = Array(body)
        var segments: [ComposerSegment] = []
        var matchedCount = 0
        var textStart = 0
        var i = 0
        var activeFence: (char: Character, len: Int)? = nil

        func flushText(_ end: Int) {
            if end > textStart {
                segments.append(.text(String(chars[textStart..<end])))
            }
        }

        while i < chars.count {
            if i == 0 || chars[i - 1] == "\n" {
                var lead = i
                while lead < chars.count && lead - i < 3 && chars[lead] == " " { lead += 1 }
                if lead < chars.count && (chars[lead] == "`" || chars[lead] == "~") {
                    let ch = chars[lead]
                    var runEnd = lead
                    while runEnd < chars.count && chars[runEnd] == ch { runEnd += 1 }
                    let runLen = runEnd - lead
                    if runLen >= 3 {
                        var lineEnd = runEnd
                        while lineEnd < chars.count && chars[lineEnd] != "\n" { lineEnd += 1 }
                        let rest = String(chars[runEnd..<lineEnd])
                        if activeFence == nil {
                            if ch == "~" || !rest.contains("`") {
                                activeFence = (ch, runLen)
                                i = lineEnd < chars.count ? lineEnd + 1 : chars.count
                                continue
                            }
                        } else if let fence = activeFence,
                                  fence.char == ch,
                                  runLen >= fence.len,
                                  rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            activeFence = nil
                            i = lineEnd < chars.count ? lineEnd + 1 : chars.count
                            continue
                        }
                    }
                }
            }

            if activeFence == nil && chars[i] == "@" && i + 1 < chars.count && chars[i + 1] == "[" {
                var j = i + 2
                var closed = false
                while j < chars.count {
                    let c = chars[j]
                    if c == "\\" && j + 1 < chars.count && (chars[j + 1] == "]" || chars[j + 1] == "\\") {
                        j += 2
                        continue
                    }
                    if c == "]" {
                        closed = true
                        break
                    }
                    if c == "\n" || c == "\r" { break }
                    j += 1
                }
                if closed && j + 2 < chars.count && chars[j + 1] == "(" && chars[j + 2] == "#" {
                    var closeParen = j + 3
                    while closeParen < chars.count && chars[closeParen] != ")" { closeParen += 1 }
                    if closeParen < chars.count && closeParen > j + 3 {
                        let refId = String(chars[(j + 3)..<closeParen])
                        if let ref = refsById[refId] {
                            flushText(i)
                            segments.append(.mention(ref))
                            matchedCount += 1
                            i = closeParen + 1
                            textStart = i
                            continue
                        }
                    }
                }
            }
            i += 1
        }

        flushText(chars.count)
        return (normalizeSegments(segments), matchedCount)
    }

    /// Deterministically parse a compiled `<aa-refs>` prompt back into inline text & mention pills.
    /// Returns `nil` for plain text, legacy messages, or any malformed block.
    public static func parseCompiledComposerPrompt(_ raw: String) -> ParsedCompiledPrompt? {
        let closeTag = "</aa-refs>"
        guard !raw.isEmpty, raw.contains(closeTag) else { return nil }
        var trimmed = raw
        while let last = trimmed.last, last.isWhitespace || last.isNewline {
            trimmed.removeLast()
        }
        guard trimmed.hasSuffix(closeTag) else { return nil }

        let closeIdx = trimmed.index(trimmed.endIndex, offsetBy: -closeTag.count)
        let openTag = "<aa-refs>\n"
        guard let openRange = trimmed[..<closeIdx].range(of: openTag, options: .backwards) else { return nil }
        guard openRange.lowerBound > trimmed.startIndex else { return nil }

        let prevIdx = trimmed.index(before: openRange.lowerBound)
        guard trimmed[prevIdx] == "\n" else { return nil }
        var bodyEnd = prevIdx
        if bodyEnd > trimmed.startIndex {
            let prevPrev = trimmed.index(before: bodyEnd)
            if trimmed[prevPrev] == "\n" {
                bodyEnd = prevPrev
            }
        }
        let body = String(trimmed[..<bodyEnd])
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }

        let refsInner = String(trimmed[openRange.upperBound..<closeIdx])
        var refsById: [String: ComposerMention] = [:]
        var mentions: [ComposerMention] = []

        for rawLine in refsInner.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            if line.hasPrefix("<!--") && line.hasSuffix("-->") { continue }
            let ns = line as NSString
            guard let m = refLineRegex.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)) else {
                return nil
            }
            let rawAttrs = ns.substring(with: m.range(at: 1))
            guard let attrs = parseXmlAttributes(rawAttrs),
                  let built = buildMention(from: attrs),
                  refsById[built.id] == nil
            else { return nil }
            refsById[built.id] = built.mention
            mentions.append(built.mention)
        }

        guard !mentions.isEmpty else { return nil }
        let (segments, matchedCount) = parseBodyWithRefs(body, refsById: refsById)
        guard matchedCount > 0 else { return nil }

        return ParsedCompiledPrompt(
            segments: segments,
            mentions: mentions,
            displayText: segmentsToDisplayText(segments)
        )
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
