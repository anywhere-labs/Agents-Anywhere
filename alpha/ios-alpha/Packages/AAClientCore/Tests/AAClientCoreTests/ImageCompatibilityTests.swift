import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import AAClientCore

@Suite("ImageCompatibilityInspector & Converter")
struct ImageCompatibilityTests {
    // MARK: - Helpers to synthesize real raster image payloads via CoreGraphics + ImageIO

    private func makeRGBImageData(
        uti: String,
        colorSpaceName: CFString,
        bitsPerComponent: Int = 8,
        floatComponents: Bool = false,
        alphaInfo: CGImageAlphaInfo = .noneSkipLast,
        width: Int = 16,
        height: Int = 16,
        attachHDRGainMap: Bool = false
    ) throws -> Data {
        let colorSpace = try #require(CGColorSpace(name: colorSpaceName))
        let bytesPerComponent = bitsPerComponent / 8
        let components = 4
        let bytesPerRow = width * components * bytesPerComponent
        var bitmapRaw = alphaInfo.rawValue
        if floatComponents {
            bitmapRaw |= CGBitmapInfo.floatComponents.rawValue | CGBitmapInfo.byteOrder16Little.rawValue
        } else if bitsPerComponent == 16 {
            bitmapRaw |= CGBitmapInfo.byteOrder16Little.rawValue
        }

        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: bitsPerComponent,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapRaw
        ) else {
            throw ImageCompatibilityError.renderFailed
        }
        ctx.setFillColor(red: 0.25, green: 0.55, blue: 0.85, alpha: alphaInfo == .noneSkipLast ? 1.0 : 0.6)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let cgImage = try #require(ctx.makeImage())

