// Drive file/photo upload pickers, session detail/export/rename/hide actions, and workspace panel sheet presentation.

import AAClientCore
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

extension EmbeddedWebPageViewController: UISheetPresentationControllerDelegate, UIDocumentPickerDelegate, PHPickerViewControllerDelegate {
    // MARK: - Cloud Drive File & Photo Uploads

    func presentDriveDocumentPicker(targetFolder: String) {
        pendingDriveUploadFolder = targetFolder
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        present(picker, animated: true)
    }

    func presentDrivePhotoPicker(targetFolder: String) {
        pendingDriveUploadFolder = targetFolder
        var config = PHPickerConfiguration(photoLibrary: .shared())
        config.selectionLimit = 0
        config.filter = .any(of: [.images, .videos])
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard !urls.isEmpty else { return }
        let folder = pendingDriveUploadFolder
        var payloads: [(filename: String, mimeType: String?, data: Data)] = []
        for url in urls {
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            if let data = try? Data(contentsOf: url) {
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                payloads.append((url.lastPathComponent, mime, data))
            }
        }
        uploadDrivePayloads(payloads, toFolder: folder)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard !results.isEmpty else { return }
        let folder = pendingDriveUploadFolder
        Task { [weak self] in
            guard let self else { return }
            var payloads: [(filename: String, mimeType: String?, data: Data)] = []
            for (index, item) in results.enumerated() {
                let provider = item.itemProvider
                let targetType: UTType = provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                    ? .movie
                    : .image
                if let loaded = await Self.loadItemProviderData(provider, type: targetType) {
                    let ext = loaded.ext ?? (targetType == .movie ? "mp4" : "jpg")
                    let base = provider.suggestedName ?? "media-\(Int(Date().timeIntervalSince1970))-\(index + 1)"
                    let filename = base.contains(".") ? base : "\(base).\(ext)"
                    payloads.append((filename, loaded.mimeType, loaded.data))
                }
            }
            self.uploadDrivePayloads(payloads, toFolder: folder)
        }
    }

