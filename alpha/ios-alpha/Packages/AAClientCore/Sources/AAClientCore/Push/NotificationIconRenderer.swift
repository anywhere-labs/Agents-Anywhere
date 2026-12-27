// 1:1 native CoreGraphics port of `web-v3/lib/notifications/notification-icon.ts`.
// Renders the sidebar-matching Agent mark + bottom-right device color dot badge into crisp Retina PNG data
// for both `UNNotificationServiceExtension` (`INSendMessageIntent` / `UNNotificationAttachment`) and local notifications.

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum NotificationDeviceColor: String, CaseIterable, Sendable, Hashable {
    case emerald
    case blue
    case violet
    case amber
    case rose
    case orange
    case green
    case crimson
    case teal
    case cyan
    case sky
    case indigo
    case purple
    case fuchsia
    case lime
    case yellow

    /// Number of primary palette slots used for deterministic hash fallback when a device has no custom color.
    public static let defaultFallbackCount = 8

    /// Exact palette order matching `DEVICE_COLOR_PALETTE` in `web-v3/components/workbench/device-status.tsx`.
    public static let paletteOrder: [NotificationDeviceColor] = [
        .emerald, .blue, .violet, .amber, .rose, .orange, .green, .crimson,
        .teal, .cyan, .sky, .indigo, .purple, .fuchsia, .lime, .yellow,
    ]

    /// Exact hex values matching `DEVICE_COLOR_HEX` in `web-v3/lib/notifications/notification-icon.ts`.
    public var hex: String {
        switch self {
        case .emerald: return "#199e70"
        case .blue:    return "#3987e5"
        case .violet:  return "#9085e9"
        case .amber:   return "#eda100"
        case .rose:    return "#e87ba4"
        case .orange:  return "#eb6834"
        case .green:   return "#22a559"
        case .crimson: return "#e66767"
        case .teal:    return "#14b8a6"
        case .cyan:    return "#06b6d4"
        case .sky:     return "#0ea5e9"
        case .indigo:  return "#6366f1"
        case .purple:  return "#a855f7"
        case .fuchsia: return "#d946ef"
        case .lime:    return "#84cc16"
        case .yellow:  return "#eab308"
        }
    }

    public var rgb: (r: CGFloat, g: CGFloat, b: CGFloat) {
        switch self {
        case .emerald: return (0x19 / 255.0, 0x9e / 255.0, 0x70 / 255.0)
        case .blue:    return (0x39 / 255.0, 0x87 / 255.0, 0xe5 / 255.0)
        case .violet:  return (0x90 / 255.0, 0x85 / 255.0, 0xe9 / 255.0)
        case .amber:   return (0xed / 255.0, 0xa1 / 255.0, 0x00 / 255.0)
        case .rose:    return (0xe8 / 255.0, 0x7b / 255.0, 0xa4 / 255.0)
        case .orange:  return (0xeb / 255.0, 0x68 / 255.0, 0x34 / 255.0)
        case .green:   return (0x22 / 255.0, 0xa5 / 255.0, 0x59 / 255.0)
        case .crimson: return (0xe6 / 255.0, 0x67 / 255.0, 0x67 / 255.0)
        case .teal:    return (0x14 / 255.0, 0xb8 / 255.0, 0xa6 / 255.0)
        case .cyan:    return (0x06 / 255.0, 0xb6 / 255.0, 0xd4 / 255.0)
        case .sky:     return (0x0e / 255.0, 0xa5 / 255.0, 0xe9 / 255.0)
        case .indigo:  return (0x63 / 255.0, 0x66 / 255.0, 0xf1 / 255.0)
        case .purple:  return (0xa8 / 255.0, 0x55 / 255.0, 0xf7 / 255.0)
        case .fuchsia: return (0xd9 / 255.0, 0x46 / 255.0, 0xef / 255.0)
        case .lime:    return (0x84 / 255.0, 0xcc / 255.0, 0x16 / 255.0)
        case .yellow:  return (0xea / 255.0, 0xb3 / 255.0, 0x08 / 255.0)
        }
    }

    /// 1:1 port of `resolveNotificationDeviceColorHex` in `web-v3/lib/notifications/notification-icon.ts`.
    public static func resolve(deviceID: String?, customColorID: String?) -> NotificationDeviceColor? {
        if let rawCustom = customColorID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let matched = NotificationDeviceColor(rawValue: rawCustom)
        {
            return matched
        }
        guard let rawDevice = deviceID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawDevice.isEmpty
        else {
            return nil
        }
        var hash: UInt32 = 0
        for codeUnit in rawDevice.utf16 {
            hash = hash &* 31 &+ UInt32(codeUnit)
        }
        return paletteOrder[Int(hash % UInt32(defaultFallbackCount))]
    }
}

