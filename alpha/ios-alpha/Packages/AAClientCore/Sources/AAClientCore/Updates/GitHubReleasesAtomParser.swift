import Foundation

/// Structured release-note block rendered natively in SwiftUI without raw HTML.
public enum ReleaseNoteBlock: Sendable, Equatable, Hashable, Codable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case bullet(String)
    case codeBlock(String)
}

/// Parsed entry from GitHub's zero-rate-limit `releases.atom` feed.
public struct GitHubReleaseEntry: Sendable, Equatable, Hashable, Codable {
    public let tag: String
    public let version: String
    public let title: String
    public let htmlURL: URL
    public let releaseDate: String?
    /// Clean Markdown text with zero raw HTML tags.
    public let releaseNotes: String?
    /// Structured blocks mirroring `releaseNotes` for native typography rendering.
    public let releaseNoteBlocks: [ReleaseNoteBlock]

    public init(
        tag: String,
        version: String,
        title: String,
        htmlURL: URL,
        releaseDate: String?,
        releaseNotes: String?,
        releaseNoteBlocks: [ReleaseNoteBlock]
    ) {
        self.tag = tag
        self.version = version
        self.title = title
        self.htmlURL = htmlURL
        self.releaseDate = releaseDate
        self.releaseNotes = releaseNotes
        self.releaseNoteBlocks = releaseNoteBlocks
    }
}

/// Converts GitHub Releases Atom HTML (or plain Markdown bodies) into clean Markdown and
/// structured `ReleaseNoteBlock`s, guaranteeing no raw HTML tags leak into user-facing UI.
public enum ReleaseNotesHTMLCleaner {
    public struct CleanedNotes: Sendable, Equatable {
        public let markdown: String?
        public let blocks: [ReleaseNoteBlock]
    }

    public static func clean(_ raw: String) -> CleanedNotes {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return CleanedNotes(markdown: nil, blocks: [])
        }

        let blocks: [ReleaseNoteBlock]
        if looksLikeHTML(trimmed) {
            blocks = parseHTMLToBlocks(trimmed)
        } else {
            blocks = parsePlainMarkdownToBlocks(trimmed)
        }

        let filtered = blocks.filter { block in
            switch block {
            case .heading(_, let text), .paragraph(let text), .bullet(let text):
                let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                return !t.isEmpty && t != "No content."
            case .codeBlock(let code):
                return !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
        }

        guard !filtered.isEmpty else {
            return CleanedNotes(markdown: nil, blocks: [])
        }

        let markdown = renderMarkdown(from: filtered)
        return CleanedNotes(markdown: markdown, blocks: filtered)
    }

    public static func renderMarkdown(from blocks: [ReleaseNoteBlock]) -> String? {
        guard !blocks.isEmpty else { return nil }
        var sections: [String] = []
        var idx = 0
        while idx < blocks.count {
            switch blocks[idx] {
            case .heading(let level, let text):
                let hashes = String(repeating: "#", count: min(max(level, 1), 3))
                sections.append("\(hashes) \(text)")
                idx += 1
            case .paragraph(let text):
                sections.append(text)
                idx += 1
            case .codeBlock(let code):
                sections.append("```\n\(code)\n```")
                idx += 1
            case .bullet:
                var items: [String] = []
                while idx < blocks.count, case .bullet(let text) = blocks[idx] {
                    items.append("- \(text)")
                    idx += 1
                }
                sections.append(items.joined(separator: "\n"))
            }
        }
        let result = sections.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return result.isEmpty ? nil : result
    }

    /// Decodes standard named, decimal (`&#39;`), and hexadecimal (`&#x27;`) HTML entities once.
    public static func decodeHTMLEntities(_ input: String) -> String {
        guard input.contains("&") else { return input }
        var output = ""
        output.reserveCapacity(input.count)
        var i = input.startIndex
        while i < input.endIndex {
            if input[i] == "&", let semi = input[i...].firstIndex(of: ";") {
                let entityStart = input.index(after: i)
                let dist = input.distance(from: entityStart, to: semi)
                if dist >= 1, dist <= 16 {
                    let entity = String(input[entityStart..<semi])
                    if let decoded = decodeSingleEntity(entity) {
                        output.append(decoded)
                        i = input.index(after: semi)
                        continue
                    }
                }
            }
            output.append(input[i])
            i = input.index(after: i)
        }
        return output
    }

    // MARK: - HTML Tokenizer & Block Builder

