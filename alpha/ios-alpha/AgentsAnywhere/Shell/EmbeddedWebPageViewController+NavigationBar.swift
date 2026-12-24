// Native Liquid Glass navigation bar items, menus, and title/action synchronization.

import AAClientCore
import SwiftUI
import UIKit

extension EmbeddedWebPageViewController {
    // MARK: - Bar Item & Context Menu Factories

    static func preferVerticalBarIfSupported(_ item: UIBarButtonItem) {
        if #available(iOS 27.1, *) {
            item.axisBehavior = .verticalPreferred
        }
    }

    var hasVerticalBar: Bool {
        if #available(iOS 27.1, *) {
            return traitCollection.verticalBarEdge != .unspecified
        }
        return false
    }

    func makeSidebarToggleBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("sidebar.left", pointSize: 22),
            primaryAction: UIAction { [weak self] _ in
                self?.menuButtonPressed()
            }
        )
        item.accessibilityLabel = "侧边栏"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeConversationPanelBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("panel.bottom", pointSize: 19),
            primaryAction: UIAction(title: "工作区面板") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .conversation(let deviceID, let sessionID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: "restore",
                    path: nil,
                    slotID: nil,
                    terminalID: nil
                ))
            }
        )
        item.accessibilityLabel = "工作区面板"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeConversationContextMenu() -> UIMenu {
        UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] completion in
                guard let self, !self.isCompactDrawerObscuringDetail,
                      case .conversation(let deviceID, let sessionID) = self.currentDestination
                else {
                    completion([])
                    return
                }
                completion(self.conversationMenuItems(deviceID: deviceID, sessionID: sessionID))
            }
        ])
    }

    func makeConversationMenuBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("ellipsis", pointSize: 20),
            menu: conversationContextMenu
        )
        item.accessibilityLabel = "对话菜单"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeHomeAccountAvatarHost() -> UIHostingController<HomeAccountAvatarView> {
        let host = UIHostingController(rootView: HomeAccountAvatarView(model: model))
        host.view.backgroundColor = .clear
        host.view.isUserInteractionEnabled = false
        host.view.translatesAutoresizingMaskIntoConstraints = false
        return host
    }

    func makeHomeAccountBarItem() -> UIBarButtonItem {
        let button = UIButton(type: .custom)
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = "账号与设置"
        let avatarView = homeAccountAvatarHost.view!
        button.addSubview(avatarView)
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 36),
            button.heightAnchor.constraint(equalToConstant: 36),
            avatarView.centerXAnchor.constraint(equalTo: button.centerXAnchor),
            avatarView.centerYAnchor.constraint(equalTo: button.centerYAnchor),
            avatarView.widthAnchor.constraint(equalToConstant: 32),
            avatarView.heightAnchor.constraint(equalToConstant: 32),
        ])
        button.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            if self.isCompactDrawerObscuringDetail {
                self.menuButtonPressed()
                return
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            self.model.showingSettings = true
        }, for: .touchUpInside)
        let item = UIBarButtonItem(customView: button)
        item.accessibilityLabel = "账号与设置"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeDeviceNewSessionBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("plus", pointSize: 20),
            primaryAction: UIAction(title: "新对话") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .device(let deviceID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.model.destination = .newSession(deviceID: deviceID)
                self.configure(for: self.model.destination)
            }
        )
        item.accessibilityLabel = "新对话"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeDeviceSettingsBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("slider.horizontal.2", pointSize: 19),
            primaryAction: UIAction(title: "设备设置") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .device(let deviceID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: nil)
            }
        )
        item.accessibilityLabel = "设备设置"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeDriveNewFolderBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("folder.badge.plus", pointSize: 19),
            primaryAction: UIAction(title: "新建文件夹") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.webHost.send(.chromeActionTrigger(actionID: "drive.new_folder"))
            }
        )
        item.accessibilityLabel = "新建文件夹"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    func makeDriveUploadContextMenu() -> UIMenu {
        UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] completion in
                guard let self, !self.isCompactDrawerObscuringDetail else {
                    completion([])
                    return
                }
                let fallbackPath: String = {
                    if case .drive(let path) = self.currentDestination { return path }
                    return "/"
                }()
                let folder = self.dynamicSubtitle ?? fallbackPath
                completion([
                    UIAction(
                        title: "选择文件",
                        image: AppSymbolImage.named("folder", pointSize: 18)
                    ) { [weak self] _ in
                        self?.presentDriveDocumentPicker(targetFolder: folder)
                    },
                    UIAction(
                        title: "从相册选择",
                        image: AppSymbolImage.named("photo.on.rectangle", pointSize: 18)
                    ) { [weak self] _ in
                        self?.presentDrivePhotoPicker(targetFolder: folder)
                    },
                ])
            }
        ])
    }

    func makeDriveUploadBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("arrow.up.to.line", pointSize: 19),
            menu: driveUploadContextMenu
        )
        item.accessibilityLabel = "上传"
        Self.preferVerticalBarIfSupported(item)
        return item
    }

    // MARK: - Navigation Bar State Synchronization

    private func syncRightBarItems(_ desired: [UIBarButtonItem]?, on navItem: UINavigationItem) {
        let current = navItem.rightBarButtonItems ?? []
        let target = desired ?? []
        if current.count == target.count && zip(current, target).allSatisfy({ $0 === $1 }) {
            return
        }
        navItem.rightBarButtonItems = desired
    }

    private func syncTitleView(_ desired: UIView?, on navItem: UINavigationItem) {
        guard navItem.titleView !== desired else { return }
        navItem.titleView = desired
    }

    func updateNavigationBar() {
        guard isViewLoaded else { return }
        // Keep the exact same Lucide `sidebar.left` icon across phone, foldable, and iPad.
        let toggleImage = AppSymbolImage.named("sidebar.left", pointSize: 22)
        if sidebarToggleBarItem.image !== toggleImage {
            sidebarToggleBarItem.image = toggleImage
        }
        // Keep all vertical-bar buttons visible in place when the compact drawer is open,
        // redirecting taps (including menu buttons) to dismiss the drawer instead of firing page actions.
        let interceptForDrawer = isCompactDrawerObscuringDetail && hasVerticalBar

        switch currentDestination {
        case .newSession:
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            // When the native sidebar is visibly tiled right beside New Session, avoid duplicating
            // the `Agents Anywhere` wordmark and account avatar that already sit in the sidebar.
            syncTitleView(isPrimaryTiled ? nil : wordmarkTitleView, on: navigationItem)
            syncRightBarItems(isPrimaryTiled ? nil : [homeAccountBarItem], on: navigationItem)

        case .conversation(let deviceID, let sessionID):
            syncTitleView(leadingTitleView, on: navigationItem)

            let device = model.devices.first { $0.id == deviceID }
            let summary = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }
            let resolvedTitle = SessionTitles.conversationTitle(
                live: conversationModel?.session?.title,
                summary: summary?.title
            )
            let nextTitle = (resolvedTitle?.isEmpty == false) ? resolvedTitle! : "对话"
            if headerModel.title != nextTitle { headerModel.title = nextTitle }

            let agentID = conversationModel?.session?.agent.id ?? summary?.agent ?? ""
            let agentDisplay = agentID.isEmpty
                ? nil
                : SessionAgentIcon.displayName(for: agentID, fallback: conversationModel?.session?.agent.title)
            let nextSubtitle = [agentDisplay, device?.name]
                .compactMap { $0 }
                .filter { !$0.isEmpty }
                .joined(separator: " · ")
            if headerModel.subtitle != nextSubtitle { headerModel.subtitle = nextSubtitle }

            let normalizedAgentID = agentID.isEmpty ? nil : agentID
            if !headerModel.showsIdentityMark { headerModel.showsIdentityMark = true }
            if headerModel.agentID != normalizedAgentID { headerModel.agentID = normalizedAgentID }
            if headerModel.agentName != agentDisplay { headerModel.agentName = agentDisplay }
            if headerModel.deviceID != deviceID { headerModel.deviceID = deviceID }
            if headerModel.deviceName != device?.name { headerModel.deviceName = device?.name }
            if headerModel.deviceColor != device?.color { headerModel.deviceColor = device?.color }

            let deviceOnline = (device?.presence == "online")
            let nextStatus: ChatHeaderStatus?
            if !deviceOnline && device != nil {
                nextStatus = .deviceOffline
            } else if conversationModel?.isWaitingInteraction == true {
                nextStatus = .waitingForResponse
            } else if conversationModel?.isStreaming == true {
                nextStatus = .working
            } else if conversationModel?.session?.status == "error" {
                nextStatus = .failed(conversationModel?.errorBanner ?? "执行出错")
            } else {
                nextStatus = nil
            }
            if headerModel.status != nextStatus { headerModel.status = nextStatus }

            syncMenuBarItem(
                conversationMenuBarItem,
                menu: conversationContextMenu,
                image: AppSymbolImage.named("ellipsis", pointSize: 20),
                interceptToDismissDrawer: interceptForDrawer
            )
            syncRightBarItems([conversationMenuBarItem, conversationPanelBarItem], on: navigationItem)

        case .device(let deviceID):
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncTitleView(nil, on: navigationItem)

            let device = model.devices.first { $0.id == deviceID }
            let canCreateSession = device.map { $0.presence == "online" && model.isDeviceAccessible($0) } ?? true
            deviceNewSessionBarItem.isEnabled = interceptForDrawer ? true : canCreateSession

            syncRightBarItems([deviceSettingsBarItem, deviceNewSessionBarItem], on: navigationItem)

        case .drive:
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncTitleView(nil, on: navigationItem)

            let newFolderAction = dynamicActions.first { $0.id == "drive.new_folder" }
            let uploadAction = dynamicActions.first { $0.id == "drive.upload" }
            driveNewFolderBarItem.isEnabled = interceptForDrawer ? true : (newFolderAction.map { !($0.disabled ?? false) } ?? false)
            driveUploadBarItem.isEnabled = interceptForDrawer ? true : (uploadAction.map { !($0.disabled ?? false) } ?? false)
            syncMenuBarItem(
                driveUploadBarItem,
                menu: driveUploadContextMenu,
                image: AppSymbolImage.named("arrow.up.to.line", pointSize: 19),
                interceptToDismissDrawer: interceptForDrawer
            )

            syncRightBarItems([driveUploadBarItem, driveNewFolderBarItem], on: navigationItem)

        case .orches:
            syncTitleView(leadingTitleView, on: navigationItem)
            if headerModel.title != "Orches" { headerModel.title = "Orches" }
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncRightBarItems(nil, on: navigationItem)
        }
    }

    private func syncMenuBarItem(
        _ item: UIBarButtonItem,
        menu: UIMenu,
        image: UIImage?,
        interceptToDismissDrawer: Bool
    ) {
        if interceptToDismissDrawer {
            if item.menu != nil || item.primaryAction == nil {
                item.menu = nil
                item.primaryAction = UIAction(title: "", image: image) { [weak self] _ in
                    self?.menuButtonPressed()
                }
            }
        } else {
            if item.menu !== menu || item.primaryAction != nil {
                item.primaryAction = nil
                item.image = image
                item.menu = menu
            }
        }
    }

    func makeDynamicBarButtonItems() -> [UIBarButtonItem]? {
        guard !dynamicActions.isEmpty else { return nil }
        return dynamicActions.reversed().map { action in
            let item = UIBarButtonItem(
                image: AppSymbolImage.named(action.symbol, pointSize: 20),
                primaryAction: UIAction(title: action.label) { [weak self] _ in
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self?.webHost.send(.chromeActionTrigger(actionID: action.id))
                }
            )
            item.isEnabled = !(action.disabled ?? false)
            item.accessibilityLabel = action.label
            return item
        }
    }

    /// Synced 1:1 with Web v3 `conversation-header.tsx` 3-section `...` menu.
    func conversationMenuItems(deviceID: String, sessionID: String) -> [UIMenuElement] {
        let conv = conversationModel
        let isPinned = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }?.pinned ?? false
        let isRunning = (conv?.isStreaming == true) || (conv?.isWaitingInteraction == true)

        let renameAction = UIAction(
            title: "重命名",
            image: AppSymbolImage.named("pencil", pointSize: 18),
            attributes: (conv?.canRename ?? true) ? [] : .disabled
        ) { [weak self] _ in
            self?.promptRenameSession()
        }

        let pinAction = UIAction(
            title: isPinned ? "取消置顶" : "置顶",
            image: AppSymbolImage.named(isPinned ? "pin.slash" : "pin", pointSize: 18)
        ) { [weak self] _ in
            guard let self,
                  let item = self.model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.sessionID == sessionID })
            else { return }
            Task { await self.model.toggleSessionPinned(item) }
        }

        let forkAction = UIAction(
            title: "分叉",
            image: AppSymbolImage.named("tuningfork", pointSize: 18),
            attributes: (conv?.canFork ?? false) ? [] : .disabled
        ) { [weak self] _ in
            guard let self, let conv = self.conversationModel else { return }
            Task {
                if let forked = await conv.forkSession() {
                    self.model.prependSession(forked, deviceID: deviceID, forkedFromSessionID: sessionID)
                    self.model.destination = .conversation(deviceID: deviceID, sessionID: forked.id)
                    self.configure(for: self.model.destination)
                }
            }
        }

        let canCompact = conv?.canCompact ?? false
        let compactAction = UIAction(
            title: canCompact ? "压缩上下文" : "此 Agent 不支持压缩上下文",
            image: AppSymbolImage.named("shrink", pointSize: 18),
            attributes: canCompact ? [] : .disabled
        ) { [weak self] _ in
            guard let conv = self?.conversationModel else { return }
            Task { await conv.compactContext() }
        }

        let canReload = conv?.canReload ?? false
        let reloadAction = UIAction(
            title: isRunning ? "停止会话后可重载" : "重载",
            image: AppSymbolImage.named("arrow.clockwise", pointSize: 18),
            attributes: canReload ? [] : .disabled
        ) { [weak self] _ in
            guard let conv = self?.conversationModel else { return }
            Task { await conv.reloadSession() }
        }

        let isLivePinned = model.liveActivity.isPinned(deviceID: deviceID, sessionID: sessionID)
        let liveActivityAction = UIAction(
            title: isLivePinned ? "取消固定灵动岛" : "固定到灵动岛",
            image: AppSymbolImage.named(isLivePinned ? "bell.slash" : "bell", pointSize: 18),
            attributes: model.liveActivitiesEnabled ? [] : .disabled
        ) { [weak self] _ in
            guard let self else { return }
            let device = self.model.devices.first(where: { $0.id == deviceID })
            let summary = self.model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.sessionID == sessionID })
            self.model.liveActivity.togglePin(
                deviceID: deviceID,
                sessionID: sessionID,
                device: device,
                conversation: self.conversationModel,
                summary: summary,
                enabled: self.model.liveActivitiesEnabled,
                isLanDirect: self.model.isLanDirectOrLanOnly(deviceID)
            )
            let nowPinned = self.model.liveActivity.isPinned(deviceID: deviceID, sessionID: sessionID)
            if !nowPinned
                || self.conversationModel?.isStreaming == true
                || self.conversationModel?.isWaitingInteraction == true
                || summary?.hasPendingNonBlockingQuestion == true
            {
                self.model.syncLiveActivity()
            }
            self.overlays.presentToast(
                message: nowPinned ? "已固定到灵动岛" : "已取消固定灵动岛",
                tone: "info"
            )
        }

        let primaryGroup = UIMenu(options: .displayInline, children: [
            renameAction,
            pinAction,
            liveActivityAction,
            forkAction,
            compactAction,
            reloadAction,
        ])

        let detailsAction = UIAction(
            title: "详情",
            image: AppSymbolImage.named("info.circle", pointSize: 18)
        ) { [weak self] _ in
            self?.presentSessionDetails(deviceID: deviceID, sessionID: sessionID)
        }

        let copyIDAction = UIAction(
            title: "复制对话 ID",
            image: AppSymbolImage.named("doc.on.doc", pointSize: 18)
        ) { [weak self] _ in
            UIPasteboard.general.string = sessionID
            self?.overlays.presentToast(message: "已复制对话 ID", tone: "success")
        }

        let exportContextAction = UIAction(
            title: "导出上下文",
            image: AppSymbolImage.named("file.output", pointSize: 18)
        ) { [weak self] _ in
            self?.presentExportContextSheet(deviceID: deviceID, sessionID: sessionID)
        }

        let exportJSONAction = UIAction(
            title: "导出已加载的消息 (JSON)",
            image: AppSymbolImage.named("arrow.down.to.line", pointSize: 18)
        ) { [weak self] _ in
            self?.exportLoadedMessagesJSON()
        }

        let openDeviceAction = UIAction(
            title: "打开设备",
            image: AppSymbolImage.named("laptopcomputer", pointSize: 18)
        ) { [weak self] _ in
            guard let self else { return }
            self.model.destination = .device(deviceID: deviceID)
            self.configure(for: self.model.destination)
        }

        let infoGroup = UIMenu(options: .displayInline, children: [
            detailsAction,
            copyIDAction,
            exportContextAction,
            exportJSONAction,
            openDeviceAction,
        ])

        let summary = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }
        let isHidden = summary?.archived ?? conv?.session?.isArchived ?? false
        let device = model.devices.first { $0.id == deviceID }
        let canHide = device.map { $0.presence == "online" && model.isDeviceAccessible($0) } ?? true
        let hideAction = UIAction(
            title: isHidden ? "恢复显示" : "隐藏对话",
            image: AppSymbolImage.named(isHidden ? "eye" : "eye.slash", pointSize: 18),
            attributes: canHide ? [] : .disabled
        ) { [weak self] _ in
            self?.toggleHideCurrentSession(deviceID: deviceID, sessionID: sessionID, currentlyHidden: isHidden, wasPinned: isPinned)
        }

        let hideGroup = UIMenu(options: .displayInline, children: [hideAction])
        return [primaryGroup, infoGroup, hideGroup]
    }

    func menuButtonPressed() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        editorController.finishEditing()
        newSessionController.editor.finishEditing()
        onMenuTapped?()
    }
}
