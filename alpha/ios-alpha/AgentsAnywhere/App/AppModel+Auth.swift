// Authentication, account lifecycle, network & foreground recovery, URL resolution, and deep links.

import AAClientCore
import Foundation
import Network
import UIKit
import UserNotifications

@MainActor
extension AppModel {
    // MARK: - Help Center, Avatar & Route Validation

    /// Resolved Web Help Center URL (`/help`) for the connected backend (falls back to official cloud when signed out).
    var helpCenterURL: URL {
        HelpURLResolver.resolveHelpURL(webOrigin: serverWebOrigin, serverURL: serverURLText)
    }

    /// Resolves a Help Center URL with an optional validated kebab-case slug (e.g. `orches`, `agents/codex`).
    func helpCenterURL(slug: String?) -> URL {
        guard let slug = Self.validatedHelpSlug(slug) else {
            return helpCenterURL
        }
        return HelpURLResolver.resolveHelpURL(webOrigin: serverWebOrigin, serverURL: serverURLText, path: "/help/\(slug)")
    }

    static func validatedHelpSlug(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        for part in parts {
            guard !part.isEmpty, part.count <= 64,
                  let first = part.first, (first.isASCII && (first.isLowercase || first.isNumber)),
                  part.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") })
            else { return nil }
        }
        return parts.map(String.init).joined(separator: "/")
    }

