// Pure ImageIO/CoreImage inspector (`ImageCompatibilityInspector`), converter
// (`ImageCompatibilityConverter`), and user-copy builder normalizing vision-hostile iOS images
// (HDR / Gain Map, >8-bit depth, HEIC/HEIF/AVIF/RAW/TIFF/CMYK) into 8-bit SDR sRGB JPEG/PNG.
//
// Invariants:
// - Container-truth inspection: classifies image format from actual `CGImageSourceGetType` UTI
//   rather than untrusted filename extensions, aligning filenames with real UTIs (`PhotosPicker`).
// - Renders through 8-bit SDR sRGB so HDR gain maps are discarded cleanly without highlight clipping.
//
// Gotchas:
// - Keep memory bounded for 48MP/ProRAW inputs; `ImageCompatibilityCopy` follows Apple UX writing
//   guidelines (plain-language trade-off without raw pixel-format jargon).

import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Specific image compatibility hazards that commonly cause vision/coding Agents to fail
/// decoding or misread colors on iOS uploads.
/// Note: Standard 8-bit SDR sRGB and 8-bit SDR Display P3 PNG/JPEG images are intentionally
/// NOT flagged so ordinary iPhone screenshots and SDR photos upload with zero friction.
public enum ImageCompatibilityIssue: Sendable, Equatable, Hashable {
    /// Embedded Apple/ISO HDR gain map, ITU-R BT.2100 PQ/HLG transfer function, or extended-range float HDR.
    case hdrContent
    /// Bit depth > 8 bits per channel (e.g., 10-bit / 12-bit / 16-bit HEIC, PNG, TIFF, ProRAW).
    case highBitDepth(bitsPerComponent: Int)
    /// Container format outside widely supported Agent vision formats (JPEG, PNG, WebP, GIF).
    case unsupportedFormat(formatName: String)
    /// Non-RGB CMYK color space that many web/Agent vision decoders reject or invert.
    case cmykColorSpace

    /// Calm, plain-language label aligned with `apple-ux-writing` (zero internal/protocol jargon).
    public var displayLabel: String {
        switch self {
        case .hdrContent:
            return "高动态范围（HDR）内容"
        case .highBitDepth:
            return "高位深色彩"
        case .unsupportedFormat(let formatName):
            return "\(formatName) 格式"
        case .cmykColorSpace:
            return "CMYK 色彩模式"
        }
    }
}

/// Result of inspecting a candidate local image payload before attaching it to a conversation draft.
public struct ImageCompatibilityReport: Sendable, Equatable, Hashable {
    public let detectedUTI: String
    public let detectedMimeType: String
    public let detectedFileExtension: String
    public let width: Int?
    public let height: Int?
    public let bitsPerComponent: Int?
    public let hasAlpha: Bool
    public let issues: [ImageCompatibilityIssue]

    public var needsConversion: Bool {
        !issues.isEmpty
    }

    public init(
        detectedUTI: String,
        detectedMimeType: String,
        detectedFileExtension: String,
        width: Int?,
        height: Int?,
        bitsPerComponent: Int?,
        hasAlpha: Bool,
        issues: [ImageCompatibilityIssue]
    ) {
        self.detectedUTI = detectedUTI
        self.detectedMimeType = detectedMimeType
        self.detectedFileExtension = detectedFileExtension
        self.width = width
        self.height = height
        self.bitsPerComponent = bitsPerComponent
        self.hasAlpha = hasAlpha
        self.issues = issues
    }
}

/// Output of converting an incompatible image into a universally compatible 8-bit SDR sRGB JPEG or PNG.
public struct ConvertedCompatibleImage: Sendable, Equatable {
    public let data: Data
    public let filename: String
    public let mimeType: String
    public let width: Int
    public let height: Int

    public init(data: Data, filename: String, mimeType: String, width: Int, height: Int) {
        self.data = data
        self.filename = filename
        self.mimeType = mimeType
        self.width = width
        self.height = height
    }
}

