// Thin UI shell adapter for Cordis-Lite Core `AppKernel.accountLifecycle`.
// All cold-start restore, auth flows, LAN-only mode, sign-out/401 teardown, and account-scoped
// resource binding live in pure Core `AAClientCore/Auth/AccountLifecycleEngine.swift`.

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    func installAccountLifecycleObserver() {
        let weakBox = WeakAppModelBox(self)
        let rootScope = appScope
        let dispatchMain: @Sendable (@escaping @MainActor (AppModel) -> Void) -> Void = { body in
            if Thread.isMainThread {
                MainActor.assumeIsolated { if let m = weakBox.value, !m.appScope.isDisposed { body(m) } }
            } else {
                _ = try? rootScope.launchMainActor { if let m = weakBox.value, !m.appScope.isDisposed { body(m) } }
            }
        }
        _ = kernel.accountLifecycle.watch(scope: rootScope, emitCurrent: true) { s in dispatchMain { $0.applyAccountLifecycleSnapshot(s) } }
        _ = kernel.accountLifecycle.watchEvents(scope: rootScope) { e in dispatchMain { $0.handleAccountLifecycleEvent(e) } }
    }

    func applyAccountLifecycleSnapshot(_ snap: AccountLifecycleEngineSnapshot) {
        guard snap.revision >= accountLifecycleSnapshot.revision else { return }
        accountLifecycleSnapshot = snap
    }

    private func handleAccountLifecycleEvent(_ event: AccountLifecycleEvent) {
        switch event {
        case .enteredSignedIn(_, _, let resources), .enteredLan(_, let resources):
            cache = resources.cache
            subscriptionUsageStore.attachPersistence(resources.subscriptionUsagePersistence)
        case .accountConfigUpdated(let sharedDeviceColors):
            if localSharedDeviceColors != sharedDeviceColors { localSharedDeviceColors = sharedDeviceColors }
        case .enteredSignedOut(let unauthorized):
            if unauthorized { _ = try? appScope.launchMainActor { [weak self] in await self?.liveActivity.handleSignOut() } }
            cache = nil
            remoteSharedDeviceColors = [:]
            revokedRepairPrompt = nil
            normalModeFallbackPromptDeviceID = nil
            dismissedNormalFallbackDeviceIDs = []
            trustRevision &+= 1
            subscriptionUsageStore.clearAll()
            showingSettings = false
            deviceSettingsTarget = nil
            showingLanConnectSheet = false
            destination = .newSession()
        case .toastMessage(let message, let tone):
            showToast(message, tone: tone)
        case .enteredCloudPending, .clearUiOverlays, .webOriginResolved:
            break
        }
    }

    func bootstrap() async {
        startTelemetryIfNeeded()
        startAppUpdateChecksIfNeeded()
        #if DEBUG
        if await DebugLaunch.apply(to: self) {
            await kernel.accountLifecycle.bootstrap(skipRestore: true)
            return
        }
        #endif
        await kernel.accountLifecycle.bootstrap()
        #if DEBUG
        if hasActiveWorkspace { DebugLaunch.applyPostAuthOptions(to: self) }
        #endif
    }

    func signInLocal(serverURL: String, email: String, password: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.signInLocal(serverURL: serverURL, email: email, password: password, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { destination = .newSession() }
    }

    func registerLocal(serverURL: String, email: String, password: String, displayName: String = "", setupToken: String? = nil, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.registerLocal(serverURL: serverURL, email: email, password: password, displayName: displayName, setupToken: setupToken, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { destination = .newSession() }
    }

    func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { destination = .newSession() }
    }

    func completeTokenLogin(serverURL: String, response: AuthTokenResponse, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.completeTokenLogin(serverURL: serverURL, response: response, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { destination = .newSession() }
    }

    func enterSignedInWorkspace() async {
        let decision = await kernel.accountLifecycle.enterSignedInWorkspace()
        if decision.scopeRotated && decision.snapshot.status == .signedIn { destination = .newSession() }
    }

    func signOut() async {
        isDebugLifecyclePreview = false
        await liveActivity.handleSignOut()
        await kernel.accountLifecycle.signOut()
    }

    #if DEBUG
    func applyDebugLifecyclePreview(scopeLabel: String) {
        isDebugLifecyclePreview = true
        kernel.accountLifecycle.applyDebugLifecyclePreview(scopeLabel: scopeLabel)
    }
    #endif
}