    private enum HTMLToken {
        case tag(name: String, isClosing: Bool, isSelfClosing: Bool)
        case text(String)
    }

    private static func looksLikeHTML(_ text: String) -> Bool {
        // Detect real HTML tags like `<p>`, `<h2>`, `<ul>`, `<div ...>`, `<br/>`, `<a ...>`, `<code>`.
        var i = text.startIndex
        while let lt = text[i...].firstIndex(of: "<") {
            let next = text.index(after: lt)
            guard next < text.endIndex else { break }
            let ch = text[next]
            if ch == "/" || ch == "!" || ch.isASCII && ch.isLetter {
                if text[next...].firstIndex(of: ">") != nil {
                    return true
                }
            }
            i = next
        }
        return false
    }

    private static func tokenizeHTML(_ html: String) -> [HTMLToken] {
        var tokens: [HTMLToken] = []
        var textStart = html.startIndex
        var i = html.startIndex

        while i < html.endIndex {
            if html[i] == "<" {
                // HTML comment `<!-- ... -->`
                if html[i...].hasPrefix("<!--") {
                    if textStart < i {
                        tokens.append(.text(String(html[textStart..<i])))
                    }
                    if let endRange = html[i...].range(of: "-->") {
                        i = endRange.upperBound
                    } else {
                        i = html.endIndex
                    }
                    textStart = i
                    continue
                }

                // Attempt to read a tag respecting single/double quoted attribute values.
                if let tagEnd = findTagEnd(in: html, from: i) {
                    let inside = html[html.index(after: i)..<tagEnd]
                    if let parsed = parseTagHeader(inside) {
                        if textStart < i {
                            tokens.append(.text(String(html[textStart..<i])))
                        }
                        tokens.append(.tag(
                            name: parsed.name,
                            isClosing: parsed.isClosing,
                            isSelfClosing: parsed.isSelfClosing
                        ))
                        i = html.index(after: tagEnd)
                        textStart = i
                        continue
                    }
                }
            }
            i = html.index(after: i)
        }

        if textStart < html.endIndex {
            tokens.append(.text(String(html[textStart..<html.endIndex])))
        }
        return tokens
    }

    private static func findTagEnd(in html: String, from lt: String.Index) -> String.Index? {
        var i = html.index(after: lt)
        var quote: Character?
        while i < html.endIndex {
            let ch = html[i]
            if let q = quote {
                if ch == q { quote = nil }
            } else if ch == "\"" || ch == "'" {
                quote = ch
            } else if ch == ">" {
                return i
            }
            i = html.index(after: i)
        }
        return nil
    }

    private static func parseTagHeader(
        _ rawInside: Substring
    ) -> (name: String, isClosing: Bool, isSelfClosing: Bool)? {
        let trimmed = rawInside.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        var slice = trimmed[...]
        var isClosing = false
        if slice.first == "/" {
            isClosing = true
            slice = slice.dropFirst()
        } else if slice.first == "!" || slice.first == "?" {
            return (name: "!", isClosing: false, isSelfClosing: true)
        }

        let nameEnd = slice.firstIndex(where: { ch in
            !(ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == ":"))
        }) ?? slice.endIndex
        let name = String(slice[..<nameEnd]).lowercased()
        guard !name.isEmpty, name.first?.isASCII == true, name.first?.isLetter == true else {
            return nil
        }

