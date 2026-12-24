// Conversation chrome lifecycle, reactive device/session observation, recovery banners, terminal keys & send flow.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

extension EmbeddedWebPageViewController {
    // MARK: - AppModel Observation & Route Synchronization

    func encodedDevicesJSON() -> JSONValue? {
        model.devicesJsonForBridge()
    }

    func pairedDeviceIDsForBridge() -> [String] {
        model.devices.filter { model.isDevicePaired($0.id) }.map(\.id)
    }

    func observeAppModelDevices() {
        withObservationTracking {
            _ = model.devices
            _ = model.devicesLoaded
            _ = model.chatFontSize
            _ = model.trustRevision
            _ = model.lanRevision
        } onChange: { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.syncActiveDeviceRouteIfNeeded()
                self.syncActiveConversationTrustChangeIfNeeded()
                self.updateDeviceRecoveryBanner()
                self.updateNavigationBar()
                self.pushThemeAndInsets()
                self.observeAppModelDevices()
            }
        }
    }

    private func syncActiveConversationTrustChangeIfNeeded() {
        guard model.trustRevision != lastConversationTrustRevision else { return }
        lastConversationTrustRevision = model.trustRevision
        guard case .conversation(let deviceID, _) = currentDestination,
              let conv = conversationModel,
              let dev = model.devices.first(where: { $0.id == deviceID }),
              model.isDeviceAccessible(dev)
        else { return }
        // User just confirmed standard-mode fallback or completed re-pairing while viewing a conversation:
        // immediately clear stale error and reconnect the conversation watch stream.
        conv.errorBanner = nil
        conv.reconnectIfNeeded(force: true)
    }

    private func syncActiveDeviceRouteIfNeeded() {
        switch currentDestination {
        case .conversation(let deviceID, let sessionID):
            let device = model.devices.first(where: { $0.id == deviceID })
            let routeKey = "\(deviceID):\(sessionID)"
            let isShared: Bool? = device?.isShared
            let ownerName: String? = isShared == true ? device?.ownerDisplayName : nil
            guard routeKey != lastSyncedChatRouteKey
                || isShared != lastSyncedChatRouteIsShared
                || ownerName != lastSyncedChatRouteOwnerName
            else { return }
            lastSyncedChatRouteKey = routeKey
            lastSyncedChatRouteIsShared = isShared
            lastSyncedChatRouteOwnerName = ownerName
            let isEncrypted = device?.modeHint == "encrypted"
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "chat",
                deviceID: deviceID,
                sessionID: sessionID,
                encrypted: isEncrypted,
                paired: isEncrypted ? model.isDevicePaired(deviceID) : nil,
                me: model.currentUser?.label,
                userID: model.currentUser?.id,
                isShared: isShared,
                sharedOwnerName: ownerName
            )))
            return
        case .device(let deviceID):
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            let paired: Bool? = isEncrypted ? model.isDevicePaired(deviceID) : nil
            let trustRev = model.trustRevision
            let lanRev = model.lanRevision
            guard device != lastSyncedDeviceRouteRecord
                || paired != lastSyncedDeviceRoutePaired
                || trustRev != lastSyncedDeviceRouteTrustRevision
                || lanRev != lastSyncedDeviceRouteLanRevision
            else { return }
            lastSyncedDeviceRouteRecord = device
            lastSyncedDeviceRoutePaired = paired
            lastSyncedDeviceRouteTrustRevision = trustRev
            lastSyncedDeviceRouteLanRevision = lanRev
            let requestedTab: String?
            if let pending = model.pendingDeviceTab, pending.deviceID == deviceID {
                requestedTab = pending.tab
                model.pendingDeviceTab = nil
            } else {
                requestedTab = nil
            }
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "device",
                deviceID: deviceID,
                tab: requestedTab,
                encrypted: isEncrypted,
                paired: paired,
                userID: model.currentUser?.id,
                devices: encodedDevicesJSON()
            )))
        case .orches:
            let devicesSnapshot = model.devices
            let trustRev = model.trustRevision
            let lanRev = model.lanRevision
            guard devicesSnapshot != lastSyncedOrchesDevices
                || trustRev != lastSyncedOrchesTrustRevision
                || lanRev != lastSyncedOrchesLanRevision
            else { return }
            lastSyncedOrchesDevices = devicesSnapshot
            lastSyncedOrchesTrustRevision = trustRev
            lastSyncedOrchesLanRevision = lanRev
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "orches",
                userID: model.currentUser?.id,
                devices: encodedDevicesJSON(),
                pairedDeviceIDs: pairedDeviceIDsForBridge()
            )))
        default:
            return
        }
    }

    // MARK: - Device Terminal Extra Keys Bar

    var showsDeviceTerminalExtraKeys: Bool {
        if case .device = currentDestination {
            return terminalBridge.hasActiveTerminals
        }
        return false
    }

    func updateDeviceTerminalExtraKeys() {
        let show = showsDeviceTerminalExtraKeys
        if show && deviceExtraKeysHost == nil {
            let bar = TerminalExtraKeysBar(
                ctrlLatched: Binding(
                    get: { [weak self] in self?.deviceCtrlLatched ?? false },
                    set: { [weak self] in self?.deviceCtrlLatched = $0 }
                ),
                onKey: { [weak self] key, ctrl in
                    self?.webHost.send(.termKey(key: key, ctrl: ctrl, alt: false, shift: false))
                }
            )
            let host = UIHostingController(rootView: bar)
            host.view.backgroundColor = .clear
            host.view.translatesAutoresizingMaskIntoConstraints = false
            addChild(host)
            view.addSubview(host.view)
            NSLayoutConstraint.activate([
                host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                host.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            ])
            host.didMove(toParent: self)
            deviceExtraKeysHost = host
        }
        deviceExtraKeysHost?.view.isHidden = !show
        if let hostView = deviceExtraKeysHost?.view {
            view.bringSubviewToFront(hostView)
        }
        pushThemeAndInsets()
    }

    // MARK: - Conversation Native Chrome Mount / Teardown

    func mountConversationChrome(deviceID: String, sessionID: String) {
        teardownConversationChrome()
        conversationPresentation.showsModelSheet = false

        let conv = ConversationModel(deviceID: deviceID, sessionID: sessionID, appModel: model, webHost: webHost)
        conv.onSessionTitleChanged = { [weak self] _ in
            self?.updateNavigationBar()
        }
        conv.onNotice = { [weak self] message, tone in
            self?.overlays.presentToast(message: message, tone: tone)
        }
        conv.onOpenContinuedSession = { [weak self] newSessionID in
            guard let self else { return }
            self.model.destination = .conversation(deviceID: deviceID, sessionID: newSessionID)
            self.configure(for: self.model.destination)
        }
        conv.onLiveActivityRelevantChange = { [weak self] in
            self?.model.syncLiveActivity()
        }
        self.conversationModel = conv
        self.model.observedConversation = conv

        let fallbackAgentID = model.mergedSessions.first {
            $0.deviceID == deviceID && $0.sessionID == sessionID
        }?.agent ?? ""
        let overlay = ConversationChromeOverlay(
            conversation: conv,
            appModel: model,
            presentation: conversationPresentation,
            webHost: webHost,
            editor: editorController,
            fallbackAgentID: fallbackAgentID,
            onSend: { [weak self] delivery in
                self?.triggerSend(delivery: delivery)
            },
            onStop: { [weak conv] in
                guard let conv else { return }
                Task { await conv.interrupt() }
            },
            onScrollToBottom: { [weak self] in
                guard let self else { return }
                // Halt any residual upward fling deceleration so smooth scroll-to-bottom starts cleanly from rest.
                if let sv = self.webView?.scrollView, sv.isDecelerating || sv.isDragging {
                    sv.setContentOffset(sv.contentOffset, animated: false)
                }
                self.webHost.scrollToBottom(forSend: false)
            },
            onOpenURL: { [weak self] url in
                self?.overlays.presentSafari(urlString: url.absoluteString)
            },
            onOpenSlot: { [weak self] slotID in
                self?.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: "subagent",
                    path: nil,
                    slotID: slotID,
                    terminalID: nil
                ))
            },
            onRegionsChanged: { [weak self] regions, metrics in
                guard let self else { return }
                if self.chromeLayer.regions != regions {
                    self.chromeLayer.regions = regions
                }
                if self.bottomBarMetrics != metrics {
                    self.bottomBarMetrics = metrics
                    self.observeBottomBarBaselinesIfNeeded()
                    if !self.isKeyboardAnimating {
                        self.scheduleCoalescedBarInsetSync()
                    }
                }
            }
        )

        let host = UIHostingController(rootView: overlay)
        host.safeAreaRegions = []
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        chromeLayer.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: chromeLayer.topAnchor),
            host.view.leadingAnchor.constraint(equalTo: chromeLayer.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: chromeLayer.trailingAnchor),
            host.view.bottomAnchor.constraint(equalTo: chromeLayer.bottomAnchor),
        ])
        host.didMove(toParent: self)
        chromeHosting = host
        chromeLayer.isHidden = false
        view.bringSubviewToFront(chromeLayer)

        teardownDeviceRecoveryBanner()
        let bannerOverlay = ConversationBannerOverlay(
            conversation: conv,
            appModel: model,
            onRegionsChanged: { [weak self] regions in
                guard let self else { return }
                if self.bannerLayer.regions != regions {
                    self.bannerLayer.regions = regions
                }
            }
        )
        let bannerHost = UIHostingController(rootView: bannerOverlay)
        bannerHost.safeAreaRegions = []
        bannerHost.sizingOptions = [.intrinsicContentSize]
        bannerHost.view.backgroundColor = .clear
        bannerHost.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(bannerHost)
        bannerLayer.addSubview(bannerHost.view)
        NSLayoutConstraint.activate([
            bannerHost.view.topAnchor.constraint(equalTo: bannerLayer.topAnchor),
            bannerHost.view.leadingAnchor.constraint(equalTo: bannerLayer.leadingAnchor),
            bannerHost.view.trailingAnchor.constraint(equalTo: bannerLayer.trailingAnchor),
            bannerHost.view.bottomAnchor.constraint(equalTo: bannerLayer.bottomAnchor),
        ])
        bannerHost.didMove(toParent: self)
        bannerHosting = bannerHost
        bannerLayer.isHidden = false
        view.bringSubviewToFront(bannerLayer)

        conv.start()
        observeConversationChanges(conv)

        #if DEBUG
        if !didPresentDebugPanel, let tab = ProcessInfo.processInfo.environment["AA_DEBUG_OPEN_PANEL"], !tab.isEmpty {
            didPresentDebugPanel = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self else { return }
                self.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: tab == "1" ? "files" : tab,
                    path: nil,
                    slotID: nil,
                    terminalID: nil
                ))
            }
        }
        #endif
    }

    private func observeConversationChanges(_ conv: ConversationModel) {
        let lastEpoch = model.connectivityEpoch
        withObservationTracking {
            _ = conv.session?.title
            _ = conv.session?.status
            _ = conv.session?.agent.id
            _ = conv.session?.selections
            _ = conv.interactions.count
            _ = conv.errorBanner
            _ = model.connectivityEpoch
            _ = model.mergedSessions
        } onChange: { [weak self, weak conv] in
            DispatchQueue.main.async {
                guard let self, let conv, self.conversationModel === conv else { return }
                if self.model.connectivityEpoch != lastEpoch {
                    conv.reconnectIfNeeded()
                }
                self.updateNavigationBar()
                self.observeConversationChanges(conv)
            }
        }
    }

    func teardownDeviceRecoveryBanner() {
        if let host = deviceRecoveryBannerHosting {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
            deviceRecoveryBannerHosting = nil
        }
        deviceRecoveryBannerDeviceID = nil
        if bannerHosting == nil {
            bannerLayer.regions = []
            bannerLayer.isHidden = true
        }
    }

    func updateDeviceRecoveryBanner() {
        guard case .device(let deviceID) = currentDestination,
              let dev = model.devices.first(where: { $0.id == deviceID }),
              (model.isLanDevice(dev.id)
                || model.isDeviceDowngraded(dev)
                || (dev.modeHint == "encrypted" && !model.isDevicePaired(dev.id)))
        else {
            teardownDeviceRecoveryBanner()
            return
        }
        if deviceRecoveryBannerHosting != nil && deviceRecoveryBannerDeviceID == deviceID {
            bannerLayer.isHidden = false
            view.bringSubviewToFront(bannerLayer)
            return
        }
        teardownDeviceRecoveryBanner()
        let overlay = DeviceRecoveryBannerOverlay(
            appModel: model,
            deviceID: deviceID,
            onRegionsChanged: { [weak self] regions in
                guard let self else { return }
                if self.bannerLayer.regions != regions {
                    self.bannerLayer.regions = regions
                    self.scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
                }
            }
        )
        let host = UIHostingController(rootView: overlay)
        host.safeAreaRegions = []
        host.sizingOptions = [.intrinsicContentSize]
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        bannerLayer.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: bannerLayer.topAnchor),
            host.view.leadingAnchor.constraint(equalTo: bannerLayer.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: bannerLayer.trailingAnchor),
            host.view.bottomAnchor.constraint(equalTo: bannerLayer.bottomAnchor),
        ])
        host.didMove(toParent: self)
        deviceRecoveryBannerHosting = host
        deviceRecoveryBannerDeviceID = deviceID
        bannerLayer.isHidden = false
        view.bringSubviewToFront(bannerLayer)
        scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
    }

    func teardownConversationChrome() {
        if model.observedConversation === conversationModel {
            model.observedConversation = nil
        }
        conversationModel?.stopWatching()
        conversationModel = nil
        if let host = chromeHosting {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
            chromeHosting = nil
        }
        chromeLayer.regions = []
        chromeLayer.isHidden = true
        if let bannerHost = bannerHosting {
            bannerHost.willMove(toParent: nil)
            bannerHost.view.removeFromSuperview()
            bannerHost.removeFromParent()
            bannerHosting = nil
        }
        if deviceRecoveryBannerHosting == nil {
            bannerLayer.regions = []
            bannerLayer.isHidden = true
        }
        bottomBarMetrics = nil
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil
        currentKeyboardOverlap = 0
        isKeyboardAnimating = false
        pendingSendCollapseForecast = false
        webHost.resetDynamicBottomInset()
    }

    private func triggerSend(delivery: String) {
        guard let conv = conversationModel, conv.draft.canAttemptSend else { return }
        Task { [weak self, weak conv] in
            guard let self, let conv else { return }
            let pendingAttachments = conv.draft.attachments
            let keyboardWasVisible = self.currentKeyboardOverlap > 0.5 || self.isKeyboardAnimating
            self.pendingSendCollapseForecast = true
            self.webHost.beginSendFollowToBottom(durationSeconds: 2.2)
            guard let committed = await self.editorController.committedSegmentsForSend() else {
                self.pendingSendCollapseForecast = false
                self.webHost.cancelSendFollowToBottom()
                return
            }
            self.pendingSendCollapseForecast = false
            guard ComposerMentions.hasComposerContent(committed) || !pendingAttachments.isEmpty else {
                self.webHost.cancelSendFollowToBottom()
                return
            }

            // Optimistically clear draft & textView right on frame 0 so the composer collapses smoothly
            // into its 1-row resting pill IN LOCKSTEP with the falling keyboard instead of waiting for RPC.
            // (`conv.send` restores the exact draft automatically if upload or RPC fails.)
            conv.draft.clear()
            self.editorController.clearEditorTextImmediately()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()

            if !keyboardWasVisible && !self.isKeyboardAnimating {
                self.barInsetSyncTask?.cancel()
                self.barInsetSyncTask = nil
                let targetDynamic = self.computeConversationDynamicBottomInset(
                    keyboardOverlap: self.currentKeyboardOverlap,
                    expectExpandedComposer: false
                )
                let directSmooth = self.webHost.isWithinDirectSmoothScrollRange
                if directSmooth {
                    self.webHost.applyDynamicBottomInset(
                        targetDynamic,
                        duration: 0.25,
                        curveOptions: .curveEaseOut,
                        allowOffsetFollow: true,
                        forceScrollToBottom: true,
                        onSettled: { [weak self] in
                            self?.webHost.handoffSendFollowToJSIfActive()
                        }
                    )
                } else {
                    self.webHost.applyDynamicBottomInset(
                        targetDynamic,
                        duration: 0.25,
                        curveOptions: .curveEaseOut,
                        allowOffsetFollow: true,
                        forceScrollToBottom: false
                    )
                    self.webHost.scrollToBottom(forSend: true)
                }
            } else if !self.webHost.isWithinDirectSmoothScrollRange {
                self.webHost.scrollToBottom(forSend: true)
            }

            let succeeded = await conv.send(
                committedSegments: committed,
                preclearedAttachments: pendingAttachments,
                delivery: delivery
            )
            if succeeded {
                self.webHost.extendSendFollowToBottomIfActive(durationSeconds: 1.6)
            } else {
                self.webHost.cancelSendFollowToBottom()
            }
        }
    }
}
