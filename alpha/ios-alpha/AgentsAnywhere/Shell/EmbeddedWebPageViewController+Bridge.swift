// `aa.native/3` bridge binding, incoming message routing, and whitelisted RPC unary/stream proxy.

import AAClientCore
import MeshCall
import UIKit
import WebKit

extension EmbeddedWebPageViewController {
    // MARK: - `aa.native/3` Bridge Dispatch

    private func activeConversationCwd() -> String? {
        if let live = conversationModel?.session?.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !live.isEmpty {
            return live
        }
        if case .conversation(let deviceID, let sessionID) = currentDestination,
           let merged = model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.id == sessionID }),
           !merged.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return merged.cwd
        }
        return nil
    }

    private func activeDeviceID() -> String? {
        switch currentDestination {
        case .conversation(let d, _), .device(let d): return d
        case .newSession(let d, _, _): return d
        case .drive, .orches: return nil
        }
    }

    func bindBridge() {
        webHost.deviceFileLoader = NativeOverlayCoordinator.makeDeviceFileLoader(
            tunnels: model.tunnels,
            cwdProvider: { [weak self] in self?.activeConversationCwd() }
        )

        webHost.onReady = { [weak self] in
            guard let self else { return }
            self.lastSyncedSafeTop = -1
            if case .newSession = self.currentDestination {
                self.webView?.alpha = 1
                self.setWebViewCoveredByNativeCanvas(true)
            } else {
                UIView.animate(withDuration: 0.14) {
                    self.webView?.alpha = 1
                }
            }
            self.pushThemeAndInsets(force: true)
            self.seedWebViewSubscriptionUsageCacheIfNeeded()
            self.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onProcessTerminated = { [weak self] in
            self?.model.recordTelemetryClientError(module: .webview, errorCode: "webview_crash")
            self?.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onMessage = { [weak self] msg in
            self?.handleWebMessage(msg)
        }

        model.onChromePrefsChanged = { [weak self] prefs in
            self?.lastPushedPrefs = prefs
            self?.webHost.send(.chromePrefs(prefs))
        }

        model.onPresentToast = { [weak self] message, tone, actionTitle, onAction in
            self?.overlays.presentToast(message: message, tone: tone, actionTitle: actionTitle, onAction: onAction)
        }
    }

    private func handleWebMessage(_ message: WebToNativeMessage) {
        switch message {
        case .ready:
            break

        case .scrollState(let atBottom, _):
            if conversationModel?.isAtBottom != atBottom {
                conversationModel?.isAtBottom = atBottom
            }

        case .haptic(let kind):
            overlays.triggerHaptic(kind)

        case .copy(let text):
            UIPasteboard.general.string = text
            overlays.triggerHaptic("success")

        case .chromeActions(let title, let subtitle, let actions):
            self.dynamicTitle = title
            self.dynamicSubtitle = subtitle
            self.dynamicActions = actions
            self.updateNavigationBar()

        case .chromeModal(let open):
            self.isChromeModalOpen = open
            self.updateTopScrollEdgeMode()

        case .chromeGestureLock:
            break

        case .aapLoadOlder(_, _, let beforeSeq, let epoch):
            guard let conv = conversationModel else { return }
            Task { await conv.loadOlder(beforeTurnSeq: beforeSeq, requestedEpoch: epoch) }

        case .aapInteract(_, _, let interactionID, let actionID, let input):
            guard let conv = conversationModel else { return }
            Task { await conv.interact(interactionID: interactionID, actionID: actionID, input: input) }

        case .aapOpenSlot(let deviceID, let sessionID, let slotID):
            presentPanelSheet(PanelSheetRequest(
                deviceID: deviceID,
                sessionID: sessionID,
                initialTab: "subagent",
                path: nil,
                slotID: slotID,
                terminalID: nil
            ))

        case .navOpenFile(let deviceID, let path, _):
            let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: activeConversationCwd())
            if NativeOverlayCoordinator.shouldUseQuickLook(path: resolvedPath) {
                overlays.downloadAndPresentQuickLook(deviceID: deviceID, path: resolvedPath)
            } else {
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: "file",
                    path: resolvedPath,
                    slotID: nil,
                    terminalID: nil
                ))
            }

        case .navDownloadFile(let deviceID, let path, let filename):
            let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: activeConversationCwd())
            overlays.downloadAndShareFile(
                deviceID: deviceID,
                path: resolvedPath,
                suggestedFilename: filename
            )

        case .navOpenPanel(let tab, let path, let slotID, let terminalID):
            if let deviceID = activeDeviceID() {
                let resolvedPath = path.map { SidebarTree.resolveDevicePath($0, cwd: activeConversationCwd()) }
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: tab,
                    path: resolvedPath,
                    slotID: slotID,
                    terminalID: terminalID
                ))
            }

        case .navOpenPreview(let urlString):
            model.recordTelemetryFeature(.portPreview)
            overlays.presentSafari(urlString: urlString)

        case .navOpenLink(let urlString):
            overlays.presentSafari(urlString: urlString)

        case .navOpenDrive(let refOrPath):
            if model.isLanOnlyMode {
                overlays.presentToast(message: "云盘需要登录云端账号后使用。", tone: "info")
                return
            }
            model.destination = .drive(path: refOrPath)
            configure(for: model.destination)

        case .navOpenSession(let deviceID, let sessionID):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task { await model.markSessionRead(deviceID: deviceID, sessionID: sessionID) }
            model.destination = .conversation(deviceID: deviceID, sessionID: sessionID)
            configure(for: model.destination)

        case .navOpenNewSession(let deviceID, let agentID, let cwd):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            model.destination = .newSession(deviceID: deviceID, agentID: agentID, cwd: cwd)
            configure(for: model.destination)

        case .navOpenDeviceSettings(let deviceID, let sectionRaw):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            let parsedSection = DeviceSettingsSection.fromBridgeSection(sectionRaw) ?? .general
            model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: parsedSection)

        case .navPairDevice(let deviceID):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let dev = model.devices.first(where: { $0.id == deviceID }) {
                model.pairingDeviceTarget = dev
            }

        case .navExportContext(let deviceID, let sessionID):
            guard case .conversation(let activeDeviceID, let activeSessionID) = model.destination,
                  activeDeviceID == deviceID,
                  activeSessionID == sessionID,
                  presentedViewController == nil
            else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            presentExportContextSheet(deviceID: deviceID, sessionID: sessionID)

        case .navOpenRoute(let kind, let deviceID, let tab, let section, let slug, _):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            switch kind {
            case "device":
                guard let deviceID, !deviceID.isEmpty else { return }
                if let parsedSection = DeviceSettingsSection.fromBridgeSection(section) {
                    model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: parsedSection)
                    return
                }
                if let validTab = AppModel.validatedDeviceTab(tab) {
                    model.pendingDeviceTab = (deviceID: deviceID, tab: validTab)
                }
                model.destination = .device(deviceID: deviceID)
                configure(for: model.destination)
            case "orches":
                model.destination = .orches
                configure(for: model.destination)
            case "settings":
                model.pendingSettingsSection = section
                model.showingSettings = true
            case "help":
                let url = model.helpCenterURL(slug: slug)
                overlays.presentSafari(urlString: url.absoluteString)
            default:
                break
            }

        case .uiConfirm(let reqID, let title, let msg, let confirmLabel, let cancelLabel, let destructive, let anchor):
            overlays.presentConfirm(
                reqID: reqID,
                title: title,
                message: msg,
                confirmLabel: confirmLabel,
                cancelLabel: cancelLabel,
                destructive: destructive,
                anchor: anchor,
                host: webHost
            )

        case .uiMenu(let reqID, let title, let options, let anchor):
            overlays.presentMenu(reqID: reqID, title: title, options: options, anchor: anchor, host: webHost)

        case .uiPrompt(let reqID, let title, let msg, let placeholder, let initialValue, let confirmLabel):
            overlays.presentPrompt(
                reqID: reqID,
                title: title,
                message: msg,
                placeholder: placeholder,
                initialValue: initialValue,
                confirmLabel: confirmLabel,
                host: webHost
            )

        case .uiToast(let message, let tone):
            overlays.presentToast(message: message, tone: tone)

        case .uiImageViewer(let title, let dataBase64, let path, let deviceID):
            let resolvedPath = path.map { SidebarTree.resolveDevicePath($0, cwd: activeConversationCwd()) }
            overlays.presentImageViewer(
                title: title,
                dataBase64: dataBase64,
                deviceID: deviceID ?? activeDeviceID(),
                path: resolvedPath
            )

        case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
            handleRPCUnary(reqID: reqID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamOpen(let streamID, let deviceID, let service, let method, let payload):
            handleRPCStreamOpen(streamID: streamID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamCancel(let streamID):
            activeStreams.removeValue(forKey: streamID)?.cancel()

        case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
            overlays.forwardHTTPRequest(
                reqID: reqID,
                method: method,
                path: path,
                headers: headers,
                bodyBase64: bodyBase64,
                host: webHost
            )

        case .termRaw(let type, let raw):
            terminalBridge.handle(
                type: type,
                raw: raw,
                defaultDeviceID: activeDeviceID(),
                tunnels: model.tunnels,
                send: { [weak self] msg in self?.webHost.send(msg) }
            )

        case .unknown:
            break
        }
    }

    // MARK: - Whitelisted Transport Proxy (`rpc.*`)

    private func handleRPCUnary(reqID: String, deviceID: String, service: String, method: String, payload: JSONValue) {
        Task { [weak self] in
            guard let self else { return }
            do {
                let result = try await model.tunnels.invokeWhitelistedUnary(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
                syncSubscriptionUsageStoreFromBridgeRPC(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload,
                    result: result
                )
                if service == "aa.v3.Device" && method == "lan_set_peer_relay" {
                    Task { @MainActor in
                        await self.model.refreshCloudRelayedPeers(hostDeviceID: deviceID)
                    }
                }
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: result, errorCode: nil, errorMessage: nil))
            } catch {
                let mapped = BridgeErrorMapper.wireError(for: error)
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: mapped.code, errorMessage: mapped.message))
            }
        }
    }

    private func seedWebViewSubscriptionUsageCacheIfNeeded() {
        guard let webView,
              let seedJSON = model.subscriptionUsageStore.webLocalStorageSeedJSON()
        else { return }
        webView.callAsyncJavaScript(
            "try { if (p && !window.localStorage.getItem('aa-v3.subscription-usage-cache')) { window.localStorage.setItem('aa-v3.subscription-usage-cache', p); } } catch (_) {}",
            arguments: ["p": seedJSON],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func syncSubscriptionUsageStoreFromBridgeRPC(
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue,
        result: JSONValue
    ) {
        guard service == "aa.v3.Agents" else { return }
        if method == "subscription_usage",
           let agentID = payload["agent_id"]?.stringValue,
           let data = try? result.jsonData(),
           let decoded = try? JSONDecoder().decode(SubscriptionUsageResponse.self, from: data) {
            model.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: decoded.supported)
            model.subscriptionUsageStore.ingestExternalResponse(
                deviceID: deviceID,
                agentID: agentID,
                response: decoded
            )
        } else if (method == "switch_provider" || method == "apply_agent_config" || method == "restore_agent_config" || method == "sign_out"),
                  let agentID = payload["agent_id"]?.stringValue {
            model.subscriptionUsageStore.invalidate(deviceID: deviceID, agentID: agentID)
        }
    }

    private func handleRPCStreamOpen(streamID: String, deviceID: String, service: String, method: String, payload: JSONValue) {
        activeStreams.removeValue(forKey: streamID)?.cancel()
        activeStreams[streamID] = Task { [weak self] in
            guard let self else { return }
            do {
                let stream = try await model.tunnels.openWhitelistedServerStream(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
                for try await item in stream {
                    if Task.isCancelled { break }
                    webHost.send(.rpcStreamFrame(streamID: streamID, item: item))
                }
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: nil, errorMessage: nil))
            } catch {
                let classified = await model.tunnels.classifyStreamError(deviceID: deviceID, error: error)
                let mapped = BridgeErrorMapper.wireError(for: classified)
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message))
            }
            activeStreams.removeValue(forKey: streamID)
        }
    }
}
