import AAClientCore
import SwiftUI

@main
struct AgentsAnywhereApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel()

    init() {
        AppFontRegistry.registerBundledFonts()
    }

    var body: some Scene {
        WindowGroup {
            RootContainerView(model: model, appDelegate: appDelegate)
                .preferredColorScheme(model.appearance.colorScheme)
                .task {
                    appDelegate.appModel = model
                    await model.bootstrap()
                    if model.isSignedIn && model.pushEnabledByUser {
                        #if DEBUG
                        let skipPush = DebugLaunch.shouldSkipPushPrompt
                        #else
                        let skipPush = false
                        #endif
                        if !skipPush {
                            appDelegate.requestPushPermissionsAndRegister()
                        }
                    }
                    #if DEBUG
                    if let demoMode = ProcessInfo.processInfo.environment["AA_DEBUG_LIVE_ACTIVITY"],
                       !demoMode.isEmpty {
                        _ = model.liveActivity.startDemoPreview(mode: demoMode)
                    }
                    if let pairURI = ProcessInfo.processInfo.environment["AA_DEBUG_LAN_PAIR_URI"],
                       !pairURI.isEmpty,
                       let url = URL(string: pairURI) {
                        model.handleDeepLinkURL(url)
                    } else if let lanPreview = ProcessInfo.processInfo.environment["AA_DEBUG_LAN_PREVIEW"],
                              !lanPreview.isEmpty {
                        model.isLanWorkbenchActive = true
                        model.devicesLoaded = true
                        model.seedDebugLanPreviewData(mode: lanPreview)
                    }
                    #endif
                }
                .onOpenURL { url in
                    model.handleDeepLinkURL(url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { userActivity in
                    if let url = userActivity.webpageURL {
                        model.handleDeepLinkURL(url)
                    }
                }
                .onChange(of: scenePhase) { _, newPhase in
                    model.liveActivity.setAppForeground(newPhase == .active, destination: model.destination)
                    if newPhase == .active {
                        Task { await model.handleForegroundWake() }
                    } else if newPhase == .background {
                        model.handleDidEnterBackground()
                    }
                }
        }
    }
}

private struct RootContainerView: View {
    @Bindable var model: AppModel
    let appDelegate: AppDelegate
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Group {
            if !model.hasResolvedAuth {
                LaunchSplashView()
            } else if model.hasActiveWorkspace {
                signedInWorkspace
            } else {
                SignInView(model: model)
                    .sheet(isPresented: $model.showingLanConnectSheet) {
                        #if DEBUG
                        let debugSheet = ProcessInfo.processInfo.environment["AA_DEBUG_OPEN_LOGIN_SHEET"]
                        let initialRoute: LanConnectSheet.LanConnectInitialRoute = switch debugSheet {
                        case "lan_manual": .manual
                        case "lan_scan": .scanQR
                        case "lan_confirm": .confirmPreview
                        default: .root
                        }
                        LanConnectSheet(
                            model: model,
                            initialRoute: initialRoute
                        )
                        .tint(.primary)
                        #else
                        LanConnectSheet(model: model)
                            .tint(.primary)
                        #endif
                    }
            }
        }
        .tint(.primary)
        .onChange(of: colorScheme) { _, _ in
            model.syncPictureInPicture()
        }
    }

    @ViewBuilder
    private var signedInWorkspace: some View {
        ShellView(model: model)
            .sheet(isPresented: $model.showingSettings) {
                AccountSettingsSheet(model: model, onRequestPushPermission: {
                    appDelegate.requestPushPermissionsAndRegister()
                })
                .tint(.primary)
            }
            .sheet(isPresented: $model.showingUpdateSheet) {
                AppUpdateSheet(model: model)
                    .tint(.primary)
            }
            .sheet(isPresented: $model.showingAddDevice) {
                AddDeviceGuideSheet(model: model)
                    .tint(.primary)
            }
            .sheet(item: $model.pairingDeviceTarget) { device in
                SASPairingView(model: model, device: device)
                    .tint(.primary)
            }
            .sheet(item: $model.deviceSettingsTarget) { req in
                DeviceSettingsSheet(model: model, request: req)
                    .tint(.primary)
            }
            .sheet(item: $model.pendingShareInvite) { invite in
                ShareAcceptSheet(model: model, invite: invite)
                    .tint(.primary)
            }
            .alert(
                "保护级别已切换为标准保护",
                isPresented: Binding(
                    get: { model.activeNormalModeFallbackDevice != nil },
                    set: { presented in
                        if !presented, let dev = model.activeNormalModeFallbackDevice {
                            model.dismissNormalModeFallbackPrompt(deviceID: dev.id)
                        }
                    }
                ),
                presenting: model.activeNormalModeFallbackDevice
            ) { device in
                Button("保持拦截", role: .cancel) {
                    model.dismissNormalModeFallbackPrompt(deviceID: device.id)
                }
                Button("以标准保护重新连接", role: .destructive) {
                    Task { await model.confirmNormalModeFallback(deviceID: device.id) }
                }
                .disabled(model.isConfirmingNormalFallback)
            } message: { device in
                Text("「\(device.name)」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在那台电脑上的操作，更新信任后即可重新连接；如果不是，请取消以继续拦截。")
            }
            .alert(
                "访问权限已移除",
                isPresented: Binding(
                    get: { model.revokedRepairPrompt != nil },
                    set: { if !$0 { model.revokedRepairPrompt = nil } }
                ),
                presenting: model.revokedRepairPrompt
            ) { prompt in
                revokedAlertButtons(for: prompt)
            } message: { prompt in
                Text("「\(prompt.deviceName)」已移除本端访问权限，请重新配对后再连接。")
            }
            #if DEBUG
            .task {
                await applyDebugSheetPreviews()
            }
            #endif
    }

    @ViewBuilder
    private func revokedAlertButtons(for prompt: RevokedRepairPrompt) -> some View {
        Button("知道了", role: .cancel) {
            model.revokedRepairPrompt = nil
        }
        if let dev = model.devices.first(where: { $0.id == prompt.id }),
           dev.presence == "online",
           dev.modeHint == "encrypted" {
            Button("重新配对") {
                model.revokedRepairPrompt = nil
                model.pairingDeviceTarget = dev
            }
        }
    }

    #if DEBUG
    private func applyDebugSheetPreviews() async {
        let env = ProcessInfo.processInfo.environment
        if let lanPreview = env["AA_DEBUG_LAN_PREVIEW"], !lanPreview.isEmpty {
            model.seedDebugLanPreviewData(mode: lanPreview)
            if lanPreview == "settings_lan" {
                try? await Task.sleep(for: .milliseconds(450))
                model.showingSettings = true
            } else if lanPreview == "settings_direct" {
                try? await Task.sleep(for: .milliseconds(500))
                model.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "lan-debug-mac-studio",
                    initialSection: .general
                )
            } else if lanPreview == "settings_relay" {
                try? await Task.sleep(for: .milliseconds(500))
                model.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "lan-debug-gpu-box",
                    initialSection: .lanRelay
                )
            } else if lanPreview == "cloud_relay_host_lan_settings" {
                try? await Task.sleep(for: .milliseconds(500))
                model.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "cloud-debug-mac-studio",
                    initialSection: .lan
                )
            }
        }
        if let sharePreview = env["AA_DEBUG_PREVIEW_SHARE"], !sharePreview.isEmpty {
            try? await Task.sleep(for: .milliseconds(1200))
            model.pendingShareInvite = ShareInviteDeepLink(token: "debug_preview_\(sharePreview)")
        }
        guard let preview = env["AA_DEBUG_PREVIEW_E2EE"], !preview.isEmpty else { return }
        try? await Task.sleep(for: .milliseconds(1600))
        if preview == "revoked" {
            let target = model.devices.first(where: { $0.modeHint == "encrypted" }) ?? model.devices.first
            model.revokedRepairPrompt = RevokedRepairPrompt(
                id: target?.id ?? "demo-enc",
                deviceName: target?.name ?? "HUAWEI-MateBook-Pro"
            )
        } else if preview == "downgrade" {
            if let dev = model.devices.first(where: { $0.modeHint == "normal" }) ?? model.devices.first {
                model.debugDowngradedDeviceID = dev.id
            }
        }
    }
    #endif
}

private struct LaunchSplashView: View {
    var body: some View {
        ZStack {
            Color("LaunchBackground")

            Image("LaunchWordmark")
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Agents Anywhere")
    }
}
