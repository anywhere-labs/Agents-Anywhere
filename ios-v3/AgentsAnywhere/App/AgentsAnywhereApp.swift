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
                }
                .onChange(of: scenePhase) { _, newPhase in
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

    var body: some View {
        Group {
            if model.isSignedIn {
                ShellView(model: model)
                    .sheet(isPresented: $model.showingSettings) {
                        AccountSettingsSheet(model: model, onRequestPushPermission: {
                            appDelegate.requestPushPermissionsAndRegister()
                        })
                    }
                    .sheet(isPresented: $model.showingAddDevice) {
                        AddDeviceGuideSheet(model: model)
                    }
                    .sheet(item: $model.pairingDeviceTarget) { device in
                        SASPairingView(model: model, device: device)
                    }
                    .sheet(item: $model.deviceSettingsTarget) { req in
                        DeviceSettingsSheet(model: model, request: req)
                    }
            } else {
                SignInView(model: model)
            }
        }
    }
}