public struct NotificationIconSpec: Sendable, Hashable {
    public var agent: String?
    public var agentName: String?
    public var deviceID: String?
    public var deviceColor: String?
    public var isOrches: Bool

    public init(
        agent: String? = nil,
        agentName: String? = nil,
        deviceID: String? = nil,
        deviceColor: String? = nil,
        isOrches: Bool = false
    ) {
        self.agent = agent
        self.agentName = agentName
        self.deviceID = deviceID
        self.deviceColor = deviceColor
        self.isOrches = isOrches
    }

    /// Extracts `NotificationIconSpec` from either APNs direct (`aa.agent_id`, `aa.device_color`, `aa.device_id`, `aa.encrypted`)
    /// or JPush iOS (`aa_agent_id`, `aa_device_color`, `aa_device_id`, `aa_encrypted`, top-level or nested under `extras`).
    /// Strictly enforces the E2EE zero-knowledge redline: when `encrypted` is true, `agent` and `agentName` are always `nil`.
    public static func fromPushUserInfo(_ userInfo: [AnyHashable: Any]) -> NotificationIconSpec? {
        let aaDict = userInfo["aa"] as? [AnyHashable: Any]
        let extrasDict = userInfo["extras"] as? [AnyHashable: Any]

        func readString(_ keys: [String]) -> String? {
            for dict in [aaDict, extrasDict, userInfo].compactMap({ $0 }) {
                for key in keys {
                    if let val = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !val.isEmpty
                    {
                        return val
                    }
                }
            }
            return nil
        }

        func readBool(_ keys: [String]) -> Bool {
            for dict in [aaDict, extrasDict, userInfo].compactMap({ $0 }) {
                for key in keys {
                    if let b = dict[key] as? Bool { return b }
                    if let s = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                        if s == "true" || s == "1" { return true }
                        if s == "false" || s == "0" { return false }
                    }
                    if let n = dict[key] as? NSNumber { return n.boolValue }
                }
            }
            return false
        }

        let isEncrypted = readBool(["encrypted", "encrypted_device", "aa_encrypted", "aa_encrypted_device"])
        let deviceID = readString(["device_id", "aa_device_id"])
        let deviceColor = readString(["device_color", "aa_device_color"])
        let agent = isEncrypted ? nil : readString(["agent_id", "aa_agent_id"])
        let agentName = isEncrypted ? nil : readString(["agent_name", "aa_agent_name"])

