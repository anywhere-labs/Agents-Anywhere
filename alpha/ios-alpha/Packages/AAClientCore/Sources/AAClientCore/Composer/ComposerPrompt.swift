import Foundation

// Compact v2 prompts and legacy v1 parsing share the same fence-aware inline scanner.
extension ComposerMentions {
    private static let refIdRegex = try! NSRegularExpression(pattern: #"^r[1-9][0-9]*$"#)
    private static let refLineRegex = try! NSRegularExpression(pattern: #"^<ref\s+([^>]+?)(?:\s*\/>|>([\s\S]*?)<\/ref>)$"#)
    private static let xmlAttrRegex = try! NSRegularExpression(pattern: #"([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)""#)
    private static let xmlEntityRegex = try! NSRegularExpression(pattern: #"&(?:quot|apos|lt|gt|amp|#10|#13);"#)

    private static func matchesRegex(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(location: 0, length: (value as NSString).length)
        return regex.firstMatch(in: value, options: [], range: range) != nil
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

    private static func localPath(_ m: ComposerMention, _ context: CompilePromptContext) -> Bool {
        !context.isOrchesAssistant && (m.kind == .file || m.kind == .project) &&
            m.deviceEncrypted != true && !m.deviceId.isEmpty && m.deviceId == context.currentDeviceId
    }

    private static func hint(_ refs: [ComposerMention], _ context: CompilePromptContext) -> String {
        let zh = context.locale != "en"
        if context.isOrchesAssistant {
            return zh ? "引用资源：请使用已挂载的 Agents Anywhere 工具按以下标识访问" : "Referenced resources: use your Agents Anywhere tools with these exact identifiers"
        }
        if refs.allSatisfy({ localPath($0, context) }) {
            return zh ? "引用的本机资源，可直接访问本地路径" : "Referenced local resources on this device; access paths directly"
        }
        let hint = zh ? "引用资源：可用 orches CLI（详见 agents-anywhere skill 或 orches --help）查看或协同" : "Referenced resources: use orches CLI (see agents-anywhere skill or orches --help) to inspect or coordinate"
        guard refs.contains(where: { $0.deviceEncrypted == true && $0.deviceId != context.currentDeviceId }) else { return hint }
        return hint + (zh ? "；带 encrypted=\"true\" 的端到端加密设备仅可在该设备本地访问" : "; refs with encrypted=\"true\" are E2EE and only accessible locally on that device")
    }

    private static func serializeRefElement(_ refId: String, _ mention: ComposerMention, context: CompilePromptContext) -> String {
        var attrs: [(String, String)] = [
            ("id", refId),
            ("kind", mention.kind.rawValue),
        ]
        if !localPath(mention, context) {
            attrs.append(("device", mention.deviceId))
            attrs.append(("device_name", mention.deviceName))
        }
        if mention.deviceEncrypted == true { attrs.append(("encrypted", "true")) }

        switch mention.kind {
        case .session:
            attrs.append(("session", mention.sessionId ?? ""))
            attrs.append(("agent", mention.agent ?? ""))
            if let cwd = mention.cwd, !cwd.isEmpty { attrs.append(("cwd", cwd)) }
        case .project:
            attrs.append(("cwd", mention.cwd ?? ""))
        case .agent:
            attrs.append(("agent", mention.agentId ?? ""))
        case .device:
            if let platform = mention.platform, !platform.isEmpty { attrs.append(("platform", platform)) }
        case .file:
            attrs.append(("path", mention.path ?? ""))
            if mention.isDir == true { attrs.append(("is_dir", "true")) }
        }

        let attrStr = attrs.map { "\($0.0)=\"\(escapeXmlAttr($0.1))\"" }.joined(separator: " ")
        return "<ref \(attrStr) />"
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
        let comment = "<!-- \(hint(uniqueEntries.map(\.mention), context)) -->"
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
            guard attrs[name] == nil, cursor == 0 || m.range.location > cursor else { return nil }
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

    private static func buildMention(from attrs: [String: String], label inline: String, deviceID: String?, name: String?) -> (id: String, mention: ComposerMention)? {
        guard let id = attrs["id"], !id.isEmpty, matchesRegex(refIdRegex, id),
              let kindRaw = attrs["kind"], let kind = MentionKind(rawValue: kindRaw),
              !(attrs["label"] ?? inline).isEmpty
        else { return nil }
        let label = attrs["label"] ?? inline
        let local = (kind == .file || kind == .project) && attrs["encrypted"] != "true" &&
            attrs["device"] == nil && attrs["device_name"] == nil
        let deviceId = local ? (deviceID ?? "") : (attrs["device"] ?? "")
        let deviceName = local ? (name ?? deviceId) : (attrs["device_name"] ?? "")
        guard local || (!deviceId.isEmpty && !deviceName.isEmpty) else { return nil }

        let color = attrs["color"].flatMap { $0.isEmpty ? nil : $0 }
        let encrypted: Bool? = attrs["encrypted"] == "true" ? true : nil

        switch kind {
        case .session:
            guard let sessionId = attrs["session"], !sessionId.isEmpty,
                  let agent = attrs["agent"], !agent.isEmpty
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
                agentName: attrs["agent_name"] ?? agent,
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
            guard let agentId = attrs["agent"], !agentId.isEmpty
            else { return nil }
            let m = ComposerMention(
                kind: .agent,
                key: "agent:\(deviceId):\(agentId)",
                label: label,
                deviceId: deviceId,
                deviceName: deviceName,
                deviceColor: color,
                deviceEncrypted: encrypted,
                agentName: attrs["agent_name"] ?? agentId,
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
        resolve: (String, String) -> ComposerMention?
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
                        let label = String(chars[(i + 2)..<j])
                            .replacingOccurrences(of: "\\]", with: "]")
                            .replacingOccurrences(of: "\\\\", with: "\\")
                        if let ref = resolve(refId, label) {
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
    public static func parseCompiledComposerPrompt(_ raw: String, deviceId: String? = nil, deviceName: String? = nil) -> ParsedCompiledPrompt? {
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
        var refs: [String: [String: String]] = [:]
        var order: [String] = []

        for rawLine in refsInner.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            if line.hasPrefix("<!--") && line.hasSuffix("-->") { continue }
            let ns = line as NSString
            guard let m = refLineRegex.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)) else {
                return nil
            }
            let rawAttrs = ns.substring(with: m.range(at: 1))
            guard let attrs = parseXmlAttributes(rawAttrs), let id = attrs["id"], refs[id] == nil else { return nil }
            refs[id] = attrs
            order.append(id)
        }

        var resolved: [String: ComposerMention] = [:]
        let (segments, matchedCount) = parseBodyWithRefs(body) { id, label in
            guard let attrs = refs[id],
                  let built = buildMention(from: attrs, label: label, deviceID: deviceId, name: deviceName) else { return nil }
            if resolved[id] == nil { resolved[id] = built.mention }
            return built.mention
        }
        guard matchedCount > 0 else { return nil }
        for (id, attrs) in refs where resolved[id] == nil {
            guard let legacy = buildMention(from: attrs, label: "", deviceID: deviceId, name: deviceName) else { return nil }
            resolved[id] = legacy.mention
        }
        let mentions = order.compactMap { resolved[$0] }
        return ParsedCompiledPrompt(
            segments: segments,
            mentions: mentions,
            displayText: segmentsToDisplayText(segments)
        )
    }
}
