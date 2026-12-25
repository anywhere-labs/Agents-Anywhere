import AAClientCore
import Foundation
import Observation
import SwiftUI
import UIKit

/// Input payload handed into `AttachmentImageIntakeCoordinator` from PhotosPicker, Camera, or Files.
struct RawAttachmentInput: Sendable {
    let data: Data
    let filename: String
    let mimeType: String?
    /// When `true` (e.g. `PhotosPicker` / `Camera`), normalize the filename extension and MIME type
    /// to match the actual inspected image container bytes instead of a hardcoded `.jpg` guess.
    let normalizeExtensionFromContent: Bool
}

struct PendingImageCompatibilityCandidate: Identifiable, Sendable {
    let id = UUID()
    let data: Data
    let filename: String
    let mimeType: String
    let report: ImageCompatibilityReport
}

struct PendingImageCompatibilityPrompt: Identifiable {
    let id = UUID()
    let candidates: [PendingImageCompatibilityCandidate]
    let onAppend: ([DraftAttachment]) -> Void
    let onError: ((String) -> Void)?

    var title: String {
        ImageCompatibilityCopy.alertTitle(incompatibleCount: candidates.count)
    }

    var message: String {
        ImageCompatibilityCopy.alertMessage(
            items: candidates.map { (filename: $0.filename, issues: $0.report.issues) }
        )
    }

    var convertButtonTitle: String {
        ImageCompatibilityCopy.convertButtonTitle(incompatibleCount: candidates.count)
    }

    var keepOriginalButtonTitle: String {
        ImageCompatibilityCopy.keepOriginalButtonTitle(incompatibleCount: candidates.count)
    }
}

/// Shared image compatibility intake & conversion coordinator used by both `ConversationChrome`
/// and `NewSessionView` across PhotosPicker, Camera, and Files imports.
@MainActor
@Observable
final class AttachmentImageIntakeCoordinator {
    var pendingPrompt: PendingImageCompatibilityPrompt?
    private var activeConversionCount = 0
    private var handledPromptIDs: Set<UUID> = []

    var isConverting: Bool {
        activeConversionCount > 0
    }

    /// Inspects all incoming local files off the main thread:
    /// - Compatible images and non-image files are appended immediately (with real detected MIME/extension).
    /// - Incompatible images (HDR, >8-bit, HEIC/HEIF/AVIF/TIFF/RAW, CMYK) are batched into one prompt.
    func ingest(
        _ inputs: [RawAttachmentInput],
        onAppend: @escaping ([DraftAttachment]) -> Void,
        onError: ((String) -> Void)? = nil
    ) {
        guard !inputs.isEmpty else { return }
        Task {
            let outcome = await Task.detached(priority: .userInitiated) {
                Self.classify(inputs)
            }.value

            if !outcome.ready.isEmpty {
                let attachments = outcome.ready.map { item in
                    DraftAttachment(
                        filename: item.filename,
                        mimeType: item.mimeType,
                        data: item.data,
                        thumbnailData: item.thumbnailData
                    )
                }
                onAppend(attachments)
            }
            if !outcome.incompatible.isEmpty {
                let incoming = PendingImageCompatibilityPrompt(
                    candidates: outcome.incompatible,
                    onAppend: onAppend,
                    onError: onError
                )
                if let existing = pendingPrompt {
                    // Merge gracefully if the user triggered another pick while a prompt was still open.
                    pendingPrompt = PendingImageCompatibilityPrompt(
                        candidates: existing.candidates + incoming.candidates,
                        onAppend: { attachments in
                            onAppend(attachments)
                        },
                        onError: onError ?? existing.onError
                    )
                } else {
                    pendingPrompt = incoming
                }
            }
        }
    }

    func confirmConvert(_ prompt: PendingImageCompatibilityPrompt) {
        guard handledPromptIDs.insert(prompt.id).inserted else { return }
        if pendingPrompt?.id == prompt.id {
            pendingPrompt = nil
        }
        activeConversionCount += 1
        let candidates = prompt.candidates
        Task {
            let result = await Task.detached(priority: .userInitiated) {
                var convertedItems: [ConvertedCompatibleImage] = []
                var failures: [String] = []
                for candidate in candidates {
                    do {
                        let converted = try ImageCompatibilityConverter.convertToCompatibleSDR(
                            data: candidate.data,
                            filename: candidate.filename
                        )
                        convertedItems.append(converted)
                    } catch {
                        failures.append(candidate.filename)
                    }
                }
                return (convertedItems, failures)
            }.value

            activeConversionCount = max(0, activeConversionCount - 1)
            if !result.0.isEmpty {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                let convertedAttachments = result.0.map { converted in
                    DraftAttachment(
                        filename: converted.filename,
                        mimeType: converted.mimeType,
                        data: converted.data,
                        thumbnailData: converted.data
                    )
                }
                prompt.onAppend(convertedAttachments)
            }
            if !result.1.isEmpty {
                prompt.onError?("部分图片转换失败（\(result.1.joined(separator: "、"))），请重试或选择保留原图。")
            }
        }
    }

