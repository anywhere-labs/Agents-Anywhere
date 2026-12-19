// Atomic inline `@` mention pill attachment (`NSTextAttachment`) and bidirectional
// `NSAttributedString` <-> `[ComposerSegment]` codec for `NativeComposerEditor`.

import AAClientCore
import UIKit

nonisolated final class MentionPillAttachment: NSTextAttachment {
    let mention: ComposerMention

    @MainActor
    init(
        mention: ComposerMention,
        font: UIFont,
        traitCollection: UITraitCollection,
        maxWidth: CGFloat = 188
    ) {
        self.mention = mention
        super.init(data: nil, ofType: nil)
        self.accessibilityLabel = mention.label
        refresh(font: font, traitCollection: traitCollection, maxWidth: maxWidth)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("MentionPillAttachment does not support NSCoder")
    }

    @MainActor
    func refresh(font: UIFont, traitCollection: UITraitCollection, maxWidth: CGFloat = 188) {
        let isDark = traitCollection.userInterfaceStyle == .dark
        let scale = max(traitCollection.displayScale, 2.0)

        let outerMarginX: CGFloat = 2.5
        let padLeft: CGFloat = 6.5
        let padRight: CGFloat = 7.0
        let iconGap: CGFloat = 4.5
        let iconBoxSize: CGFloat = 13.5

        let pillHeight = max(21, ceil(font.lineHeight) - 1)
        let cornerRadius: CGFloat = 6.5
        let labelFont = UIFont.systemFont(ofSize: max(12, round(font.pointSize * 0.87)), weight: .medium)

        let labelColor: UIColor = isDark
            ? UIColor.white.withAlphaComponent(0.94)
            : UIColor.black.withAlphaComponent(0.90)
        let iconColor: UIColor = isDark
            ? UIColor.white.withAlphaComponent(0.86)
            : UIColor.black.withAlphaComponent(0.78)
        let fillColor: UIColor = isDark
            ? UIColor.white.withAlphaComponent(0.115)
            : UIColor.black.withAlphaComponent(0.065)
        let borderColor: UIColor = isDark
            ? UIColor.white.withAlphaComponent(0.18)
            : UIColor.black.withAlphaComponent(0.13)
        let dotRingColor: UIColor = isDark
            ? UIColor(white: 0.16, alpha: 1.0)
            : UIColor(white: 0.94, alpha: 1.0)

        let swatchColor = DevicePalette
            .resolve(deviceID: mention.deviceId, customColorID: mention.deviceColor)
            .uiColor(for: traitCollection.userInterfaceStyle)

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let labelAttrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: labelColor,
            .paragraphStyle: paragraph,
        ]
        let displayLabel = mention.label.isEmpty ? mention.key : mention.label
        let maxLabelWidth = max(60, maxWidth - outerMarginX * 2 - padLeft - iconBoxSize - iconGap - padRight)
        let rawLabelSize = (displayLabel as NSString).size(withAttributes: labelAttrs)
        let labelWidth = min(ceil(rawLabelSize.width), maxLabelWidth)
        let labelHeight = ceil(labelFont.lineHeight)

        let pillWidth = padLeft + iconBoxSize + iconGap + labelWidth + padRight
        let totalWidth = ceil(pillWidth + outerMarginX * 2)
        let totalSize = CGSize(width: totalWidth, height: pillHeight)

        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = false

        let rendered = UIGraphicsImageRenderer(size: totalSize, format: format).image { ctx in
            let cg = ctx.cgContext
            let pillRect = CGRect(x: outerMarginX, y: 0.5, width: pillWidth, height: pillHeight - 1.0)
            let pillPath = UIBezierPath(roundedRect: pillRect, cornerRadius: cornerRadius)

            fillColor.setFill()
            pillPath.fill()

            borderColor.setStroke()
            pillPath.lineWidth = 0.65
            pillPath.stroke()

            // Leading semantic icon
            let iconRect = CGRect(
                x: pillRect.minX + padLeft,
                y: pillRect.midY - iconBoxSize / 2,
                width: iconBoxSize,
                height: iconBoxSize
            )
            drawIcon(
                in: iconRect,
                cg: cg,
                iconColor: iconColor,
                swatchColor: swatchColor,
                dotRingColor: dotRingColor,
                isDark: isDark
            )

            // Truncated label optically centered vertically
            let labelRect = CGRect(
                x: iconRect.maxX + iconGap,
                y: floor(pillRect.midY - labelHeight / 2) + 0.5,
                width: labelWidth,
                height: labelHeight
            )
            (displayLabel as NSString).draw(
                with: labelRect,
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                attributes: labelAttrs,
                context: nil
            )
        }

        self.image = rendered
        // Align pill optically with `.body` text baseline without expanding single-line height.
        let verticalOffset = floor(font.descender + (font.lineHeight - pillHeight) / 2) + 0.5
        self.bounds = CGRect(x: 0, y: verticalOffset, width: totalSize.width, height: totalSize.height)
    }

    @MainActor
    private func drawIcon(
        in rect: CGRect,
        cg: CGContext,
        iconColor: UIColor,
        swatchColor: UIColor,
        dotRingColor: UIColor,
        isDark: Bool
    ) {
        switch mention.kind {
        case .session:
            drawTintedAsset(named: SessionAgentIcon.assetName(for: mention.agent ?? ""), in: rect, color: iconColor)
            drawCornerDot(in: rect, dotColor: swatchColor, ringColor: dotRingColor, cg: cg)

        case .agent:
            drawTintedAsset(named: SessionAgentIcon.assetName(for: mention.agentId ?? ""), in: rect, color: iconColor)
            drawCornerDot(in: rect, dotColor: swatchColor, ringColor: dotRingColor, cg: cg)

        case .project:
            drawTintedAsset(named: "aa-Folder", in: rect, color: iconColor)
            drawCornerDot(in: rect, dotColor: swatchColor, ringColor: dotRingColor, cg: cg)

        case .device:
            if mention.deviceEncrypted == true {
                let lockRect = rect.insetBy(dx: 0.75, dy: 0.75)
                drawTintedAsset(named: "aa-Lock", in: lockRect, color: iconColor)
            } else {
                let dotDiameter: CGFloat = 7.5
                let dotRect = CGRect(
                    x: rect.midX - dotDiameter / 2,
                    y: rect.midY - dotDiameter / 2,
                    width: dotDiameter,
                    height: dotDiameter
                )
                let fill: UIColor = mention.presence == "offline"
                    ? (isDark ? UIColor.white.withAlphaComponent(0.36) : UIColor.black.withAlphaComponent(0.32))
                    : swatchColor
                fill.setFill()
                cg.fillEllipse(in: dotRect)
            }

        case .file:
            let assetName: String
            if mention.isDir == true {
                assetName = "aa-Folder"
            } else {
                let sym = AppFileSymbol.name(for: mention.label)
                assetName = AppSymbolAssets.names[sym] ?? "aa-FileText"
            }
            drawTintedAsset(named: assetName, in: rect, color: iconColor)
        }
    }

    private func drawTintedAsset(named assetName: String, in rect: CGRect, color: UIColor) {
        guard let raw = UIImage(named: assetName) else { return }
        let tinted = raw.withRenderingMode(.alwaysTemplate).withTintColor(color, renderingMode: .alwaysOriginal)
        tinted.draw(in: rect)
    }

    private func drawCornerDot(in iconRect: CGRect, dotColor: UIColor, ringColor: UIColor, cg: CGContext) {
        let dotDiameter: CGFloat = 5.5
        let ringExpand: CGFloat = 1.1
        let dotRect = CGRect(
            x: iconRect.maxX - dotDiameter + 1.5,
            y: iconRect.maxY - dotDiameter + 1.5,
            width: dotDiameter,
            height: dotDiameter
        )
        ringColor.setFill()
        cg.fillEllipse(in: dotRect.insetBy(dx: -ringExpand, dy: -ringExpand))
        dotColor.setFill()
        cg.fillEllipse(in: dotRect)
    }
}