        let mutable = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(mutable as CFMutableData, uti as CFString, 1, nil))
        CGImageDestinationAddImage(dest, cgImage, nil)

        if attachHDRGainMap {
            let gainMapBytes = Data(repeating: 0x80, count: width * height)
            let auxInfo: [CFString: Any] = [
                kCGImageAuxiliaryDataInfoData: gainMapBytes as CFData,
                kCGImageAuxiliaryDataInfoDataDescription: [
                    kCGImagePropertyWidth: width,
                    kCGImagePropertyHeight: height,
                    kCGImagePropertyBytesPerRow: width,
                    kCGImagePropertyPixelFormat: Int(0x4C303038), // 'L008' 8-bit grayscale
                ] as [CFString: Any],
            ]
            CGImageDestinationAddAuxiliaryDataInfo(dest, kCGImageAuxiliaryDataTypeHDRGainMap, auxInfo as CFDictionary)
        }

        #expect(CGImageDestinationFinalize(dest))
        return mutable as Data
    }

    private func makeCMYKImageData(uti: String = UTType.tiff.identifier) throws -> Data {
        let cs = try #require(CGColorSpace(name: CGColorSpace.genericCMYK))
        let width = 12
        let height = 12
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            throw ImageCompatibilityError.renderFailed
        }
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let cgImage = try #require(ctx.makeImage())
        let mutable = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(mutable as CFMutableData, uti as CFString, 1, nil))
        CGImageDestinationAddImage(dest, cgImage, nil)
        #expect(CGImageDestinationFinalize(dest))
        return mutable as Data
    }

    // MARK: - Tests

    @Test("Ordinary 8-bit SDR sRGB and Display P3 PNG/JPEG images pass with zero false positives")
    func standardSDRImagesPassWithoutWarning() throws {
        let srgbJPEG = try makeRGBImageData(uti: UTType.jpeg.identifier, colorSpaceName: CGColorSpace.sRGB)
        let jpegReport = try #require(ImageCompatibilityInspector.inspect(data: srgbJPEG))
        #expect(jpegReport.needsConversion == false)
        #expect(jpegReport.issues.isEmpty)
        #expect(jpegReport.detectedMimeType == "image/jpeg")

        // iPhone screenshots are typically 8-bit SDR Display P3 PNG — must NEVER falsely trigger a prompt.
        let p3PNG = try makeRGBImageData(uti: UTType.png.identifier, colorSpaceName: CGColorSpace.displayP3)
        let p3Report = try #require(ImageCompatibilityInspector.inspect(data: p3PNG))
        #expect(p3Report.needsConversion == false)
        #expect(p3Report.issues.isEmpty)
        #expect(p3Report.detectedMimeType == "image/png")
        #expect(p3Report.detectedFileExtension == "png")
    }

    @Test("Non-raster payloads (plain text, JSON, PDF) return nil cleanly")
    func nonImageDataIgnored() {
        #expect(ImageCompatibilityInspector.inspect(data: Data("hello world".utf8)) == nil)
        #expect(ImageCompatibilityInspector.inspect(data: Data(#"{"a":1}"#.utf8)) == nil)
        #expect(ImageCompatibilityInspector.inspect(data: Data()) == nil)

        // Minimal PDF header/bytes via CoreGraphics PDF context must not be misclassified as a raster image.
        let pdfData = NSMutableData()
        var mediaBox = CGRect(x: 0, y: 0, width: 100, height: 100)
        if let consumer = CGDataConsumer(data: pdfData as CFMutableData),
           let pdfCtx = CGContext(consumer: consumer, mediaBox: &mediaBox, nil) {
            pdfCtx.beginPDFPage(nil)
            pdfCtx.endPDFPage()
            pdfCtx.closePDF()
            #expect(ImageCompatibilityInspector.inspect(data: pdfData as Data) == nil)
        }
    }

    @Test("Detects ITU-R 2100 PQ HDR + 16-bit depth and converts cleanly to standard 8-bit SDR")
    func hdrPQAndHighBitDepthDetectedAndConverted() throws {
        let hdrPNG = try makeRGBImageData(
            uti: UTType.png.identifier,
            colorSpaceName: CGColorSpace.itur_2100_PQ,
            bitsPerComponent: 16,
            alphaInfo: .noneSkipLast
        )
        let report = try #require(ImageCompatibilityInspector.inspect(data: hdrPNG))
        #expect(report.needsConversion == true)
        #expect(report.issues.contains(.hdrContent))
        #expect(report.issues.contains(.highBitDepth(bitsPerComponent: 16)))

        let converted = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: hdrPNG,
            filename: "hdr-shot.png"
        )
        #expect(converted.mimeType == "image/jpeg")
        #expect(converted.filename == "hdr-shot.jpg")
        #expect(converted.width == 16 && converted.height == 16)

        let postReport = try #require(ImageCompatibilityInspector.inspect(data: converted.data))
        #expect(postReport.needsConversion == false)
        #expect(postReport.issues.isEmpty)
        #expect(postReport.bitsPerComponent == 8)
    }

    @Test("Detects HLG HDR PNG with alpha and extended-range float TIFF, preserving transparency as 8-bit SDR PNG")
    func hlgHDRAndExtendedFloatWithAlphaConvertToSDRPNG() throws {
        // 1. 16-bit ITU-R 2100 HLG PNG with alpha channel (e.g. iOS HDR screenshot / transparent HDR asset).
        let hlgPNG = try makeRGBImageData(
            uti: UTType.png.identifier,
            colorSpaceName: CGColorSpace.itur_2100_HLG,
            bitsPerComponent: 16,
            alphaInfo: .premultipliedLast
        )
        let hlgReport = try #require(ImageCompatibilityInspector.inspect(data: hlgPNG))
        #expect(hlgReport.needsConversion == true)
        #expect(hlgReport.issues.contains(.hdrContent))
        #expect(hlgReport.issues.contains(.highBitDepth(bitsPerComponent: 16)))
        #expect(hlgReport.hasAlpha == true)

        let convertedHLG = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: hlgPNG,
            filename: "overlay.png"
        )
        #expect(convertedHLG.mimeType == "image/png")
        #expect(convertedHLG.filename == "overlay.png")

        let postHLG = try #require(ImageCompatibilityInspector.inspect(data: convertedHLG.data))
        #expect(postHLG.needsConversion == false)
        #expect(postHLG.issues.isEmpty)
        #expect(postHLG.hasAlpha == true)
        #expect(postHLG.bitsPerComponent == 8)

        // 2. 16-bit float extended-range HDR TIFF with alpha -> converts to 8-bit SDR PNG.
        let floatHDRTIFF = try makeRGBImageData(
            uti: UTType.tiff.identifier,
            colorSpaceName: CGColorSpace.extendedLinearSRGB,
            bitsPerComponent: 16,
            floatComponents: true,
            alphaInfo: .premultipliedLast
        )
        let floatReport = try #require(ImageCompatibilityInspector.inspect(data: floatHDRTIFF))
        #expect(floatReport.needsConversion == true)
        #expect(floatReport.issues.contains(.hdrContent))
        #expect(floatReport.issues.contains(.unsupportedFormat(formatName: "TIFF")))

        let convertedFloat = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: floatHDRTIFF,
            filename: "render.tiff"
        )
        #expect(convertedFloat.mimeType == "image/png")
        #expect(convertedFloat.filename == "render.png")
        #expect(ImageCompatibilityInspector.inspect(data: convertedFloat.data)?.needsConversion == false)
    }

    @Test("Detects Apple HDR Gain Map in JPEG and strips gain map upon conversion")
    func appleHDRGainMapJPEGDetectedAndStripped() throws {
        let gainMapJPEG = try makeRGBImageData(
            uti: UTType.jpeg.identifier,
            colorSpaceName: CGColorSpace.displayP3,
            attachHDRGainMap: true
        )
        let report = try #require(ImageCompatibilityInspector.inspect(data: gainMapJPEG))
        #expect(report.needsConversion == true)
        #expect(report.issues == [.hdrContent])

        let converted = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: gainMapJPEG,
            filename: "IMG_1024.JPG"
        )
        #expect(converted.mimeType == "image/jpeg")
        let postReport = try #require(ImageCompatibilityInspector.inspect(data: converted.data))
        #expect(postReport.needsConversion == false)
        #expect(postReport.issues.isEmpty)
    }

    @Test("Detects HEIC, TIFF, and CMYK formats and converts to universal sRGB JPEG")
    func unsupportedFormatsAndCMYKDetectedAndConverted() throws {
        // HEIC photo (default iPhone camera format)
        let heicData = try makeRGBImageData(uti: UTType.heic.identifier, colorSpaceName: CGColorSpace.displayP3)
        let heicReport = try #require(ImageCompatibilityInspector.inspect(data: heicData))
        #expect(heicReport.needsConversion == true)
        #expect(heicReport.issues.contains(.unsupportedFormat(formatName: "HEIC")))

        let convertedHEIC = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: heicData,
            filename: "IMG_0042.HEIC"
        )
        #expect(convertedHEIC.filename == "IMG_0042.jpg")
        #expect(convertedHEIC.mimeType == "image/jpeg")
        #expect(ImageCompatibilityInspector.inspect(data: convertedHEIC.data)?.needsConversion == false)

        // CMYK TIFF
        let cmykTIFF = try makeCMYKImageData(uti: UTType.tiff.identifier)
        let cmykReport = try #require(ImageCompatibilityInspector.inspect(data: cmykTIFF))
        #expect(cmykReport.needsConversion == true)
        #expect(cmykReport.issues.contains(.unsupportedFormat(formatName: "TIFF")))
        #expect(cmykReport.issues.contains(.cmykColorSpace))

        let convertedCMYK = try ImageCompatibilityConverter.convertToCompatibleSDR(
            data: cmykTIFF,
            filename: "print-proof.tiff"
        )
        #expect(convertedCMYK.filename == "print-proof.jpg")
        #expect(ImageCompatibilityInspector.inspect(data: convertedCMYK.data)?.needsConversion == false)
    }

    @Test("Filename normalization and Apple-style alert copy stay concise and jargon-free")
    func filenameNormalizationAndUserCopy() {
        #expect(ImageCompatibilityInspector.normalizedFilename("photo-1.jpg", preferredExtension: "png") == "photo-1.png")
        #expect(ImageCompatibilityInspector.normalizedFilename("IMG_1234.HEIC", preferredExtension: "jpg") == "IMG_1234.jpg")
        #expect(ImageCompatibilityInspector.normalizedFilename("pic.JPEG", preferredExtension: "jpg") == "pic.JPEG")
        #expect(ImageCompatibilityInspector.normalizedFilename("noext", preferredExtension: "png") == "noext.png")

        #expect(ImageCompatibilityCopy.alertTitle(incompatibleCount: 1) == "图片格式可能不兼容")
        #expect(ImageCompatibilityCopy.alertTitle(incompatibleCount: 3) == "3 张图片可能不兼容")
        #expect(ImageCompatibilityCopy.convertButtonTitle(incompatibleCount: 1) == "转换并添加")
        #expect(ImageCompatibilityCopy.convertButtonTitle(incompatibleCount: 2) == "全部转换并添加")
        #expect(ImageCompatibilityCopy.keepOriginalButtonTitle(incompatibleCount: 1) == "保留原图")
        #expect(ImageCompatibilityCopy.keepOriginalButtonTitle(incompatibleCount: 2) == "全部保留原图")

        let singleMsg = ImageCompatibilityCopy.alertMessage(items: [
            (filename: "IMG_0042.HEIC", issues: [.unsupportedFormat(formatName: "HEIC"), .hdrContent]),
        ])
        #expect(singleMsg.contains("IMG_0042.HEIC"))
        #expect(singleMsg.contains("高动态范围（HDR）内容与 HEIC 格式"))
        #expect(singleMsg.contains("部分 Agent 可能无法正确识别"))

        let heicOnlyPreview = ImageCompatibilityCopy.previewWarningBody(issues: [.unsupportedFormat(formatName: "HEIC")])
        #expect(heicOnlyPreview == "此图片包含 HEIC 格式，部分 Agent 可能无法正确识别。")
    }
}