    static func validatedDeviceTab(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "overview", "conversations", "terminals", "files", "previews", "logs":
            return key
        case "sessions":
            return "conversations"
        default:
            return nil
        }
    }

    /// Resolves `currentUser.avatarURL` (supporting both absolute OIDC avatar URLs and server-relative paths).
    var currentUserAvatarURL: URL? {
        guard let raw = currentUser?.avatarURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        if let direct = URL(string: raw), direct.scheme != nil {
            return direct
        }
        if let base = URL(string: serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)) {
            return URL(string: raw, relativeTo: base)?.absoluteURL
        }
        return nil
    }

    // MARK: - Network Monitor & Bootstrap

    func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.map { "\($0.type)" }.sorted().joined(separator: ",")
            let signature = "\(path.status == .satisfied ? "up" : "down"):\(interfaces)"
            Task { @MainActor [weak self] in
                guard let self else { return }
                let previous = self.lastNetworkSignature
                self.lastNetworkSignature = signature
                guard self.hasActiveWorkspace, path.status == .satisfied, let previous, previous != signature else {
                    return
                }
                self.reconnectDebounceTask?.cancel()
                self.reconnectDebounceTask = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    guard !Task.isCancelled, let self else { return }
                    await self.handleConnectivityRestored()
                }
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

    func bootstrap() async {
        defer { hasResolvedAuth = true }
        startTelemetryIfNeeded()
        startAppUpdateChecksIfNeeded()
        #if DEBUG
        if await DebugLaunch.apply(to: self) {
            return
        }
        #endif
        let signedIn = await auth.isSignedIn
        self.currentUser = await auth.user
        if let url = await auth.serverURL {
            self.serverURLText = url.absoluteString
        }
        self.isSignedIn = signedIn
        if signedIn {
            self.isLanWorkbenchActive = false
            self.hasResolvedAuth = true
            await tunnels.setClientUserName(currentUser?.displayName)
            await startConnectedSession()
            #if DEBUG
            DebugLaunch.applyPostAuthOptions(to: self)
            #endif
        } else if isLanWorkbenchActive {
            await hydratePersistedLanDevices()
            if lanDirectDevices.isEmpty {
                self.isLanWorkbenchActive = false
                self.hasResolvedAuth = true
            } else {
                self.hasResolvedAuth = true
                await startLanOnlySession()
                #if DEBUG
                DebugLaunch.applyPostAuthOptions(to: self)
                #endif
            }
        } else {
            self.hasResolvedAuth = true
        }
    }

    // MARK: - Sign-In, Registration, OAuth & Token Login

    func signInLocal(
        serverURL: String,
        email: String,
        password: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.signInLocal(serverURL: serverURL, email: email, password: password)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.registerLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeOAuth(
        serverURL: String,
        code: String,
        redirectURI: String,
        state: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeTokenLogin(
        serverURL: String,
        response: AuthTokenResponse,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.completeTokenLogin(serverURL: serverURL, response: response)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    /// Transitions from the pre-sign-in `AuthResultView` ("登录成功") into the live signed-in workspace shell.
    func enterSignedInWorkspace() async {
        guard currentUser != nil else { return }
        if !isSignedIn {
            isSignedIn = true
            destination = .newSession()
            await startConnectedSession()
        }
    }

    private func finalizeAuthenticatedLogin(
        serverURL: String,
        webOrigin: String? = nil,
        user: UserView,
        activateImmediately: Bool
    ) async throws {
        UserDefaults.standard.set(serverURL, forKey: "aa.v3.serverURL")
        self.serverURLText = serverURL
        let trimmedWebOrigin = webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedWebOrigin, !trimmedWebOrigin.isEmpty {
            UserDefaults.standard.set(trimmedWebOrigin, forKey: "aa.v3.webOrigin")
            self.serverWebOrigin = trimmedWebOrigin
        } else {
            UserDefaults.standard.removeObject(forKey: "aa.v3.webOrigin")
            self.serverWebOrigin = nil
        }
        self.currentUser = user
        self.authSessionEpoch &+= 1
        await tunnels.setClientUserName(user.displayName)
        if activateImmediately {
            self.isSignedIn = true
            self.destination = .newSession()
            await startConnectedSession()
        }
    }

    // MARK: - Mobile QR Login Flow

    func requestMobileQRLogin(payload: MobileLoginPayload) async throws -> String {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
        let cid = try await auth.clientID()
        let resp = try await client.requestMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            deviceName: UIDevice.current.name,
            clientID: cid,
            platform: "ios"
        )
        return resp.requestSecret
    }

    func pollMobileQRLoginStatus(
        payload: MobileLoginPayload,
        requestSecret: String
    ) async throws -> MobileLoginStatusResponse {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
        return try await client.mobileLoginStatus(loginToken: payload.loginToken, requestSecret: requestSecret)
    }

    func exchangeMobileQRLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Bool = false
    ) async throws {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
        let tokens = try await client.exchangeMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            requestSecret: requestSecret
        )
        try await completeTokenLogin(
            serverURL: client.baseURL.absoluteString,
            response: tokens,
            webOrigin: payload.webOrigin,
            activateImmediately: activateImmediately
        )
    }

    // MARK: - Sign Out & Foreground / Connectivity Recovery

    func signOut() async {
        authSessionEpoch &+= 1
        devicesWatchTask?.cancel()
        devicesWatchTask = nil
        sessionsTask?.cancel()
        sessionsTask = nil
        stopAllDeviceSessionWatchers()
        for task in sessionCacheSaveTasks.values { task.cancel() }
        sessionCacheSaveTasks.removeAll()
        if let cid = try? await auth.clientID() {
            await push.unregister(clientID: cid)
        }
        await liveActivity.handleSignOut()
        await tunnels.setClientUserName(nil)
        await tunnels.closeAll()
        await control.close()
        await auth.signOut()
        self.isSignedIn = false
        self.isLanWorkbenchActive = false
        self.currentUser = nil
        self.serverWebOrigin = nil
        UserDefaults.standard.removeObject(forKey: "aa.v3.webOrigin")
        self.cloudDevices = []
        self.cloudRelayedPeersByHost = [:]
        self.lanDirectPresence = [:]
        self.lanDirectStatus = [:]
        self.lanRelayedPeersByHost = [:]
        self.lanRelayedPeers = [:]
        self.devices = []
        self.remoteSharedDeviceColors = [:]
        self.merger = SessionMerger()
        self.mergedSessions = []
        self.projectsStore.resetAll()
        self.deviceProjects = [:]
        self.deviceSortModes = [:]
        self.deviceScratchRoots = [:]
        self.deviceInfos = [:]
        self.devicePairedClientsRevision = [:]
        self.deviceUsageSupportedAgents = [:]
        self.deviceAgents = [:]
        self.revokedRepairPrompt = nil
        self.normalModeFallbackPromptDeviceID = nil
        self.dismissedNormalFallbackDeviceIDs = []
        self.trustRevision &+= 1
        self.deviceAgentMetadataLoaded = []
        self.subscriptionUsageStore.clearAll()
        self.interruptTracker.removeAll()
        self.sessionNotificationTracker.removeAll()
        self.notificationDedup.removeAll()
        self.lastPublishedBadgeCount = nil
        self.hasRecordedPushTelemetryThisSession = false
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(0) }
        self.destination = .newSession()
        self.devicesLoaded = false
        self.devicesError = nil
    }

    func handleDidEnterBackground() {
        isAppInForeground = false
        backgroundedAt = Date()
        stopAllDeviceSessionWatchers()
        handleTelemetryDidEnterBackground()
    }

    func handleForegroundWake() async {
        isAppInForeground = true
        handleTelemetryForegroundWake()
        let awayDuration = backgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        backgroundedAt = nil
        Task { [weak self] in
            guard let self else { return }
            if await self.updateChecker.isPeriodicCheckDue() {
                await self.checkForAppUpdates(manual: false)
            }
        }
        guard hasActiveWorkspace else { return }
        observedConversation?.prepareForForegroundResume(awayDuration: awayDuration)
        await recoverConnections(forceWatcherRestart: true, awayDuration: awayDuration)
        if isSignedIn {
            await syncPushRegistration(ensureSystemPermission: true)
        } else if isLanOnlyMode, pushEnabledByUser {
            onEnsureLocalNotificationPermission?()
        }
    }

    private func handleConnectivityRestored() async {
        guard hasActiveWorkspace, isAppInForeground else { return }
        await recoverConnections(forceWatcherRestart: true, awayDuration: 0)
    }

    private func recoverConnections(forceWatcherRestart: Bool = false, awayDuration: TimeInterval = 0) async {
        async let prunedDevicesTask = tunnels.checkAllConnections(timeout: .seconds(4))
        var controlAlive = true
        if isSignedIn {
            controlAlive = await control.checkConnection(timeout: .seconds(4))
        }
        let prunedDevices = await prunedDevicesTask

        if isSignedIn {
            if !controlAlive || devicesWatchTask == nil || devicesError != nil {
                startWatchingDevices()
            }
            if !controlAlive || !prunedDevices.isEmpty {
                refreshSessionLists()
            }
            Task { await self.refreshCloudRelayedPeers() }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: forceWatcherRestart || !prunedDevices.isEmpty)
        refreshAllAccessibleDeviceProjects(force: forceWatcherRestart)
        if let conv = observedConversation {
            conv.handleConnectivityRecovery(
                deviceTunnelPruned: prunedDevices.contains(conv.deviceID),
                awayDuration: awayDuration
            )
        }
        connectivityEpoch &+= 1
    }

    // MARK: - Push & Deep-Link Routing

    func handlePushDestination(_ dest: PushNotificationDestination) {
        if let sessionID = dest.sessionID, !dest.encryptedDevice {
            destination = .conversation(deviceID: dest.deviceID, sessionID: sessionID)
        } else {
            destination = .device(deviceID: dest.deviceID)
        }
    }

    func handleDeepLinkURL(_ url: URL) {
        if LanCrypto.parsePairingURI(url.absoluteString) != nil {
            if isSignedIn {
                showToast("当前已登录云端账号。若要在局域网内使用，请先退出当前账号。", tone: "info")
                return
            }
            if isLanOnlyMode {
                let name = primaryLanHost?.name ?? "当前设备"
                showToast("当前已连接到「\(name)」。若要连接其他设备，请先在设置中断开连接。", tone: "info")
                return
            }
            pendingLanPairingURI = url.absoluteString
            showingLanConnectSheet = true
            return
        }
        if let invite = ShareInviteDeepLink.parse(url) {
            pendingShareInvite = invite
            return
        }
        guard let target = LiveActivityDeepLink.parse(url) else { return }
        switch target {
        case .session(let deviceID, let sessionID):
            destination = .conversation(deviceID: deviceID, sessionID: sessionID)
        case .device(let deviceID):
            destination = .device(deviceID: deviceID)
        }
    }
}