public enum ImageCompatibilityError: Error, LocalizedError, Sendable {
    case unreadableImage
    case renderFailed
    case encodeFailed

    public var errorDescription: String? {
        switch self {
        case .unreadableImage:
            return "无法读取该图片内容"
        case .renderFailed:
            return "图片转换失败"
        case .encodeFailed:
            return "无法生成兼容格式的图片"
        }
    }
}

/// Inspects raw image bytes via `ImageIO` + `CoreGraphics` to detect HDR, >8-bit color depth,
/// CMYK color spaces, and non-universal formats (HEIC, HEIF, AVIF, TIFF, RAW/DNG, BMP, etc.).
public enum ImageCompatibilityInspector {
    /// Image container UTIs universally accepted by Agent vision APIs & web viewers.
    private static let universalImageUTIs: Set<String> = [
        UTType.jpeg.identifier,
        UTType.png.identifier,
        UTType.webP.identifier,
        UTType.gif.identifier,
    ]

    /// Inspects raw bytes. Returns `nil` when `data` is not a raster image (e.g. text, PDF, SVG, ZIP).
    public static func inspect(data: Data) -> ImageCompatibilityReport? {
        guard !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) > 0,
              let rawUTI = CGImageSourceGetType(source) as String?
        else {
            return nil
        }

        // `CGImageSource` also parses PDFs on Apple platforms; restrict strictly to raster images.
        if let utType = UTType(rawUTI) {
            if !utType.conforms(to: .image) || utType.conforms(to: .pdf) || utType.conforms(to: .svg) {
                return nil
            }
        } else if rawUTI == "com.adobe.pdf" || rawUTI == "public.svg-image" {
            return nil
        }

