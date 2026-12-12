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
                    #endif
                }
                .onOpenURL { url in
                    model.handleDeepLinkURL(url)
                }
                .onChange(of: scenePhase) { _, newPhase in
                    model.liveActivity.setAppForeground(newPhase == .active, destination: model.destination)
                    if newPhase == .active {
                        Task { await model.handleForegroundWake() }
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
            } else if model.isSignedIn {
                ShellView(model: model)
                    .sheet(isPresented: $model.showingSettings) {
                        AccountSettingsSheet(model: model, onRequestPushPermission: {
                            appDelegate.requestPushPermissionsAndRegister()
                        })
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
            } else {
                SignInView(model: model)
            }
        }
        .tint(.primary)
    }
}

private struct LaunchSplashView: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            AppTheme.appBackground(colorScheme)

            AAWordmark(fontSize: AAWordmark.brandFontSize)
                .foregroundStyle(AppTheme.primaryText(colorScheme))
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Agents Anywhere")
    }
}