// MARK: - Bidirectional NSAttributedString <-> [ComposerSegment] Codec

@MainActor
enum MentionAttributedStringCodec {
    static func defaultTypingAttributes(font: UIFont = .preferredFont(forTextStyle: .body)) -> [NSAttributedString.Key: Any] {
        [
            .font: font,
            .foregroundColor: UIColor.label,
        ]
    }

    static func buildAttributedString(
        from segments: [ComposerSegment],
        font: UIFont,
        traitCollection: UITraitCollection,
        maxPillWidth: CGFloat = 188
    ) -> NSAttributedString {
        let normalized = ComposerMentions.normalizeSegments(segments)
        let attrs = defaultTypingAttributes(font: font)
        let out = NSMutableAttributedString()
        for seg in normalized {
            switch seg {
            case .text(let value):
                out.append(NSAttributedString(string: value, attributes: attrs))
            case .mention(let mention):
                let attachment = MentionPillAttachment(
                    mention: mention,
                    font: font,
                    traitCollection: traitCollection,
                    maxWidth: maxPillWidth
                )
                let attStr = NSMutableAttributedString(attachment: attachment)
                attStr.addAttributes(attrs, range: NSRange(location: 0, length: attStr.length))
                out.append(attStr)
            }
        }
        return out
    }

