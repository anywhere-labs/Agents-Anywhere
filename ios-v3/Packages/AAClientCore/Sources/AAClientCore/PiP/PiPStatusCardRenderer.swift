// Pure CoreGraphics + CoreText + CoreVideo renderer for the 16:9 Picture-in-Picture live monitor card.
// Lives in `AAClientCore` (zero UIKit/AVKit imports) so layout, IOSurface pixel buffer allocation,
// and Retina PNG snapshots are deterministically verified by `swift test` on macOS and iOS alike.

import CoreGraphics
import CoreText
import CoreVideo
import Foundation
import ImageIO
import os
import UniformTypeIdentifiers

public enum PiPCardColorScheme: String, Sendable, Hashable {
    case dark
    case light
}

public struct PiPStatusCardRenderer: Sendable {
    /// 16:9 Retina canvas (720×405) crisp across iPhone compact and expanded PiP window sizes.
    public static let width: Int = 720
    public static let height: Int = 405
    public static let cgSize = CGSize(width: CGFloat(width), height: CGFloat(height))

    private struct IconImageCacheState {
        var images: [String: CGImage] = [:]
        var order: [String] = []
    }

    private static let iconImageCache = OSAllocatedUnfairLock(initialState: IconImageCacheState())
    private static let maxCachedIcons = 48

    private static func cachedIconImage(for row: PiPMonitorRow) -> CGImage? {
        let colorKey = NotificationDeviceColor.resolve(deviceID: row.deviceID, customColorID: row.deviceColorID)?.rawValue ?? ""
        let key = "\(row.agentID ?? "")|\(row.agentLabel)|\(colorKey)"
        if let hit = iconImageCache.withLock({ $0.images[key] }) {
            return hit
        }
        let iconSpec = NotificationIconSpec(
            agent: row.agentID,
            agentName: row.agentLabel,
            deviceID: row.deviceID,
            deviceColor: row.deviceColorID,
            isOrches: false
        )
        guard let rendered = NotificationIconRenderer.renderCGImage(iconSpec, shape: .roundedTile, scale: 1.0) else {
            return nil
        }
        iconImageCache.withLock { state in
            if state.images[key] == nil {
                if state.order.count >= maxCachedIcons, let oldest = state.order.first {
                    state.order.removeFirst()
                    state.images.removeValue(forKey: oldest)
                }
                state.order.append(key)
            }
            state.images[key] = rendered
        }
        return rendered
    }

    private struct Palette {
        let background: CGColor
        let border: CGColor
        let divider: CGColor
        let cardFill: CGColor
        let cardBorder: CGColor
        let approvalCardFill: CGColor
        let approvalCardBorder: CGColor
        let primaryText: CGColor
        let secondaryText: CGColor
        let mutedText: CGColor
        let emeraldFill: CGColor
        let emeraldText: CGColor
        let emeraldDot: CGColor
        let amberFill: CGColor
        let amberText: CGColor
        let unreadFill: CGColor
        let unreadText: CGColor
        let unreadDot: CGColor
    }