        let props = (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]) ?? [:]
        let width = props[kCGImagePropertyPixelWidth] as? Int
        let height = props[kCGImagePropertyPixelHeight] as? Int
        let propDepth = props[kCGImagePropertyDepth] as? Int
        let propHasAlpha = (props[kCGImagePropertyHasAlpha] as? Bool) ?? false

        var issues: [ImageCompatibilityIssue] = []

        // 1. Format compatibility check based on real container UTI (not untrusted file extension).
        if !universalImageUTIs.contains(rawUTI) {
            issues.append(.unsupportedFormat(formatName: friendlyFormatName(forUTI: rawUTI)))
        }

        // 2. Auxiliary HDR Gain Map detection (Apple HDR Gain Map + ISO 21496-1 Gain Map).
        var hasHDR = false
        if CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeHDRGainMap) != nil {
            hasHDR = true
        }
        if !hasHDR,
           CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeISOGainMap) != nil {
            hasHDR = true
        }
        if !hasHDR,
           let headroom = (props["Headroom" as CFString] as? NSNumber)?.doubleValue,
           headroom > 1.01 {
            hasHDR = true
        }
        if !hasHDR, let profileName = props[kCGImagePropertyProfileName] as? String {
            let lower = profileName.lowercased()
            if lower.contains("pq") || lower.contains("hlg") || lower.contains("2100") || lower.contains("hdr") {
                hasHDR = true
            }
        }
        if !hasHDR, let namedCS = props[kCGImagePropertyNamedColorSpace] as? String {
            let lower = namedCS.lowercased()
            if lower.contains("pq") || lower.contains("hlg") || lower.contains("2100") || lower.contains("extended") {
                hasHDR = true
            }
        }

        // 3. Color model, transfer function, extended range, and exact bit depth from CGImage.
        var hasCMYK = (props[kCGImagePropertyColorModel] as? String) == (kCGImagePropertyColorModelCMYK as String)
        var bitsPerComponent = propDepth
        var hasAlpha = propHasAlpha

        let decodeOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: true,
        ]
        if let cgImage = CGImageSourceCreateImageAtIndex(source, 0, decodeOptions as CFDictionary) {
            if bitsPerComponent == nil || cgImage.bitsPerComponent > (bitsPerComponent ?? 0) {
                bitsPerComponent = cgImage.bitsPerComponent
            }
            if cgImage.bitmapInfo.contains(.floatComponents) {
                hasHDR = true
            }
            if let cs = cgImage.colorSpace {
                if cs.model == .cmyk {
                    hasCMYK = true
                }
                if CGColorSpaceUsesITUR_2100TF(cs) || CGColorSpaceUsesExtendedRange(cs) {
                    hasHDR = true
                }
                if let name = cs.name as String? {
                    let lower = name.lowercased()
                    if lower.contains("pq") || lower.contains("hlg") || lower.contains("2100") || lower.contains("extended") {
                        hasHDR = true
                    }
                }
            }
            switch cgImage.alphaInfo {
            case .first, .last, .premultipliedFirst, .premultipliedLast:
                hasAlpha = true
            default:
                break
            }
        }

        if hasHDR {
            issues.append(.hdrContent)
        }
        if let bpc = bitsPerComponent, bpc > 8 {
            issues.append(.highBitDepth(bitsPerComponent: bpc))
        }
        if hasCMYK {
            issues.append(.cmykColorSpace)
        }

        let resolvedType = UTType(rawUTI)
        let mimeType = resolvedType?.preferredMIMEType ?? fallbackMimeType(forUTI: rawUTI)
        let ext = resolvedType?.preferredFilenameExtension ?? fallbackExtension(forUTI: rawUTI)

        return ImageCompatibilityReport(
            detectedUTI: rawUTI,
            detectedMimeType: mimeType,
            detectedFileExtension: ext,
            width: width,
            height: height,
            bitsPerComponent: bitsPerComponent,
            hasAlpha: hasAlpha,
            issues: issues
        )
    }

    /// Normalizes a filename so its extension matches a detected compatible container (e.g. `PhotosPicker`
    /// returning raw PNG bytes previously mislabeled `.jpg`).
    public static func normalizedFilename(_ filename: String, preferredExtension: String) -> String {
        let trimmed = filename.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanExt = preferredExtension
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
            .lowercased()
        guard !cleanExt.isEmpty else { return trimmed.isEmpty ? "image" : trimmed }

        let base: String
        if trimmed.isEmpty {
            base = "image"
        } else if let dot = trimmed.lastIndex(of: "."), dot > trimmed.startIndex {
            let currentExt = String(trimmed[trimmed.index(after: dot)...]).lowercased()
            if (cleanExt == "jpg" || cleanExt == "jpeg") && (currentExt == "jpg" || currentExt == "jpeg") {
                return trimmed
            }
            if currentExt == cleanExt {
                return trimmed
            }
            base = String(trimmed[..<dot])
        } else {
            base = trimmed
        }
        return "\(base).\(cleanExt)"
    }

    private static func friendlyFormatName(forUTI uti: String) -> String {
        let lower = uti.lowercased()
        if lower.contains("heic") { return "HEIC" }
        if lower.contains("heif") { return "HEIF" }
        if lower.contains("avif") { return "AVIF" }
        if lower.contains("tiff") { return "TIFF" }
        if lower.contains("bmp") { return "BMP" }
        if lower.contains("raw") || lower.contains("dng") { return "RAW" }
        if lower.contains("jpeg-2000") || lower.contains("jp2") { return "JPEG 2000" }
        if lower.contains("openexr") || lower.contains("exr") { return "OpenEXR" }
        if lower.contains("jxl") { return "JPEG XL" }
        if let ext = UTType(uti)?.preferredFilenameExtension, !ext.isEmpty {
            return ext.uppercased()
        }
        return "非通用图片"
    }

    private static func fallbackMimeType(forUTI uti: String) -> String {
        switch uti {
        case UTType.jpeg.identifier: return "image/jpeg"
        case UTType.png.identifier: return "image/png"
        case UTType.webP.identifier: return "image/webp"
        case UTType.gif.identifier: return "image/gif"
        case "public.heic": return "image/heic"
        case "public.heif": return "image/heif"
        default: return "application/octet-stream"
        }
    }

    private static func fallbackExtension(forUTI uti: String) -> String {
        switch uti {
        case UTType.jpeg.identifier: return "jpg"
        case UTType.png.identifier: return "png"
        case UTType.webP.identifier: return "webp"
        case UTType.gif.identifier: return "gif"
        case "public.heic": return "heic"
        case "public.heif": return "heif"
        default: return "img"
        }
    }
}