    static func extractSegments(from attributed: NSAttributedString) -> [ComposerSegment] {
        let length = attributed.length
        guard length > 0 else { return [] }
        let rawString = attributed.string
        // O(1) fast path for plain-text typing (no inline mention attachments present).
        if !rawString.utf16.contains(0xFFFC) {
            return rawString.isEmpty ? [] : [.text(rawString)]
        }
        var out: [ComposerSegment] = []
        let nsString = rawString as NSString
        attributed.enumerateAttribute(.attachment, in: NSRange(location: 0, length: length), options: []) { value, range, _ in
            if let pill = value as? MentionPillAttachment {
                out.append(.mention(pill.mention))
            } else {
                let raw = nsString.substring(with: range)
                let cleaned = raw.replacingOccurrences(of: "\u{FFFC}", with: "")
                if !cleaned.isEmpty {
                    out.append(.text(cleaned))
                }
            }
        }
        return ComposerMentions.normalizeSegments(out)
    }

    /// Inspects the contiguous text run immediately before a collapsed caret (stopping at any pill attachment or newline)
    /// and returns the matching `AtTriggerMatch` together with its exact UTF-16 `NSRange` inside `attributed`.
    static func detectActiveTrigger(
        in attributed: NSAttributedString,
        selectedRange: NSRange
    ) -> (match: AtTriggerMatch, documentRange: NSRange)? {
        guard selectedRange.length == 0 else { return nil }
        let caret = selectedRange.location
        guard caret > 0, caret <= attributed.length else { return nil }

        let nsString = attributed.string as NSString
        // Walk backwards from caret stopping at any attachment (0xFFFC / `.attachment`) or newline (`\n`).
        var runStart = caret
        while runStart > 0 {
            let idx = runStart - 1
            let unit = nsString.character(at: idx)
            if unit == 0x000A || unit == 0x000D || unit == 0xFFFC {
                break
            }
            if attributed.attribute(.attachment, at: idx, effectiveRange: nil) != nil {
                break
            }
            runStart = idx
        }
        guard runStart < caret else { return nil }
        let run = nsString.substring(with: NSRange(location: runStart, length: caret - runStart))
        guard let match = ComposerMentions.detectAtTrigger(run) else { return nil }
        let docRange = NSRange(location: runStart + match.start, length: match.end - match.start)
        return (match, docRange)
    }
}
