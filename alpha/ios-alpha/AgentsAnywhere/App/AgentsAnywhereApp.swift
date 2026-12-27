import AAAppleNotificationSupport
import AAClientCore
import SwiftUI

@main
struct AgentsAnywhereApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var assembly = AppShellAssembly()

    init() {
        AppFontRegistry.registerBundledFonts()
        DynamicAgentMarkDiskStore.shared.bootstrapSharedRegistry()
    }

    var body: some Scene {
        WindowGroup {
            RootContainerView(
                navigation: assembly.navigation,
                workspace: assembly.workspace,
                appDelegate: appDelegate
            )
            .environment(\.aaKernel, assembly.kernel)
            .environment(assembly.navigation)
            .environment(assembly.workspace)
            .environment(assembly.settings)
            .environment(assembly.conversation)
            .environment(\.aaUpdateChecker, assembly.updateChecker)
            .environment(\.aaTelemetry, assembly.telemetry)
            .environment(\.aaLiveActivity, assembly.liveActivity)
            .preferredColorScheme(assembly.settings.appearance.colorScheme)
            .task {
                appDelegate.attach(assembly: assembly)
                await assembly.bootstrap()
                appDelegate.consumePendingPushDestinationIfReady()
                #if DEBUG
                if let demoMode = ProcessInfo.processInfo.environment["AA_DEBUG_LIVE_ACTIVITY"],
                   !demoMode.isEmpty {
                    _ = assembly.liveActivity.startDemoPreview(mode: demoMode)
                }
                if let pairURI = ProcessInfo.processInfo.environment["AA_DEBUG_LAN_PAIR_URI"],
                   !pairURI.isEmpty,
                   let url = URL(string: pairURI) {
                    assembly.navigation.handleDeepLinkURL(url, workspace: assembly.workspace)
                } else if let lanPreview = ProcessInfo.processInfo.environment["AA_DEBUG_LAN_PREVIEW"],
                          !lanPreview.isEmpty {
                    DebugLaunch.seedDebugLanPreviewData(
                        mode: lanPreview,
                        workspace: assembly.workspace,
                        navigation: assembly.navigation
                    )
                }
                #endif
            }
            .onOpenURL { url in
                assembly.navigation.handleDeepLinkURL(url, workspace: assembly.workspace)
            }
            .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { userActivity in
                if let url = userActivity.webpageURL {
                    assembly.navigation.handleDeepLinkURL(url, workspace: assembly.workspace)
                }
            }
            .onChange(of: assembly.workspace.hasActiveWorkspace) { _, isActive in
                if isActive {
                    appDelegate.consumePendingPushDestinationIfReady()
                } else {
                    appDelegate.clearPendingPushDestination()
                }
            }
            .onChange(of: scenePhase) { _, newPhase in
                assembly.workspace.reportScenePhase(
                    newPhase,
                    liveActivity: assembly.liveActivity,
                    destination: assembly.navigation.destination
                )
            }
        }
    }
}