/// Converts incompatible images (HDR / Gain Map / >8-bit / HEIC / RAW / TIFF / CMYK)
/// into standard, upright, 8-bit SDR sRGB JPEG (opaque) or PNG (transparent) with zero HDR metadata.
public enum ImageCompatibilityConverter {
    private static let sRGBColorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private static let linearWorkingColorSpace = CGColorSpace(name: CGColorSpace.extendedLinearSRGB)!

    public static func convertToCompatibleSDR(
        data: Data,
        filename: String,
        jpegQuality: CGFloat = 0.90
    ) throws -> ConvertedCompatibleImage {
        let report = ImageCompatibilityInspector.inspect(data: data)

        // Load via CoreImage with `applyOrientationProperty: true` and `expandToHDR: false`:
        // - For Apple/ISO Gain Map HDR photos, CoreImage reads the Apple-tuned SDR base rendition
        //   and discards the HDR gain map cleanly without clipping.
        // - For native PQ/HLG/float HDR images, we explicitly tone-map headroom down to 1.0 SDR.
        let ciOptions: [CIImageOption: Any] = [
            .applyOrientationProperty: true,
            .expandToHDR: false,
        ]
        guard var ciImage = CIImage(data: data, options: ciOptions),
              !ciImage.extent.isEmpty,
              !ciImage.extent.isInfinite
        else {
            throw ImageCompatibilityError.unreadableImage
        }

        // Normalize origin to (0, 0) after orientation transform.
        if ciImage.extent.origin != .zero {
            ciImage = ciImage.transformed(
                by: CGAffineTransform(translationX: -ciImage.extent.origin.x, y: -ciImage.extent.origin.y)
            )
        }

        // Tone-map native HDR imagery (PQ/HLG/extended float) down to standard 1.0 SDR headroom.
        let isHDR = report?.issues.contains(.hdrContent) ?? false
        if isHDR || ciImage.contentHeadroom > 1.01 {
            if let toneMap = CIFilter(name: "CIToneMapHeadroom") {
                toneMap.setValue(ciImage, forKey: kCIInputImageKey)
                toneMap.setValue(1.0, forKey: "inputTargetHeadroom")
                if ciImage.contentHeadroom > 1.01 {
                    toneMap.setValue(ciImage.contentHeadroom, forKey: "inputSourceHeadroom")
                }
                if let mapped = toneMap.outputImage {
                    ciImage = mapped
                }
            }
        }

        let context = CIContext(options: [
            .workingColorSpace: linearWorkingColorSpace,
            .outputColorSpace: sRGBColorSpace,
            .useSoftwareRenderer: false,
        ])
        guard let renderedCG = context.createCGImage(
            ciImage,
            from: ciImage.extent,
            format: .RGBA8,
            colorSpace: sRGBColorSpace
        ) else {
            throw ImageCompatibilityError.renderFailed
        }

        let preserveAlpha = report?.hasAlpha ?? false
        let targetUTI = preserveAlpha ? UTType.png.identifier : UTType.jpeg.identifier
        let targetExt = preserveAlpha ? "png" : "jpg"
        let targetMime = preserveAlpha ? "image/png" : "image/jpeg"

        let outputData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            outputData as CFMutableData,
            targetUTI as CFString,
            1,
            nil
        ) else {
            throw ImageCompatibilityError.encodeFailed
        }