    private static func loadItemProviderData(
        _ provider: NSItemProvider,
        type: UTType
    ) async -> (data: Data, mimeType: String?, ext: String?)? {
        await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url, let data = try? Data(contentsOf: url) else {
                    continuation.resume(returning: nil)
                    return
                }
                let ext = url.pathExtension.isEmpty ? type.preferredFilenameExtension : url.pathExtension
                let mime = UTType(filenameExtension: ext ?? "")?.preferredMIMEType ?? type.preferredMIMEType
                continuation.resume(returning: (data, mime, ext))
            }
        }
    }

    private func uploadDrivePayloads(
        _ payloads: [(filename: String, mimeType: String?, data: Data)],
        toFolder folder: String
    ) {
        guard !payloads.isEmpty else { return }
        overlays.presentToast(message: "正在上传 \(payloads.count) 个文件…", tone: "info")
        let uploader = AttachmentTransferService(auth: model.auth, tunnels: model.tunnels)
        Task { [weak self] in
            guard let self else { return }
            var succeeded = 0
            var lastError: String?
            for item in payloads {
                do {
                    _ = try await uploader.uploadToDriveFolder(
                        filename: item.filename,
                        mimeType: item.mimeType,
                        data: item.data,
                        folder: folder,
                        onUploadCreated: { [weak self] _ in
                            Task { @MainActor [weak self] in
                                self?.webHost.send(.chromeActionTrigger(actionID: "drive.transfers_refresh"))
                            }
                        }
                    )
                    succeeded += 1
                } catch {
                    lastError = error.localizedDescription
                }
            }
            if succeeded > 0 {
                self.webHost.send(.chromeActionTrigger(actionID: "drive.refresh"))
            } else {
                self.webHost.send(.chromeActionTrigger(actionID: "drive.transfers_refresh"))
            }
            if let lastError, succeeded == 0 {
                self.overlays.presentToast(message: "上传失败：\(lastError)", tone: "error")
            } else if let lastError {
                self.overlays.presentToast(message: "已上传 \(succeeded) 个文件，部分失败：\(lastError)", tone: "warning")
            } else {
                self.overlays.presentToast(message: "已上传 \(succeeded) 个文件", tone: "success")
            }
        }
    }

    // MARK: - Conversation Actions, Export & Panel Sheet

    func presentSessionDetails(deviceID: String, sessionID: String) {
        editorController.finishEditing()
        let deviceName = model.devices.first(where: { $0.id == deviceID })?.name ?? deviceID
        let sheet = SessionDetailsSheet(
            deviceID: deviceID,
            deviceName: deviceName,
            sessionID: sessionID,
            session: conversationModel?.session,
            onCopy: { [weak self] label, value in
                UIPasteboard.general.string = value
                self?.overlays.presentToast(message: "已复制\(label)", tone: "success")
            }
        )
        let host = UIHostingController(rootView: sheet)
        present(host, animated: true)
    }

    func presentExportContextSheet(deviceID: String, sessionID: String) {
        model.recordTelemetryFeature(.exportContext)
        editorController.finishEditing()
        let sheet = ExportContextSheet(
            deviceID: deviceID,
            sessionID: sessionID,
            tunnels: model.tunnels,
            onCopyMarkdown: { [weak self] artifact in
                UIPasteboard.general.string = artifact.content
                self?.overlays.presentToast(message: "已复制上下文（约 \(artifact.estimatedTokens) tokens）", tone: "success")
            },
            onShareFile: { [weak self] artifact in
                self?.shareExportArtifact(artifact)
            },
            onHandoffNewSession: { [weak self] artifact in
                guard let self else { return }
                let cwd = self.conversationModel?.session?.cwd
                let data = Data(artifact.content.utf8)
                self.newSessionController.draft.attachments.append(
                    DraftAttachment(filename: artifact.fileName, mimeType: "text/markdown", data: data)
                )
                if self.newSessionController.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    self.newSessionController.draft.text = "请先阅读附件中的上下文摘要，然后继续推进这项工作。"
                }
                let next = MainDestination.newSession(deviceID: deviceID, agentID: nil, cwd: cwd)
                self.model.destination = next
                self.configure(for: next)
                self.overlays.presentToast(message: "已附加 \(artifact.fileName) 到新对话", tone: "success")
            }
        )
        let host = UIHostingController(rootView: sheet)
        present(host, animated: true)
    }

    func exportLoadedMessagesJSON() {
        guard let artifact = SessionExportBuilder.buildPrettyJSON(
            snapshot: conversationModel?.latestRawSnapshot,
            session: conversationModel?.session
        ) else {
            overlays.presentToast(message: "暂无可导出的消息数据", tone: "warning")
            return
        }
        shareExportArtifact(artifact)
    }

    private func shareExportArtifact(_ artifact: SessionExportArtifact) {
        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent(artifact.fileName)
        do {
            try artifact.content.write(to: tempURL, atomically: true, encoding: .utf8)
            let activity = UIActivityViewController(activityItems: [tempURL], applicationActivities: nil)
            if let pop = activity.popoverPresentationController {
                pop.sourceItem = conversationMenuBarItem
            }
            present(activity, animated: true)
        } catch {
            overlays.presentToast(message: "导出文件失败：\(error.localizedDescription)", tone: "error")
        }
    }

    func promptRenameSession() {
        let alert = UIAlertController(title: "重命名对话", message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = self.conversationModel?.session?.title
            field.placeholder = "输入新标题"
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "保存", style: .default) { [weak self] _ in
            guard let title = alert.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty,
                  let conv = self?.conversationModel
            else { return }
            Task { await conv.rename(title: title) }
        })
        present(alert, animated: true)
    }

    func toggleHideCurrentSession(
        deviceID: String,
        sessionID: String,
        currentlyHidden: Bool,
        wasPinned: Bool
    ) {
        let nextHidden = !currentlyHidden
        Task { [weak self] in
            guard let self else { return }
            do {
                let restoredParent = try await self.model.setSessionHidden(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    hidden: nextHidden,
                    unpin: nextHidden && wasPinned
                )
                if nextHidden {
                    let next = MainDestination.newSession(deviceID: deviceID)
                    self.model.destination = next
                    self.configure(for: next)
                    self.overlays.presentToast(
                        message: "已隐藏对话，可在设备设置中找回。",
                        tone: "success",
                        actionTitle: "撤销"
                    ) { [weak self] in
                        guard let self else { return }
                        Task {
                            do {
                                _ = try await self.model.setSessionHidden(
                                    deviceID: deviceID,
                                    sessionID: sessionID,
                                    hidden: false
                                )
                                if wasPinned {
                                    let client = try await self.model.tunnels.deviceClient(for: deviceID)
                                    _ = try? await client.setSessionPinned(sessionID: sessionID, pinned: true)
                                    await self.model.refreshDeviceSessionsDirect(deviceID: deviceID)
                                }
                                self.overlays.presentToast(message: "对话已恢复显示。", tone: "success")
                            } catch {
                                self.overlays.presentToast(message: error.localizedDescription, tone: "error")
                            }
                        }
                    }
                } else if let parent = restoredParent {
                    let projName = SidebarTree.formatProjectDisplayName(
                        cwd: parent.cwd,
                        customName: parent.name,
                        homeLabel: "主目录"
                    )
                    self.overlays.presentToast(
                        message: "已恢复显示，所属项目「\(projName)」已同步恢复。",
                        tone: "success"
                    )
                } else {
                    self.overlays.presentToast(message: "对话已恢复显示。", tone: "success")
                }
            } catch {
                self.overlays.presentToast(message: error.localizedDescription, tone: "error")
            }
        }
    }

    func presentPanelSheet(_ request: PanelSheetRequest) {
        model.recordTelemetryPanelTab(request.initialTab)
        // Create the auxiliary panel WebView on demand and tear it down immediately on dismiss so we never
        // keep a second 3-process WebKit stack (WebContent + GPU + Networking, ~92 MiB) burning RAM/wakeups
        // in the background while the user is only chatting.
        let nav = ConversationPanelViewController.makeSheetController(
            model: model,
            request: request,
            warmHost: nil,
            onReturnWarmHost: nil
        )
        nav.modalPresentationStyle = .pageSheet
        let isRegularWidth = traitCollection.horizontalSizeClass == .regular
        let isCompactHeight = traitCollection.verticalSizeClass == .compact
        if isRegularWidth {
            nav.preferredContentSize = CGSize(width: 720, height: 760)
        }
        if let sheet = nav.sheetPresentationController {
            if isRegularWidth || isCompactHeight {
                sheet.detents = [.large()]
                sheet.selectedDetentIdentifier = .large
                sheet.prefersGrabberVisible = !isRegularWidth
                sheet.prefersEdgeAttachedInCompactHeight = true
                sheet.widthFollowsPreferredContentSizeWhenEdgeAttached = false
            } else {
                let savedDetent = UserDefaults.standard.string(forKey: Self.panelSheetDetentDefaultsKey)
                let initialDetent: UISheetPresentationController.Detent.Identifier =
                    (savedDetent == "large") ? .large : .medium
                sheet.detents = [.medium(), .large()]
                sheet.selectedDetentIdentifier = initialDetent
                sheet.prefersGrabberVisible = true
            }
            sheet.delegate = self
        }
        present(nav, animated: true)
    }

    func sheetPresentationControllerDidChangeSelectedDetentIdentifier(
        _ sheetPresentationController: UISheetPresentationController
    ) {
        guard traitCollection.horizontalSizeClass != .regular,
              traitCollection.verticalSizeClass != .compact
        else { return }
        let raw = (sheetPresentationController.selectedDetentIdentifier == .large) ? "large" : "medium"
        UserDefaults.standard.set(raw, forKey: Self.panelSheetDetentDefaultsKey)
    }
}