        let isSelfClosing = !isClosing && trimmed.hasSuffix("/")
        return (name: name, isClosing: isClosing, isSelfClosing: isSelfClosing)
    }

    private static func parseHTMLToBlocks(_ html: String) -> [ReleaseNoteBlock] {
        let tokens = tokenizeHTML(html)
        var blocks: [ReleaseNoteBlock] = []

        var currentText = ""
        var activeHeadingLevel: Int?
        var inListItem = false
        var inPre = false
        var preBuffer = ""
        var ignoredDepth = 0
        var boldDepth = 0
        var italicDepth = 0
        var inlineCodeDepth = 0
        var pendingTableCellSeparator = false

        func flushInlineBuffer() {
            let normalized = normalizeInlineWhitespace(currentText)
            currentText = ""
            pendingTableCellSeparator = false
            guard !normalized.isEmpty else { return }
            if let level = activeHeadingLevel {
                blocks.append(.heading(level: level, text: normalized))
            } else if inListItem {
                blocks.append(.bullet(normalized))
            } else {
                blocks.append(.paragraph(normalized))
            }
        }

        func appendFormatted(_ text: String) {
            if pendingTableCellSeparator && !currentText.isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                currentText.append(" · ")
                pendingTableCellSeparator = false
            }
            currentText.append(text)
        }

        for token in tokens {
            switch token {
            case .text(let rawText):
                guard ignoredDepth == 0 else { continue }
                let decoded = decodeHTMLEntities(rawText)
                if inPre {
                    preBuffer.append(decoded)
                } else {
                    appendFormatted(decoded)
                }

            case .tag(let name, let isClosing, let isSelfClosing):
                if name == "script" || name == "style" || name == "svg" {
                    if isClosing {
                        ignoredDepth = max(0, ignoredDepth - 1)
                    } else if !isSelfClosing {
                        ignoredDepth += 1
                    }
                    continue
                }
                guard ignoredDepth == 0 else { continue }

                if name == "pre" {
                    if !isClosing {
                        flushInlineBuffer()
                        inPre = true
                        preBuffer = ""
                    } else {
                        let code = trimCodeBlock(preBuffer)
                        if !code.isEmpty {
                            blocks.append(.codeBlock(code))
                        }
                        inPre = false
                        preBuffer = ""
                    }
                    continue
                }

                if inPre {
                    if name == "br" {
                        preBuffer.append("\n")
                    }
                    continue
                }

                switch name {
                case "h1", "h2", "h3", "h4", "h5", "h6":
                    let level = Int(String(name.dropFirst())) ?? 2
                    if !isClosing {
                        flushInlineBuffer()
                        activeHeadingLevel = level
                    } else {
                        flushInlineBuffer()
                        activeHeadingLevel = nil
                    }

                case "li":
                    if !isClosing {
                        flushInlineBuffer()
                        inListItem = true
                    } else {
                        flushInlineBuffer()
                        inListItem = false
                    }

                case "ul", "ol":
                    flushInlineBuffer()
                    if isClosing {
                        inListItem = false
                    }

                case "p", "div", "section", "article", "blockquote", "tr", "hr":
                    flushInlineBuffer()

                case "td", "th":
                    if isClosing && !currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        pendingTableCellSeparator = true
                    }

                case "br":
                    currentText.append("\n")

                case "strong", "b":
                    if !isClosing {
                        if boldDepth == 0 { appendFormatted("**") }
                        boldDepth += 1
                    } else if boldDepth > 0 {
                        boldDepth -= 1
                        if boldDepth == 0 {
                            closeInlineDelimiter("**", in: &currentText)
                        }
                    }

                case "em", "i":
                    if !isClosing {
                        if italicDepth == 0 { appendFormatted("*") }
                        italicDepth += 1
                    } else if italicDepth > 0 {
                        italicDepth -= 1
                        if italicDepth == 0 {
                            closeInlineDelimiter("*", in: &currentText)
                        }
                    }

                case "code":
                    if !isClosing {
                        if inlineCodeDepth == 0 { appendFormatted("`") }
                        inlineCodeDepth += 1
                    } else if inlineCodeDepth > 0 {
                        inlineCodeDepth -= 1
                        if inlineCodeDepth == 0 {
                            closeInlineDelimiter("`", in: &currentText)
                        }
                    }

                default:
                    // Anchors (`<a>`), spans, images, etc.: preserve inner text cleanly, drop raw HTML tags.
                    break
                }
            }
        }

        if inPre {
            let code = trimCodeBlock(preBuffer)
            if !code.isEmpty {
                blocks.append(.codeBlock(code))
            }
        }
        flushInlineBuffer()
        return blocks
    }

    private static func closeInlineDelimiter(_ marker: String, in buffer: inout String) {
        if buffer.hasSuffix(marker) {
            // Empty formatted tag like `<strong></strong>` — strip stray opening marker.
            buffer.removeLast(marker.count)
            return
        }
        // Keep trailing space outside Markdown emphasis so `**Title **` becomes `**Title** `.
        var trailingSpaces = ""
        while let last = buffer.last, last == " " || last == "\t" {
            trailingSpaces.append(last)
            buffer.removeLast()
        }
        if buffer.hasSuffix(marker) {
            buffer.removeLast(marker.count)
            buffer.append(trailingSpaces)
            return
        }
        buffer.append(marker)
        buffer.append(trailingSpaces)
    }

    private static func normalizeInlineWhitespace(_ raw: String) -> String {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
            .map { line -> String in
                var collapsed = ""
                collapsed.reserveCapacity(line.count)
                var prevWasSpace = false
                for ch in line {
                    if ch == " " || ch == "\t" {
                        if !prevWasSpace {
                            collapsed.append(" ")
                            prevWasSpace = true
                        }
                    } else {
                        collapsed.append(ch)
                        prevWasSpace = false
                    }
                }
                return collapsed.trimmingCharacters(in: .whitespaces)
            }
            .filter { !$0.isEmpty }
        return lines.joined(separator: "\n")
    }

    private static func trimCodeBlock(_ raw: String) -> String {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        return normalized.trimmingCharacters(in: .newlines)
    }

    // MARK: - Plain Markdown Fallback Parser

    private static func parsePlainMarkdownToBlocks(_ markdown: String) -> [ReleaseNoteBlock] {
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [ReleaseNoteBlock] = []
        var paragraphLines: [String] = []
        var inFence = false
        var fenceLines: [String] = []

        func flushParagraph() {
            let joined = paragraphLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            paragraphLines.removeAll(keepingCapacity: true)
            if !joined.isEmpty {
                blocks.append(.paragraph(joined))
            }
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if !inFence {
                    flushParagraph()
                    inFence = true
                    fenceLines.removeAll(keepingCapacity: true)
                } else {
                    let code = fenceLines.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !code.isEmpty {
                        blocks.append(.codeBlock(code))
                    }
                    inFence = false
                    fenceLines.removeAll(keepingCapacity: true)
                }
                continue
            }

            if inFence {
                fenceLines.append(line)
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
                continue
            }

            if trimmed.hasPrefix("#") {
                let hashes = trimmed.prefix(while: { $0 == "#" })
                let after = trimmed.dropFirst(hashes.count)
                if hashes.count <= 6, after.first == " " {
                    flushParagraph()
                    let headingText = after.trimmingCharacters(in: .whitespaces)
                    if !headingText.isEmpty {
                        blocks.append(.heading(level: hashes.count, text: headingText))
                    }
                    continue
                }
            }

            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ") {
                flushParagraph()
                let item = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                if !item.isEmpty {
                    blocks.append(.bullet(item))
                }
                continue
            }

            paragraphLines.append(trimmed)
        }

        if inFence {
            let code = fenceLines.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !code.isEmpty {
                blocks.append(.codeBlock(code))
            }
        }
        flushParagraph()
        return blocks
    }

    private static func decodeSingleEntity(_ entity: String) -> String? {
        switch entity {
        case "amp": return "&"
        case "lt": return "<"
        case "gt": return ">"
        case "quot": return "\""
        case "apos", "#39": return "'"
        case "nbsp": return " "
        case "ndash": return "–"
        case "mdash": return "—"
        case "hellip": return "…"
        case "middot": return "·"
        case "copy": return "©"
        case "rarr": return "→"
        case "larr": return "←"
        default:
            if entity.hasPrefix("#x") || entity.hasPrefix("#X") {
                if let value = UInt32(entity.dropFirst(2), radix: 16),
                   let scalar = UnicodeScalar(value) {
                    return String(scalar)
                }
            } else if entity.hasPrefix("#") {
                if let value = UInt32(entity.dropFirst(1), radix: 10),
                   let scalar = UnicodeScalar(value) {
                    return String(scalar)
                }
            }
            return nil
        }
    }
}