        let spec = NotificationIconSpec(
            agent: agent,
            agentName: agentName,
            deviceID: deviceID,
            deviceColor: deviceColor,
            isOrches: false
        )
        return spec.isRenderable ? spec : nil
    }

    public var resolvedColor: NotificationDeviceColor? {
        NotificationDeviceColor.resolve(deviceID: deviceID, customColorID: deviceColor)
    }

    public var isRenderable: Bool {
        let hasAgent = isOrches
            || !(agent?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(agentName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return hasAgent || resolvedColor != nil
    }
}

public enum NotificationIconShape: String, Sendable, Hashable {
    /// 1:1 `web-v3/lib/notifications/notification-icon.ts` rounded square (`x=4, y=4, w=120, h=120, rx=28`)
    /// used for `UNNotificationAttachment` thumbnails and general badge previews.
    case roundedTile
    /// Full-bleed `#18181b` canvas tailored for iOS Communication Notifications (`INSendMessageIntent` circular `INImage` mask).
    case circularAvatar
}

public enum NotificationIconRenderer {
    public static let logicalSize: CGFloat = 128.0
    private static let maxCacheEntries = 64

    private final class IconCache: @unchecked Sendable {
        private let lock = NSLock()
        private var entries: [String: Data] = [:]
        private var order: [String] = []

        func get(_ key: String) -> Data? {
            lock.lock()
            defer { lock.unlock() }
            return entries[key]
        }

        func set(_ key: String, data: Data) {
            lock.lock()
            defer { lock.unlock() }
            if entries[key] == nil {
                if order.count >= NotificationIconRenderer.maxCacheEntries, let oldest = order.first {
                    order.removeFirst()
                    entries.removeValue(forKey: oldest)
                }
                order.append(key)
            }
            entries[key] = data
        }
    }

    private static let cache = IconCache()

    /// Rasterizes `spec` into PNG bytes (`256x256` `@2x` by default for Retina sharpness).
    public static func renderPNGData(
        _ spec: NotificationIconSpec,
        shape: NotificationIconShape = .roundedTile,
        scale: CGFloat = 2.0
    ) -> Data? {
        guard spec.isRenderable else { return nil }
        let clampedScale = max(1.0, min(4.0, scale))
        let color = spec.resolvedColor
        let agentToken = spec.isOrches
            ? "orches"
            : (spec.agent ?? spec.agentName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let markVariant: String = {
            if spec.isOrches { return "orches" }
            if NotificationAgentMarks.resolveStatic(for: spec.agent) != nil { return "builtin" }
            if let dynHash = DynamicAgentMarkRegistry.shared.resolveLoadedIconHash(
                for: spec.agent,
                deviceID: spec.deviceID
            ) {
                return dynHash
            }
            return "fallback"
        }()
        let cacheKey = "\(agentToken)|\(color?.rawValue ?? "")|\(markVariant)|\(shape.rawValue)|\(Int(clampedScale * 100))"
        if let hit = cache.get(cacheKey) {
            return hit
        }

        guard let cgImage = renderCGImage(spec, shape: shape, scale: clampedScale),
              let png = encodePNG(cgImage)
        else {
            return nil
        }
        cache.set(cacheKey, data: png)
        return png
    }

    /// Renders `spec` directly into a `CGImage` on the exact `128x128` SVG grid of `notification-icon.ts`.
    public static func renderCGImage(
        _ spec: NotificationIconSpec,
        shape: NotificationIconShape = .roundedTile,
        scale: CGFloat = 2.0
    ) -> CGImage? {
        guard spec.isRenderable else { return nil }
        let pixelDim = Int((logicalSize * max(1.0, scale)).rounded())
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

        guard let ctx = CGContext(
            data: nil,
            width: pixelDim,
            height: pixelDim,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }

        ctx.clear(CGRect(x: 0, y: 0, width: pixelDim, height: pixelDim))
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)

        // Flip to SVG top-left y-down 128x128 coordinate space so every coordinate matches `notification-icon.ts` 1:1.
        let s = CGFloat(pixelDim) / logicalSize
        ctx.translateBy(x: 0, y: CGFloat(pixelDim))
        ctx.scaleBy(x: s, y: -s)

        let bgColor = CGColor(srgbRed: 0x18 / 255.0, green: 0x18 / 255.0, blue: 0x1b / 255.0, alpha: 1.0) // #18181b
        let borderColor = CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.14)
        let fgColor = CGColor(srgbRed: 0xfa / 255.0, green: 0xfa / 255.0, blue: 0xfa / 255.0, alpha: 1.0) // #fafafa

        // 1. Dark tile background
        switch shape {
        case .roundedTile:
            let tileRect = CGRect(x: 4, y: 4, width: 120, height: 120)
            let tilePath = CGPath(roundedRect: tileRect, cornerWidth: 28, cornerHeight: 28, transform: nil)
            ctx.saveGState()
            ctx.addPath(tilePath)
            ctx.setFillColor(bgColor)
            ctx.fillPath()
            ctx.addPath(tilePath)
            ctx.setStrokeColor(borderColor)
            ctx.setLineWidth(2.0)
            ctx.strokePath()
            ctx.restoreGState()

        case .circularAvatar:
            let fullRect = CGRect(x: 0, y: 0, width: logicalSize, height: logicalSize)
            ctx.saveGState()
            ctx.setFillColor(bgColor)
            ctx.fill(fullRect)
            ctx.restoreGState()
        }

        // 2. Inner Agent mark / Orches mark / Initial badge / `>_` fallback
        drawInnerMark(in: ctx, spec: spec, fgColor: fgColor, colorSpace: colorSpace)

        // 3. Semantic device color dot with `#18181b` cutout ring.
        //    - `.roundedTile`: bottom-right `(96, 96)`, 1:1 with `web-v3/lib/notifications/notification-icon.ts`.
        //    - `.circularAvatar`: top-right `(94, 34)` because iOS Communication Notifications always stamp the
        //      small app-icon badge directly over the bottom-right corner of the circular sender avatar.
        if let deviceColor = spec.resolvedColor {
            let dotCenter: CGPoint = shape == .circularAvatar
                ? CGPoint(x: 94, y: 34)
                : CGPoint(x: 96, y: 96)
            let dotRadius: CGFloat = shape == .circularAvatar ? 16 : 15
            let dotRect = CGRect(
                x: dotCenter.x - dotRadius,
                y: dotCenter.y - dotRadius,
                width: dotRadius * 2,
                height: dotRadius * 2
            )
            let rgb = deviceColor.rgb
            let dotFill = CGColor(colorSpace: colorSpace, components: [rgb.r, rgb.g, rgb.b, 1.0]) ?? fgColor

            ctx.saveGState()
            ctx.addEllipse(in: dotRect)
            ctx.setFillColor(dotFill)
            ctx.fillPath()

            ctx.addEllipse(in: dotRect)
            ctx.setStrokeColor(bgColor)
            ctx.setLineWidth(6.0)
            ctx.strokePath()
            ctx.restoreGState()
        }

        return ctx.makeImage()
    }

    private static func drawInnerMark(
        in ctx: CGContext,
        spec: NotificationIconSpec,
        fgColor: CGColor,
        colorSpace: CGColorSpace
    ) {
        if spec.isOrches {
            drawOrchesMark(in: ctx, fgColor: fgColor)
            return
        }

        if let mark = NotificationAgentMarks.resolve(for: spec.agent, deviceID: spec.deviceID) {
            drawAgentMark(in: ctx, mark: mark, box: CGRect(x: 30, y: 30, width: 68, height: 68), colorSpace: colorSpace)
            return
        }

        let trimmedAgent = spec.agent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedName = spec.agentName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmedAgent.isEmpty || !trimmedName.isEmpty {
            let source = !trimmedName.isEmpty ? trimmedName : trimmedAgent
            let initial = String(source.prefix(1)).uppercased()
            drawInitialBadge(in: ctx, initial: initial.isEmpty ? "?" : initial, fgColor: fgColor)
            return
        }

        // Fallback: crisp Agents Anywhere `>_` favicon glyph (for encrypted/device-only alerts).
        drawTerminalFallbackMark(in: ctx, fgColor: fgColor)
    }

    private static func drawAgentMark(
        in ctx: CGContext,
        mark: NotificationAgentMark,
        box: CGRect,
        colorSpace: CGColorSpace
    ) {
        guard mark.viewBox.width > 0, mark.viewBox.height > 0 else { return }

        // SVG default `preserveAspectRatio="xMidYMid meet"`
        let scale = min(box.width / mark.viewBox.width, box.height / mark.viewBox.height)
        let renderedWidth = mark.viewBox.width * scale
        let renderedHeight = mark.viewBox.height * scale
        let offsetX = box.minX + (box.width - renderedWidth) / 2.0 - mark.viewBox.minX * scale
        let offsetY = box.minY + (box.height - renderedHeight) / 2.0 - mark.viewBox.minY * scale

        ctx.saveGState()
        ctx.translateBy(x: offsetX, y: offsetY)
        ctx.scaleBy(x: scale, y: scale)

        for shape in mark.shapes {
            let cgPath = SVGPathParser.parse(shape.d)
            let alpha = max(0.0, min(1.0, shape.opacity))
            let ink = CGColor(
                colorSpace: colorSpace,
                components: [0xfa / 255.0, 0xfa / 255.0, 0xfa / 255.0, alpha]
            ) ?? CGColor(gray: 0.98, alpha: alpha)

            ctx.saveGState()
            ctx.addPath(cgPath)
            if let strokeWidth = shape.stroke {
                ctx.setStrokeColor(ink)
                ctx.setLineWidth(strokeWidth)
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                ctx.strokePath()
            } else {
                ctx.setFillColor(ink)
                ctx.fillPath(using: shape.evenOdd ? .evenOdd : .winding)
            }
            ctx.restoreGState()
        }

        ctx.restoreGState()
    }

    private static func drawOrchesMark(in ctx: CGContext, fgColor: CGColor) {
        // `<svg x="28" y="28" width="72" height="72" viewBox="0 0 24 24">`
        ctx.saveGState()
        ctx.translateBy(x: 28, y: 28)
        ctx.scaleBy(x: 72.0 / 24.0, y: 72.0 / 24.0)
        ctx.setStrokeColor(fgColor)
        ctx.setLineWidth(2.0)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)

        let outer = SVGPathParser.parse("M12 3.5a8.5 8.5 0 1 0 8.5 8.5")
        ctx.addPath(outer)
        ctx.strokePath()

        let inner = SVGPathParser.parse("M12 8a4 4 0 1 0 4 4")
        ctx.addPath(inner)
        ctx.strokePath()

        ctx.setFillColor(fgColor)
        ctx.fillEllipse(in: CGRect(x: 17, y: 3, width: 4, height: 4))
        ctx.restoreGState()
    }

    private static func drawInitialBadge(in ctx: CGContext, initial: String, fgColor: CGColor) {
        // `<svg x="30" y="30" width="68" height="68" viewBox="0 0 24 24">`
        ctx.saveGState()
        ctx.translateBy(x: 30, y: 30)
        let s: CGFloat = 68.0 / 24.0
        ctx.scaleBy(x: s, y: s)

        let boxPath = CGPath(
            roundedRect: CGRect(x: 1.5, y: 1.5, width: 21.0, height: 21.0),
            cornerWidth: 6.0,
            cornerHeight: 6.0,
            transform: nil
        )
        ctx.addPath(boxPath)
        ctx.setStrokeColor(fgColor)
        ctx.setLineWidth(1.9)
        ctx.strokePath()

        // CoreText draws in y-up coordinates; locally flip around baseline y = 16.6.
        let font = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, 13.0, nil)
        let attrs: [NSAttributedString.Key: Any] = [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): fgColor,
        ]
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: initial, attributes: attrs))
        let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        ctx.saveGState()
        ctx.translateBy(x: 12.0 - bounds.midX, y: 12.0 + bounds.midY)
        ctx.scaleBy(x: 1.0, y: -1.0)
        ctx.textPosition = .zero
        CTLineDraw(line, ctx)
        ctx.restoreGState()

        ctx.restoreGState()
    }

    private static func drawTerminalFallbackMark(in ctx: CGContext, fgColor: CGColor) {
        // `<svg x="28" y="28" width="72" height="72" viewBox="0 0 64 64">`
        ctx.saveGState()
        ctx.translateBy(x: 28, y: 28)
        ctx.scaleBy(x: 72.0 / 64.0, y: 72.0 / 64.0)

        ctx.setStrokeColor(fgColor)
        ctx.setLineWidth(9.5)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.move(to: CGPoint(x: 13.5, y: 14.0))
        ctx.addLine(to: CGPoint(x: 28.5, y: 28.0))
        ctx.addLine(to: CGPoint(x: 13.5, y: 42.0))
        ctx.strokePath()

        let bar = CGPath(
            roundedRect: CGRect(x: 24.0, y: 47.0, width: 30.0, height: 7.0),
            cornerWidth: 2.5,
            cornerHeight: 2.5,
            transform: nil
        )
        ctx.addPath(bar)
        ctx.setFillColor(fgColor)
        ctx.fillPath()

        ctx.restoreGState()
    }

    private static func encodePNG(_ image: CGImage) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            out as CFMutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}