    /// Creates an IOSurface-backed `CVPixelBufferPool` (`kCVPixelFormatType_32BGRA`, `720×405`)
    /// required by `AVSampleBufferDisplayLayer` to cross the iOS PiP XPC compositor boundary cleanly.
    public static func makePixelBufferPool() -> CVPixelBufferPool? {
        let poolAttrs: [CFString: Any] = [
            kCVPixelBufferPoolMinimumBufferCountKey: 3,
        ]
        let bufferAttrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey: width,
            kCVPixelBufferHeightKey: height,
            kCVPixelBufferCGImageCompatibilityKey: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey: true,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
        ]
        var pool: CVPixelBufferPool?
        let status = CVPixelBufferPoolCreate(
            kCFAllocatorDefault,
            poolAttrs as CFDictionary,
            bufferAttrs as CFDictionary,
            &pool
        )
        guard status == kCVReturnSuccess else { return nil }
        return pool
    }

    /// Renders `snapshot` directly into an IOSurface-backed `CVPixelBuffer` (from `pool` when provided).
    public static func renderPixelBuffer(
        snapshot: PiPMonitorSnapshot,
        scheme: PiPCardColorScheme,
        pulsePhase: Int = 0,
        pool: CVPixelBufferPool? = nil
    ) -> CVPixelBuffer? {
        var buffer: CVPixelBuffer?
        let status: CVReturn
        if let pool {
            status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer)
        } else {
            let attrs: [CFString: Any] = [
                kCVPixelBufferCGImageCompatibilityKey: true,
                kCVPixelBufferCGBitmapContextCompatibilityKey: true,
                kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
            ]
            status = CVPixelBufferCreate(
                kCFAllocatorDefault,
                width,
                height,
                kCVPixelFormatType_32BGRA,
                attrs as CFDictionary,
                &buffer
            )
        }
        guard status == kCVReturnSuccess, let pixelBuffer = buffer else {
            return nil
        }

        // Tag standard sRGB / Rec.709 colorimetry so AVSampleBufferDisplayLayer preserves exact UI contrast.
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferColorPrimariesKey,
            kCVImageBufferColorPrimaries_ITU_R_709_2,
            .shouldPropagate
        )
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferTransferFunctionKey,
            kCVImageBufferTransferFunction_sRGB,
            .shouldPropagate
        )
        CVBufferSetAttachment(
            pixelBuffer,
            kCVImageBufferYCbCrMatrixKey,
            kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            .shouldPropagate
        )

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

        guard let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) else {
            return nil
        }
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

        guard let ctx = CGContext(
            data: baseAddress,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }

        draw(snapshot: snapshot, scheme: scheme, pulsePhase: pulsePhase, in: ctx)
        return pixelBuffer
    }

    /// Renders `snapshot` into a `CGImage` (for previews and unit tests).
    public static func renderCGImage(
        snapshot: PiPMonitorSnapshot,
        scheme: PiPCardColorScheme,
        pulsePhase: Int = 0
    ) -> CGImage? {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        draw(snapshot: snapshot, scheme: scheme, pulsePhase: pulsePhase, in: ctx)
        return ctx.makeImage()
    }

    /// Encodes `snapshot` as PNG bytes for visual verification & debugging.
    public static func renderPNGData(
        snapshot: PiPMonitorSnapshot,
        scheme: PiPCardColorScheme,
        pulsePhase: Int = 0
    ) -> Data? {
        guard let cgImage = renderCGImage(snapshot: snapshot, scheme: scheme, pulsePhase: pulsePhase) else {
            return nil
        }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            out as CFMutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }

    // MARK: - CoreGraphics Layout (Top-Down Logical 720×405 Coordinates)

    private static func draw(
        snapshot: PiPMonitorSnapshot,
        scheme: PiPCardColorScheme,
        pulsePhase: Int,
        in ctx: CGContext
    ) {
        let palette = palette(for: scheme)
        let w = CGFloat(width)
        let h = CGFloat(height)

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.setShouldSmoothFonts(true)
        ctx.interpolationQuality = .high

        // Flip to top-left origin y-down coordinate system.
        ctx.saveGState()
        ctx.translateBy(x: 0, y: h)
        ctx.scaleBy(x: 1, y: -1)

        // 1. Solid opaque background (PiP windows have system rounded corners).
        ctx.setFillColor(palette.background)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

        let marginX: CGFloat = 24
        let contentWidth = w - marginX * 2

        // 2. Header bar (`y: 18 .. 64`)
        drawHeader(
            snapshot: snapshot,
            palette: palette,
            pulsePhase: pulsePhase,
            marginX: marginX,
            contentWidth: contentWidth,
            in: ctx
        )

        // Subtle separator line
        ctx.setFillColor(palette.divider)
        ctx.fill(CGRect(x: marginX, y: 74, width: contentWidth, height: 1.5))

        // 3. Body list (`y: 86 .. 386`)
        let bodyTop: CGFloat = 86
        let bodyBottom: CGFloat = h - 20

        if snapshot.rows.isEmpty {
            drawEmptyState(
                snapshot: snapshot,
                palette: palette,
                rect: CGRect(x: marginX, y: bodyTop, width: contentWidth, height: bodyBottom - bodyTop),
                in: ctx
            )
        } else {
            let hasOverflowFooter = snapshot.overflowCount > 0
            let footerHeight: CGFloat = hasOverflowFooter ? 26 : 0
            let listHeight = (bodyBottom - bodyTop) - footerHeight
            let rowCount = snapshot.rows.count
            let gap: CGFloat = rowCount >= 4 ? 8 : 10
            let maxRowHeight: CGFloat = rowCount >= 4 ? 66 : 74
            let computedRowHeight = floor((listHeight - gap * CGFloat(max(0, rowCount - 1))) / CGFloat(max(1, rowCount)))
            let rowHeight = min(maxRowHeight, max(54, computedRowHeight))

            var cursorY = bodyTop
            for row in snapshot.rows {
                let rowRect = CGRect(x: marginX, y: cursorY, width: contentWidth, height: rowHeight)
                drawConversationRow(
                    row: row,
                    palette: palette,
                    pulsePhase: pulsePhase,
                    rect: rowRect,
                    in: ctx
                )
                cursorY += rowHeight + gap
            }

            if hasOverflowFooter {
                let overflowText = "还有 \(snapshot.overflowCount) 个活跃或未读对话"
                let font = systemFont(size: 16.5, weight: 0.1)
                drawSingleLineText(
                    overflowText,
                    font: font,
                    color: palette.mutedText,
                    rect: CGRect(x: marginX, y: bodyBottom - 22, width: contentWidth, height: 22),
                    alignment: .center,
                    in: ctx
                )
            }
        }

        ctx.restoreGState()
    }

    private static func drawHeader(
        snapshot: PiPMonitorSnapshot,
        palette: Palette,
        pulsePhase: Int,
        marginX: CGFloat,
        contentWidth: CGFloat,
        in ctx: CGContext
    ) {
        let centerY: CGFloat = 44

        // Status pulse dot on the left of brand title
        let dotSize: CGFloat = 10
        let dotColor: CGColor
        let dotAlpha: CGFloat
        if snapshot.waitingApprovalCount > 0 {
            dotColor = palette.amberText
            dotAlpha = (pulsePhase % 2 == 0) ? 1.0 : 0.55
        } else if snapshot.runningCount > 0 {
            dotColor = palette.emeraldDot
            dotAlpha = (pulsePhase % 2 == 0) ? 1.0 : 0.50
        } else if snapshot.onlineDeviceCount > 0 {
            dotColor = palette.emeraldDot
            dotAlpha = 0.85
        } else {
            dotColor = palette.mutedText
            dotAlpha = 0.5
        }

        ctx.saveGState()
        ctx.setAlpha(dotAlpha)
        ctx.setFillColor(dotColor)
        ctx.fillEllipse(in: CGRect(x: marginX, y: centerY - dotSize / 2, width: dotSize, height: dotSize))
        ctx.restoreGState()

        // Brand title
        let titleFont = systemFont(size: 22, weight: 0.35)
        drawSingleLineText(
            "Agents Anywhere",
            font: titleFont,
            color: palette.primaryText,
            rect: CGRect(x: marginX + 18, y: centerY - 15, width: 250, height: 30),
            alignment: .left,
            in: ctx
        )

        // Right-aligned summary pills
        var pills: [(text: String, fill: CGColor, fg: CGColor)] = []
        if snapshot.waitingApprovalCount > 0 {
            pills.append(("\(snapshot.waitingApprovalCount) 待审批", palette.amberFill, palette.amberText))
        }
        if snapshot.runningCount > 0 {
            pills.append(("\(snapshot.runningCount) 运行中", palette.emeraldFill, palette.emeraldText))
        }
        if snapshot.unreadCount > 0 {
            pills.append(("\(snapshot.unreadCount) 未读", palette.unreadFill, palette.unreadText))
        }

        let rightEdge = marginX + contentWidth
        if !pills.isEmpty {
            let pillFont = systemFont(size: 16.5, weight: 0.28)
            var cursorRight = rightEdge
            for pill in pills.reversed() {
                let textWidth = measureSingleLineWidth(pill.text, font: pillFont)
                let pillW = ceil(textWidth) + 22
                let pillH: CGFloat = 30
                let pillX = cursorRight - pillW
                let pillRect = CGRect(x: pillX, y: centerY - pillH / 2, width: pillW, height: pillH)
                drawPill(
                    text: pill.text,
                    font: pillFont,
                    fill: pill.fill,
                    textColor: pill.fg,
                    dotColor: nil,
                    dotAlpha: 1,
                    rect: pillRect,
                    in: ctx
                )
                cursorRight = pillX - 8
            }
        } else {
            let subtitle: String
            if snapshot.onlineDeviceCount > 0 {
                subtitle = snapshot.isLanOnlyMode
                    ? "局域网已连接 · \(snapshot.onlineDeviceCount) 台在线"
                    : "已连接 · \(snapshot.onlineDeviceCount) 台在线"
            } else {
                subtitle = snapshot.isLanOnlyMode ? "局域网连接中" : "实时监看中"
            }
            let subFont = systemFont(size: 17, weight: 0.1)
            drawSingleLineText(
                subtitle,
                font: subFont,
                color: palette.secondaryText,
                rect: CGRect(x: rightEdge - 300, y: centerY - 12, width: 300, height: 24),
                alignment: .right,
                in: ctx
            )
        }
    }

    private static func drawConversationRow(
        row: PiPMonitorRow,
        palette: Palette,
        pulsePhase: Int,
        rect: CGRect,
        in ctx: CGContext
    ) {
        let isApproval = row.category == .waitingApproval
        let cornerRadius: CGFloat = 15
        let cardPath = CGPath(
            roundedRect: rect,
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )

        ctx.saveGState()
        ctx.addPath(cardPath)
        ctx.setFillColor(isApproval ? palette.approvalCardFill : palette.cardFill)
        ctx.fillPath()
        ctx.addPath(cardPath)
        ctx.setStrokeColor(isApproval ? palette.approvalCardBorder : palette.cardBorder)
        ctx.setLineWidth(isApproval ? 1.5 : 1.0)
        ctx.strokePath()
        ctx.restoreGState()

        // Left Agent + device color tile (`42×42` centered vertically)
        let iconSize: CGFloat = min(44, rect.height - 14)
        let iconRect = CGRect(
            x: rect.minX + 12,
            y: rect.midY - iconSize / 2,
            width: iconSize,
            height: iconSize
        )
        if let iconImage = cachedIconImage(for: row) {
            // Flip back locally when drawing CGImage inside a y-down flipped context.
            ctx.saveGState()
            ctx.translateBy(x: iconRect.minX, y: iconRect.maxY)
            ctx.scaleBy(x: 1, y: -1)
            ctx.draw(iconImage, in: CGRect(x: 0, y: 0, width: iconRect.width, height: iconRect.height))
            ctx.restoreGState()
        }

        // Right status badge
        let badgeFont = systemFont(size: 16.5, weight: 0.28)
        let badgeReservedWidth: CGFloat
        if !row.statusLabel.isEmpty {
            let hasDot = (row.category == .running || row.category == .unread)
            let textW = measureSingleLineWidth(row.statusLabel, font: badgeFont)
            let pillW = ceil(textW) + (hasDot ? 34 : 22)
            let pillH: CGFloat = 30
            let pillRect = CGRect(
                x: rect.maxX - 12 - pillW,
                y: rect.midY - pillH / 2,
                width: pillW,
                height: pillH
            )
            let (fill, fg, dot, alpha): (CGColor, CGColor, CGColor?, CGFloat) = switch row.category {
            case .waitingApproval:
                (palette.amberFill, palette.amberText, nil, 1.0)
            case .running:
                (palette.emeraldFill, palette.emeraldText, palette.emeraldDot, (pulsePhase % 2 == 0) ? 1.0 : 0.45)
            case .unread:
                (palette.unreadFill, palette.unreadText, palette.unreadDot, 1.0)
            case .recent:
                (palette.unreadFill, palette.mutedText, nil, 1.0)
            }
            drawPill(
                text: row.statusLabel,
                font: badgeFont,
                fill: fill,
                textColor: fg,
                dotColor: dot,
                dotAlpha: alpha,
                rect: pillRect,
                in: ctx
            )
            badgeReservedWidth = pillW + 22
        } else {
            let idleFont = systemFont(size: 15.5, weight: 0.05)
            let idleW: CGFloat = 46
            drawSingleLineText(
                "空闲",
                font: idleFont,
                color: palette.mutedText,
                rect: CGRect(x: rect.maxX - 14 - idleW, y: rect.midY - 10, width: idleW, height: 20),
                alignment: .right,
                in: ctx
            )
            badgeReservedWidth = idleW + 22
        }

        // Center text stack: primary title + muted subtitle (`Agent · Device`)
        let textX = iconRect.maxX + 12
        let textW = max(80, rect.maxX - badgeReservedWidth - textX)

        var titleX = textX
        var titleW = textW
        let titleTop = rect.midY - 22
        if row.isEncrypted {
            drawLockGlyph(
                in: CGRect(x: titleX, y: titleTop + 4, width: 14, height: 16),
                color: palette.secondaryText,
                ctx: ctx
            )
            titleX += 20
            titleW = max(60, titleW - 20)
        }

        let titleFont = systemFont(size: 20.5, weight: 0.25)
        drawSingleLineText(
            row.title,
            font: titleFont,
            color: palette.primaryText,
            rect: CGRect(x: titleX, y: titleTop, width: titleW, height: 25),
            alignment: .left,
            in: ctx
        )

        let subtitleFont = systemFont(size: 15.5, weight: 0.0)
        let subtitle = "\(row.agentLabel) · \(row.deviceName)"
        drawSingleLineText(
            subtitle,
            font: subtitleFont,
            color: palette.secondaryText,
            rect: CGRect(x: textX, y: rect.midY + 4, width: textW, height: 20),
            alignment: .left,
            in: ctx
        )
    }

    private static func drawEmptyState(
        snapshot: PiPMonitorSnapshot,
        palette: Palette,
        rect: CGRect,
        in ctx: CGContext
    ) {
        let cardRect = rect.insetBy(dx: 0, dy: 24)
        let cardPath = CGPath(roundedRect: cardRect, cornerWidth: 18, cornerHeight: 18, transform: nil)
        ctx.saveGState()
        ctx.addPath(cardPath)
        ctx.setFillColor(palette.cardFill)
        ctx.fillPath()
        ctx.addPath(cardPath)
        ctx.setStrokeColor(palette.cardBorder)
        ctx.setLineWidth(1.0)
        ctx.strokePath()
        ctx.restoreGState()

        let headline = snapshot.onlineDeviceCount > 0
            ? "所有对话均已就绪"
            : "正在等待设备连接"
        let subline = snapshot.onlineDeviceCount > 0
            ? "当前没有运行中或未读对话，有新动态时会立即刷新。"
            : "连上工作电脑后，这里会实时显示进行中与未读对话。"

        drawSingleLineText(
            headline,
            font: systemFont(size: 23, weight: 0.28),
            color: palette.primaryText,
            rect: CGRect(x: cardRect.minX + 24, y: cardRect.midY - 28, width: cardRect.width - 48, height: 30),
            alignment: .center,
            in: ctx
        )
        drawSingleLineText(
            subline,
            font: systemFont(size: 16.5, weight: 0.0),
            color: palette.secondaryText,
            rect: CGRect(x: cardRect.minX + 24, y: cardRect.midY + 8, width: cardRect.width - 48, height: 24),
            alignment: .center,
            in: ctx
        )
    }

    // MARK: - Primitives

    private static func drawPill(
        text: String,
        font: CTFont,
        fill: CGColor,
        textColor: CGColor,
        dotColor: CGColor?,
        dotAlpha: CGFloat,
        rect: CGRect,
        in ctx: CGContext
    ) {
        let radius = rect.height / 2
        let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(fill)
        ctx.fillPath()
        ctx.restoreGState()

        var textRect = rect.insetBy(dx: 10, dy: 0)
        if let dotColor {
            let dotD: CGFloat = 8
            ctx.saveGState()
            ctx.setAlpha(dotAlpha)
            ctx.setFillColor(dotColor)
            ctx.fillEllipse(in: CGRect(x: rect.minX + 11, y: rect.midY - dotD / 2, width: dotD, height: dotD))
            ctx.restoreGState()
            textRect = CGRect(x: rect.minX + 23, y: rect.minY, width: rect.width - 33, height: rect.height)
        }

        drawSingleLineText(
            text,
            font: font,
            color: textColor,
            rect: textRect,
            alignment: .center,
            in: ctx
        )
    }

    private static func drawLockGlyph(in rect: CGRect, color: CGColor, ctx: CGContext) {
        ctx.saveGState()
        ctx.setStrokeColor(color)
        ctx.setFillColor(color)
        ctx.setLineWidth(1.6)
        ctx.setLineCap(.round)

        // Shackle arc
        let shackleCenterX = rect.midX
        let shackleRadius = rect.width * 0.27
        let shackleTopY = rect.minY + shackleRadius + 1.0
        ctx.beginPath()
        ctx.move(to: CGPoint(x: shackleCenterX - shackleRadius, y: rect.minY + rect.height * 0.45))
        ctx.addLine(to: CGPoint(x: shackleCenterX - shackleRadius, y: shackleTopY))
        ctx.addArc(
            center: CGPoint(x: shackleCenterX, y: shackleTopY),
            radius: shackleRadius,
            startAngle: .pi,
            endAngle: 0,
            clockwise: false
        )
        ctx.addLine(to: CGPoint(x: shackleCenterX + shackleRadius, y: rect.minY + rect.height * 0.45))
        ctx.strokePath()

        // Lock body
        let bodyRect = CGRect(
            x: rect.minX + 1.2,
            y: rect.minY + rect.height * 0.44,
            width: rect.width - 2.4,
            height: rect.height * 0.52
        )
        let bodyPath = CGPath(roundedRect: bodyRect, cornerWidth: 2.5, cornerHeight: 2.5, transform: nil)
        ctx.addPath(bodyPath)
        ctx.strokePath()
        ctx.restoreGState()
    }

    private enum TextAlignment {
        case left
        case center
        case right
    }

    private static func systemFont(size: CGFloat, weight: CGFloat) -> CTFont {
        let base = CTFontCreateUIFontForLanguage(.system, size, nil)
            ?? CTFontCreateWithName("HelveticaNeue" as CFString, size, nil)
        let traits: [CFString: Any] = [kCTFontWeightTrait: weight]
        let attrs: [CFString: Any] = [kCTFontTraitsAttribute: traits]
        let descriptor = CTFontDescriptorCreateCopyWithAttributes(
            CTFontCopyFontDescriptor(base),
            attrs as CFDictionary
        )
        return CTFontCreateWithFontDescriptor(descriptor, size, nil)
    }

    private static func measureSingleLineWidth(_ text: String, font: CTFont) -> CGFloat {
        let attrs: [NSAttributedString.Key: Any] = [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
        ]
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
        return CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
    }

    private static func drawSingleLineText(
        _ text: String,
        font: CTFont,
        color: CGColor,
        rect: CGRect,
        alignment: TextAlignment,
        in ctx: CGContext
    ) {
        guard !text.isEmpty, rect.width > 4 else { return }
        let attrs: [NSAttributedString.Key: Any] = [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
        ]
        let fullLine = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
        let fullWidth = CGFloat(CTLineGetTypographicBounds(fullLine, nil, nil, nil))

        let line: CTLine
        if fullWidth > rect.width {
            let ellipsis = CTLineCreateWithAttributedString(NSAttributedString(string: "…", attributes: attrs))
            line = CTLineCreateTruncatedLine(fullLine, Double(rect.width), .end, ellipsis) ?? fullLine
        } else {
            line = fullLine
        }

        var ascent: CGFloat = 0
        var descent: CGFloat = 0
        var leading: CGFloat = 0
        let drawWidth = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))

        let originX: CGFloat
        switch alignment {
        case .left:
            originX = rect.minX
        case .center:
            originX = rect.minX + max(0, (rect.width - drawWidth) / 2)
        case .right:
            originX = rect.maxX - drawWidth
        }

        // Vertically center the typographic line box in `rect` (in y-down coordinates).
        let textHeight = ascent + descent
        let baselineY = rect.midY - textHeight / 2 + ascent

        ctx.saveGState()
        ctx.translateBy(x: originX, y: baselineY)
        ctx.scaleBy(x: 1, y: -1)
        ctx.textPosition = .zero
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    private static func palette(for scheme: PiPCardColorScheme) -> Palette {
        switch scheme {
        case .dark:
            return Palette(
                background: srgb(0x09, 0x09, 0x0b),
                border: srgb(0xff, 0xff, 0xff, 0.12),
                divider: srgb(0xff, 0xff, 0xff, 0.10),
                cardFill: srgb(0x16, 0x16, 0x19),
                cardBorder: srgb(0xff, 0xff, 0xff, 0.08),
                approvalCardFill: srgb(0x28, 0x1c, 0x09),
                approvalCardBorder: srgb(0xf5, 0x9e, 0x0b, 0.48),
                primaryText: srgb(0xfa, 0xfa, 0xfa),
                secondaryText: srgb(0xa1, 0xa1, 0xaa),
                mutedText: srgb(0x71, 0x71, 0x7a),
                emeraldFill: srgb(0x10, 0xb9, 0x81, 0.20),
                emeraldText: srgb(0x34, 0xd3, 0x99),
                emeraldDot: srgb(0x34, 0xd3, 0x99),
                amberFill: srgb(0xf5, 0x9e, 0x0b, 0.24),
                amberText: srgb(0xfb, 0xbf, 0x24),
                unreadFill: srgb(0xff, 0xff, 0xff, 0.11),
                unreadText: srgb(0xe4, 0xe4, 0xe7),
                unreadDot: srgb(0x60, 0xa5, 0xfa)
            )
        case .light:
            return Palette(
                background: srgb(0xff, 0xff, 0xff),
                border: srgb(0x09, 0x09, 0x0b, 0.10),
                divider: srgb(0x09, 0x09, 0x0b, 0.08),
                cardFill: srgb(0xf4, 0xf4, 0xf5),
                cardBorder: srgb(0x09, 0x09, 0x0b, 0.07),
                approvalCardFill: srgb(0xff, 0xfb, 0xeb),
                approvalCardBorder: srgb(0xd9, 0x77, 0x06, 0.42),
                primaryText: srgb(0x09, 0x09, 0x0b),
                secondaryText: srgb(0x52, 0x52, 0x5b),
                mutedText: srgb(0x71, 0x71, 0x7a),
                emeraldFill: srgb(0x10, 0xb9, 0x81, 0.14),
                emeraldText: srgb(0x04, 0x78, 0x57),
                emeraldDot: srgb(0x10, 0xb9, 0x81),
                amberFill: srgb(0xf5, 0x9e, 0x0b, 0.18),
                amberText: srgb(0xb4, 0x53, 0x09),
                unreadFill: srgb(0x09, 0x09, 0x0b, 0.07),
                unreadText: srgb(0x27, 0x27, 0x2a),
                unreadDot: srgb(0x25, 0x63, 0xeb)
            )
        }
    }

    private static func srgb(_ r: Int, _ g: Int, _ b: Int, _ a: CGFloat = 1.0) -> CGColor {
        CGColor(
            srgbRed: CGFloat(r) / 255.0,
            green: CGFloat(g) / 255.0,
            blue: CGFloat(b) / 255.0,
            alpha: a
        )
    }
}