/// Parses GitHub's zero-rate-limit `https://github.com/<owner>/<repo>/releases.atom` feed
/// using Foundation's `XMLParser` (works identically on iOS and macOS `swift test`).
public enum GitHubReleasesAtomParser {
    public static func parse(
        data: Data,
        defaultRepoBaseURL: URL = URL(string: "https://github.com/anywhere-labs/Agents-Anywhere")!
    ) -> [GitHubReleaseEntry] {
        let delegate = AtomXMLParserDelegate(defaultRepoBaseURL: defaultRepoBaseURL)
        let parser = XMLParser(data: data)
        parser.delegate = delegate
        parser.shouldProcessNamespaces = false
        parser.shouldReportNamespacePrefixes = false
        parser.shouldResolveExternalEntities = false
        _ = parser.parse()
        return delegate.entries
    }

    public static func parse(
        xml: String,
        defaultRepoBaseURL: URL = URL(string: "https://github.com/anywhere-labs/Agents-Anywhere")!
    ) -> [GitHubReleaseEntry] {
        parse(data: Data(xml.utf8), defaultRepoBaseURL: defaultRepoBaseURL)
    }

    private final class AtomXMLParserDelegate: NSObject, XMLParserDelegate {
        let defaultRepoBaseURL: URL
        var entries: [GitHubReleaseEntry] = []