    func confirmKeepOriginal(_ prompt: PendingImageCompatibilityPrompt) {
        guard handledPromptIDs.insert(prompt.id).inserted else { return }
        if pendingPrompt?.id == prompt.id {
            pendingPrompt = nil
        }
        let originals = prompt.candidates.map { candidate in
            DraftAttachment(
                filename: candidate.filename,
                mimeType: candidate.mimeType,
                data: candidate.data,
                thumbnailData: candidate.data,
                compatibilityIssues: candidate.report.issues
            )
        }
        if !originals.isEmpty {
            prompt.onAppend(originals)
        }
    }

    func cancel(promptID: UUID? = nil) {
        if let promptID {
            if pendingPrompt?.id == promptID {
                pendingPrompt = nil
            }
        } else {
            pendingPrompt = nil
        }
    }

    #if DEBUG
    func presentDebugPreviewPrompt(
        onAppend: @escaping ([DraftAttachment]) -> Void = { _ in }
    ) {
        let report = ImageCompatibilityReport(
            detectedUTI: "public.heic",
            detectedMimeType: "image/heic",
            detectedFileExtension: "heic",
            width: 4032,
            height: 3024,
            bitsPerComponent: 10,
            hasAlpha: false,
            issues: [.hdrContent, .unsupportedFormat(formatName: "HEIC"), .highBitDepth(bitsPerComponent: 10)]
        )
        let candidate = PendingImageCompatibilityCandidate(
            data: Data(),
            filename: "IMG_4821.HEIC",
            mimeType: "image/heic",
            report: report
        )
        pendingPrompt = PendingImageCompatibilityPrompt(
            candidates: [candidate],
            onAppend: onAppend,
            onError: nil
        )
    }
    #endif

    // MARK: - Background Classification

    private struct ReadyLocalFile: Sendable {
        let filename: String
        let mimeType: String?
        let data: Data
        let thumbnailData: Data?
    }

    private struct ClassificationOutcome: Sendable {
        let ready: [ReadyLocalFile]
        let incompatible: [PendingImageCompatibilityCandidate]
    }

    private nonisolated static func classify(_ inputs: [RawAttachmentInput]) -> ClassificationOutcome {
        var ready: [ReadyLocalFile] = []
        var incompatible: [PendingImageCompatibilityCandidate] = []

        for input in inputs {
            if let report = ImageCompatibilityInspector.inspect(data: input.data) {
                let resolvedFilename = input.normalizeExtensionFromContent
                    ? ImageCompatibilityInspector.normalizedFilename(
                        input.filename,
                        preferredExtension: report.detectedFileExtension
                    )
                    : input.filename
                let resolvedMime = report.detectedMimeType

                if report.needsConversion {
                    incompatible.append(
                        PendingImageCompatibilityCandidate(
                            data: input.data,
                            filename: resolvedFilename,
                            mimeType: resolvedMime,
                            report: report
                        )
                    )
                } else {
                    ready.append(
                        ReadyLocalFile(
                            filename: resolvedFilename,
                            mimeType: resolvedMime,
                            data: input.data,
                            thumbnailData: input.data
                        )
                    )
                }
            } else {
                let isImageMime = input.mimeType?.lowercased().hasPrefix("image/") == true
                ready.append(
                    ReadyLocalFile(
                        filename: input.filename,
                        mimeType: input.mimeType,
                        data: input.data,
                        thumbnailData: isImageMime ? input.data : nil
                    )
                )
            }
        }
        return ClassificationOutcome(ready: ready, incompatible: incompatible)
    }
}

private struct ImageCompatibilityAlertModifier: ViewModifier {
    @Bindable var coordinator: AttachmentImageIntakeCoordinator

    func body(content: Content) -> some View {
        content.alert(
            coordinator.pendingPrompt?.title ?? "图片格式可能不兼容",
            isPresented: Binding(
                get: { coordinator.pendingPrompt != nil },
                set: { presented in
                    if !presented {
                        coordinator.pendingPrompt = nil
                    }
                }
            ),
            presenting: coordinator.pendingPrompt
        ) { prompt in
            Button(prompt.convertButtonTitle) {
                coordinator.confirmConvert(prompt)
            }
            Button(prompt.keepOriginalButtonTitle) {
                coordinator.confirmKeepOriginal(prompt)
            }
            Button("取消", role: .cancel) {
                coordinator.cancel(promptID: prompt.id)
            }
        } message: { prompt in
            Text(prompt.message)
        }
    }
}

extension View {
    func imageCompatibilityAlert(coordinator: AttachmentImageIntakeCoordinator) -> some View {
        modifier(ImageCompatibilityAlertModifier(coordinator: coordinator))
    }
}