private struct RootContainerView: View {
    @Bindable var navigation: NavigationStore
    @Bindable var workspace: WorkspaceStore
    let appDelegate: AppDelegate
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Group {
            if !workspace.hasResolvedAuth {
                LaunchSplashView()
            } else if workspace.hasActiveWorkspace {
                signedInWorkspace
            } else {
                SignInView()
                    .sheet(isPresented: $navigation.showingLanConnectSheet) {
                        #if DEBUG
                        let debugSheet = ProcessInfo.processInfo.environment["AA_DEBUG_OPEN_LOGIN_SHEET"]
                        let initialRoute: LanConnectSheet.LanConnectInitialRoute = switch debugSheet {
                        case "lan_manual": .manual
                        case "lan_scan": .scanQR
                        case "lan_confirm": .confirmPreview
                        default: .root
                        }
                        LanConnectSheet(initialRoute: initialRoute)
                            .tint(.primary)
                        #else
                        LanConnectSheet()
                            .tint(.primary)
                        #endif
                    }
            }
        }
        .tint(.primary)
    }

    @ViewBuilder
    private var signedInWorkspace: some View {
        ShellView()
            .sheet(isPresented: $navigation.showingSettings) {
                AccountSettingsSheet(onRequestPushPermission: {
                    appDelegate.requestPushPermissionsAndRegister()
                })
                .tint(.primary)
            }
            .sheet(isPresented: $navigation.showingUpdateSheet) {
                AppUpdateSheet()
                    .tint(.primary)
            }
            .sheet(isPresented: $navigation.showingAddDevice) {
                AddDeviceGuideSheet()
                    .tint(.primary)
            }
            .sheet(item: $navigation.pairingDeviceTarget) { device in
                SASPairingView(device: device)
                    .tint(.primary)
            }
            .sheet(item: $navigation.deviceSettingsTarget) { req in
                DeviceSettingsSheet(request: req)
                    .tint(.primary)
            }
            .sheet(item: $navigation.pendingShareInvite) { invite in
                ShareAcceptSheet(invite: invite)
                    .tint(.primary)
            }
            .alert(
                "保护级别已切换为标准保护",
                isPresented: Binding(
                    get: { navigation.activeNormalModeFallbackDevice(workspace: workspace) != nil },
                    set: { presented in
                        if !presented, let dev = navigation.activeNormalModeFallbackDevice(workspace: workspace) {
                            navigation.dismissNormalModeFallbackPrompt(deviceID: dev.id)
                        }
                    }
                ),
                presenting: navigation.activeNormalModeFallbackDevice(workspace: workspace)
            ) { device in
                Button("保持拦截", role: .cancel) {
                    navigation.dismissNormalModeFallbackPrompt(deviceID: device.id)
                }
                Button("以标准保护重新连接", role: .destructive) {
                    Task { await navigation.confirmNormalModeFallback(deviceID: device.id, workspace: workspace) }
                }
                .disabled(navigation.isConfirmingNormalFallback)
            } message: { device in
                Text("「\(device.name)」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在那台电脑上的操作，更新信任后即可重新连接；如果不是，请取消以继续拦截。")
            }
            .alert(
                "访问权限已移除",
                isPresented: Binding(
                    get: { navigation.revokedRepairPrompt != nil },
                    set: { if !$0 { navigation.revokedRepairPrompt = nil } }
                ),
                presenting: navigation.revokedRepairPrompt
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
            navigation.revokedRepairPrompt = nil
        }
        if let dev = workspace.devices.first(where: { $0.id == prompt.id }),
           dev.presence == "online",
           dev.modeHint == "encrypted" {
            Button("重新配对") {
                navigation.revokedRepairPrompt = nil
                navigation.pairingDeviceTarget = dev
            }
        }
    }

    #if DEBUG
    private func applyDebugSheetPreviews() async {
        let env = ProcessInfo.processInfo.environment
        if let lanPreview = env["AA_DEBUG_LAN_PREVIEW"], !lanPreview.isEmpty {
            DebugLaunch.seedDebugLanPreviewData(mode: lanPreview, workspace: workspace, navigation: navigation)
            if lanPreview == "settings_lan" {
                try? await Task.sleep(for: .milliseconds(450))
                navigation.showingSettings = true
            } else if lanPreview == "settings_direct" {
                try? await Task.sleep(for: .milliseconds(500))
                navigation.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "lan-debug-mac-studio",
                    initialSection: .general
                )
            } else if lanPreview == "settings_relay" {
                try? await Task.sleep(for: .milliseconds(500))
                navigation.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "lan-debug-gpu-box",
                    initialSection: .lanRelay
                )
            } else if lanPreview == "cloud_relay_host_lan_settings" {
                try? await Task.sleep(for: .milliseconds(500))
                navigation.deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: "cloud-debug-mac-studio",
                    initialSection: .lan
                )
            }
        }
        if let sharePreview = env["AA_DEBUG_PREVIEW_SHARE"], !sharePreview.isEmpty {
            try? await Task.sleep(for: .milliseconds(1200))
            navigation.pendingShareInvite = ShareInviteDeepLink(token: "debug_preview_\(sharePreview)")
        }
        guard let preview = env["AA_DEBUG_PREVIEW_E2EE"], !preview.isEmpty else { return }
        try? await Task.sleep(for: .milliseconds(1600))
        if preview == "revoked" {
            let target = workspace.devices.first(where: { $0.modeHint == "encrypted" }) ?? workspace.devices.first
            navigation.revokedRepairPrompt = RevokedRepairPrompt(
                id: target?.id ?? "demo-enc",
                deviceName: target?.name ?? "HUAWEI-MateBook-Pro"
            )
        } else if preview == "downgrade" {
            if let dev = workspace.devices.first(where: { $0.modeHint == "normal" }) ?? workspace.devices.first {
                workspace.debugDowngradedDeviceID = dev.id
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