        var encodeProps: [CFString: Any] = [
            kCGImagePropertyOrientation: 1,
        ]
        if !preserveAlpha {
            encodeProps[kCGImageDestinationLossyCompressionQuality] = min(max(jpegQuality, 0.5), 1.0)
            encodeProps[kCGImageDestinationOptimizeColorForSharing] = true
        }
        CGImageDestinationAddImage(dest, renderedCG, encodeProps as CFDictionary)
        guard CGImageDestinationFinalize(dest) else {
            throw ImageCompatibilityError.encodeFailed
        }

        let convertedFilename = ImageCompatibilityInspector.normalizedFilename(
            filename,
            preferredExtension: targetExt
        )
        return ConvertedCompatibleImage(
            data: outputData as Data,
            filename: convertedFilename,
            mimeType: targetMime,
            width: renderedCG.width,
            height: renderedCG.height
        )
    }
}

/// Calm, Apple-style user copy for image compatibility confirmation alerts and banners.
public enum ImageCompatibilityCopy {
    public static func alertTitle(incompatibleCount: Int) -> String {
        if incompatibleCount <= 1 {
            return "图片格式可能不兼容"
        }
        return "\(incompatibleCount) 张图片可能不兼容"
    }

    public static func alertMessage(items: [(filename: String, issues: [ImageCompatibilityIssue])]) -> String {
        let reasonSummary = summarizeIssues(items.flatMap(\.issues))
        let joined = joinAfterChinese("包含", reasonSummary)
        if items.count == 1, let single = items.first {
            return "「\(single.filename)」\(joined)，部分 Agent 可能无法正确识别。是否转换为通用标准格式后再添加？"
        }
        return "所选图片\(joined)，部分 Agent 可能无法正确识别。是否全部转换为通用标准格式后再添加？"
    }

    public static func previewWarningBody(issues: [ImageCompatibilityIssue]) -> String {
        let reasonSummary = summarizeIssues(issues)
        return "此图片\(joinAfterChinese("包含", reasonSummary))，部分 Agent 可能无法正确识别。"
    }

    public static func convertButtonTitle(incompatibleCount: Int) -> String {
        incompatibleCount <= 1 ? "转换并添加" : "全部转换并添加"
    }

    public static func keepOriginalButtonTitle(incompatibleCount: Int) -> String {
        incompatibleCount <= 1 ? "保留原图" : "全部保留原图"
    }

    public static func summarizeIssues(_ issues: [ImageCompatibilityIssue]) -> String {
        var seen = Set<String>()
        var labels: [String] = []
        // Deterministic user-friendly priority: HDR first, then unsupported format, high bit depth, CMYK.
        let ordered = issues.sorted { lhs, rhs in
            issuePriority(lhs) < issuePriority(rhs)
        }
        for issue in ordered {
            let label = issue.displayLabel
            if seen.insert(label).inserted {
                labels.append(label)
            }
        }
        if labels.isEmpty {
            return "不兼容的图像内容"
        }
        if labels.count == 1 {
            return labels[0]
        }
        if labels.count == 2 {
            return "\(labels[0])\(joinAfterChinese("与", labels[1]))"
        }
        let last = labels.last ?? ""
        return labels.dropLast().joined(separator: "、") + joinAfterChinese("与", last)
    }

    private static func joinAfterChinese(_ prefix: String, _ text: String) -> String {
        if let first = text.unicodeScalars.first, first.isASCII, CharacterSet.alphanumerics.contains(first) {
            return "\(prefix) \(text)"
        }
        return "\(prefix)\(text)"
    }

    private static func issuePriority(_ issue: ImageCompatibilityIssue) -> Int {
        switch issue {
        case .hdrContent: return 0
        case .unsupportedFormat: return 1
        case .highBitDepth: return 2
        case .cmykColorSpace: return 3
        }
    }
}