        private var inEntry = false
        private var currentElement = ""
        private var currentID = ""
        private var currentTitle = ""
        private var currentUpdated = ""
        private var currentContent = ""
        private var currentLinkHref: String?

        init(defaultRepoBaseURL: URL) {
            self.defaultRepoBaseURL = defaultRepoBaseURL
        }

        func parser(
            _ parser: XMLParser,
            didStartElement elementName: String,
            namespaceURI: String?,
            qualifiedName qName: String?,
            attributes attributeDict: [String: String] = [:]
        ) {
            let name = elementName.lowercased()
            if name == "entry" {
                inEntry = true
                currentElement = ""
                currentID = ""
                currentTitle = ""
                currentUpdated = ""
                currentContent = ""
                currentLinkHref = nil
                return
            }
            guard inEntry else { return }
            currentElement = name
            if name == "link", let href = attributeDict["href"], !href.isEmpty {
                let rel = attributeDict["rel"]?.lowercased()
                if rel == nil || rel == "alternate" || currentLinkHref == nil {
                    currentLinkHref = href
                }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            guard inEntry else { return }
            switch currentElement {
            case "id":
                currentID.append(string)
            case "title":
                currentTitle.append(string)
            case "updated":
                currentUpdated.append(string)
            case "content":
                currentContent.append(string)
            default:
                break
            }
        }

        func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
            guard inEntry, let text = String(data: CDATABlock, encoding: .utf8) else { return }
            if currentElement == "content" {
                currentContent.append(text)
            } else if currentElement == "title" {
                currentTitle.append(text)
            }
        }

        func parser(
            _ parser: XMLParser,
            didEndElement elementName: String,
            namespaceURI: String?,
            qualifiedName qName: String?
        ) {
            let name = elementName.lowercased()
            if name == "entry" {
                if let entry = buildEntry() {
                    entries.append(entry)
                }
                inEntry = false
                currentElement = ""
            } else if currentElement == name {
                currentElement = ""
            }
        }

        private func buildEntry() -> GitHubReleaseEntry? {
            guard let (tag, htmlURL) = resolveTagAndURL() else { return nil }
            let version = (tag.hasPrefix("v") || tag.hasPrefix("V"))
                ? String(tag.dropFirst())
                : tag
            guard UpdateVersion.compare(version, "0.0.0") != nil else { return nil }

            let title = currentTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let updated = currentUpdated.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = ReleaseNotesHTMLCleaner.clean(currentContent)

            return GitHubReleaseEntry(
                tag: tag,
                version: version,
                title: title.isEmpty ? tag : title,
                htmlURL: htmlURL,
                releaseDate: updated.isEmpty ? nil : updated,
                releaseNotes: cleaned.markdown,
                releaseNoteBlocks: cleaned.blocks
            )
        }

        private func resolveTagAndURL() -> (tag: String, url: URL)? {
            if let href = currentLinkHref?.trimmingCharacters(in: .whitespacesAndNewlines),
               !href.isEmpty,
               let range = href.range(of: "/releases/tag/", options: .caseInsensitive) {
                let rawTag = String(href[range.upperBound...])
                    .split(separator: "?", maxSplits: 1).first.map(String.init) ?? ""
                let cleanRawTag = rawTag
                    .split(separator: "#", maxSplits: 1).first.map(String.init) ?? rawTag
                let decodedTag = cleanRawTag.removingPercentEncoding ?? cleanRawTag
                if !decodedTag.isEmpty, let url = URL(string: href) {
                    return (decodedTag, url)
                }
            }

            // Defensive fallback: GitHub Atom entry `<id>` ends with `/<tag>`
            let trimmedID = currentID.trimmingCharacters(in: .whitespacesAndNewlines)
            if let lastSlash = trimmedID.lastIndex(of: "/") {
                let rawTag = String(trimmedID[trimmedID.index(after: lastSlash)...])
                let decodedTag = rawTag.removingPercentEncoding ?? rawTag
                if !decodedTag.isEmpty {
                    let fallbackURL = defaultRepoBaseURL
                        .appendingPathComponent("releases")
                        .appendingPathComponent("tag")
                        .appendingPathComponent(decodedTag)
                    return (decodedTag, fallbackURL)
                }
            }
            return nil
        }
    }
}
