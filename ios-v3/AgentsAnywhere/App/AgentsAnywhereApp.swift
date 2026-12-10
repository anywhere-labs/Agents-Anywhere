import SwiftUI

@main
struct AgentsAnywhereApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootContainerView(model: model, appDelegate: appDelegate)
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
                ShellRepresentable(model: model)
                    .ignoresSafeArea()
                    .sheet(isPresented: $model.showingSettings) {
                        SettingsView(model: model, onRequestPushPermission: {
                            appDelegate.requestPushPermissionsAndRegister()
                        })
                    }
                    .sheet(isPresented: $model.showingNewConversation) {
                        NewConversationSheet(model: model)
                    }
                    .sheet(item: $model.pairingDeviceTarget) { device in
                        SASPairingView(model: model, device: device)
                    }
            } else {
                SignInView(model: model)
            }
        }
    }
}

private struct ShellRepresentable: UIViewControllerRepresentable {
    let model: AppModel

    func makeUIViewController(context: Context) -> ShellViewController {
        ShellViewController(model: model)
    }

    func updateUIViewController(_ uiViewController: ShellViewController, context: Context) {
        uiViewController.syncDestination()
    }
}
