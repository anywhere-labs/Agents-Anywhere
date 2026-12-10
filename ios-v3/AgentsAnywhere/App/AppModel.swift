import AAClientCore
import Foundation
import MeshCall
import Observation
import SwiftUI

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}
extension ProjectsListResponseProjectRecord: @retroactive Identifiable {}

extension MergedSessionItem {
    var sessionID: String { id }
    var compositeKey: String { "\(deviceID):\(id)" }
}

enum AppAppearance: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }
    static let storageKey = "aa.v3.appearance"

    var title: String {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .dark: "深色"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

enum MainDestination: Hashable {
    case newSession(deviceID: String? = nil, agentID: String? = nil, cwd: String? = nil)
    case conversation(deviceID: String, sessionID: String)
    case device(deviceID: String)
    case drive(path: String)
}

struct SidebarProjectGroup: Identifiable, Hashable {
    let id: String
    let projectID: String?
    let deviceID: String
    let name: String
    let cwd: String
    let pinned: Bool
}

@MainActor
@Observable
final class AppModel {
    let secrets: any SecretStore
    let identity: ClientIdentityStore
    let trust: TrustStore
    let auth: AuthSession
    let control: ControlPlaneClient
    let tunnels: DeviceTunnelPool
    let pairing: SASPairingCoordinator
    let push: PushCoordinator

    private var cache: LocalCache?
    private var merger = SessionMerger()
    private var devicesWatchTask: Task<Void, Never>?
    private var sessionsTask: Task<Void, Never>?

    var isSignedIn = false
    var currentUser: UserView?
    var serverURLText: String = UserDefaults.standard.string(forKey: "aa.v3.serverURL") ?? ""
    var appearance: AppAppearance = AppAppearance(
        rawValue: UserDefaults.standard.string(forKey: AppAppearance.storageKey) ?? "system"
    ) ?? .system {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: AppAppearance.storageKey)
        }
    }
    var sortMode: SessionSortMode = .recent {
        didSet {
            mergedSessions = merger.mergedSessions(sortMode: sortMode)
        }
    }

    var devices: [ListDevicesResponseDeviceRecord] = []
    var devicesLoaded = false
    var devicesError: String?
    var mergedSessions: [MergedSessionItem] = []
    var deviceProjects: [String: [ProjectsListResponseProjectRecord]] = [:]

    var destination: MainDestination = .newSession()
    var showingSettings = false
    var showingAddDevice = false
    var pairingDeviceTarget: ListDevicesResponseDeviceRecord?
    var deviceSettingsTarget: DeviceSettingsRequest?
    var pushState = PushSyncState()
    var pushEnabledByUser: Bool = UserDefaults.standard.object(forKey: "aa.v3.pushEnabled") as? Bool ?? true

    init(secrets: any SecretStore = KeychainStore()) {
        self.secrets = secrets
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let auth = AuthSession(store: secrets, identity: identity)
        let control = ControlPlaneClient(auth: auth)
        let tunnels = DeviceTunnelPool(issuer: control, trust: trust, identity: identity)
        let pairing = SASPairingCoordinator(relay: control, identity: identity, trust: trust)
        let push = PushCoordinator(
            registrar: AuthSessionPushRegistrar(auth: auth),
            fallbackRoute: .apns,
            deviceLabel: UIDevice.current.name
        )

        self.identity = identity
        self.trust = trust
        self.auth = auth
        self.control = control
        self.tunnels = tunnels
        self.pairing = pairing
        self.push = push
    }

    func bootstrap() async {
        #if DEBUG
        if await DebugLaunch.apply(to: self) {
            return
        }
        #endif
        let signedIn = await auth.isSignedIn
        self.isSignedIn = signedIn
        self.currentUser = await auth.user
        if let url = await auth.serverURL {
            self.serverURLText = url.absoluteString
        }
        if signedIn {
            await startConnectedSession()
            #if DEBUG
            DebugLaunch.applyPostAuthOptions(to: self)
            #endif
        }
    }

    func signInLocal(serverURL: String, email: String, password: String) async throws {
        let user = try await auth.signInLocal(serverURL: serverURL, email: email, password: password)
        UserDefaults.standard.set(serverURL, forKey: "aa.v3.serverURL")
        self.serverURLText = serverURL
        self.currentUser = user
        self.isSignedIn = true
        self.destination = .newSession()
        await startConnectedSession()
    }

    func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String) async throws {
        let user = try await auth.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state)
        UserDefaults.standard.set(serverURL, forKey: "aa.v3.serverURL")
        self.serverURLText = serverURL
        self.currentUser = user
        self.isSignedIn = true
        self.destination = .newSession()
        await startConnectedSession()
    }

    func signOut() async {
        devicesWatchTask?.cancel()
        sessionsTask?.cancel()
        if let cid = try? await auth.clientID() {
            await push.unregister(clientID: cid)
        }
        await tunnels.closeAll()
        await control.close()
        await auth.signOut()
        self.isSignedIn = false
        self.currentUser = nil
        self.devices = []
        self.mergedSessions = []
        self.deviceProjects = [:]
        self.destination = .newSession()
        self.devicesLoaded = false
        self.devicesError = nil
    }

    func handleForegroundWake() async {
        guard isSignedIn else { return }
        _ = await control.checkConnection()
        await tunnels.checkAllConnections()
        await syncPushRegistration()
    }

    func handleAPNsDeviceToken(_ tokenData: Data) async {
        await push.setAPNsDeviceToken(tokenData)
        await syncPushRegistration()
    }

    func handleJPushRegistrationID(_ registrationID: String) async {
        await push.setJPushRegistrationID(registrationID)
        await syncPushRegistration()
    }

    func setPushEnabled(_ enabled: Bool) async {
        pushEnabledByUser = enabled
        UserDefaults.standard.set(enabled, forKey: "aa.v3.pushEnabled")
        await syncPushRegistration()
    }

    func syncPushRegistration() async {
        guard isSignedIn, let cid = try? await auth.clientID() else { return }
        pushState = await push.syncRegistration(clientID: cid, enabledByUser: pushEnabledByUser)
    }

    func handlePushDestination(_ dest: PushNotificationDestination) {
        if let sessionID = dest.sessionID, !dest.encryptedDevice {
            destination = .conversation(deviceID: dest.deviceID, sessionID: sessionID)
        } else {
            destination = .device(deviceID: dest.deviceID)
        }
    }

    func lockBadge(for device: ListDevicesResponseDeviceRecord) -> LockBadge {
        trust.lockBadge(for: device.id, modeHint: device.modeHint)
    }

    func isDevicePaired(_ deviceID: String) -> Bool {
        trust.record(for: deviceID)?.requireE2EE == true
    }

    func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        device.modeHint == "normal" && isDevicePaired(device.id)
    }

    func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        device.presence == "online" && !isDeviceDowngraded(device) && (device.modeHint != "encrypted" || isDevicePaired(device.id))
    }

    func removeDevicePairing(_ deviceID: String) async {
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        merger.localE2EEDevices = trust.pinnedDeviceIDs()
    }

    func clearCache() async {
        await cache?.clear()
    }

    func loadCachedSnapshot(deviceID: String, sessionID: String) async -> CachedAAPSnapshot? {
        await cache?.conversationSnapshot(deviceID: deviceID, sessionID: sessionID)
    }

    func saveCachedSnapshot(_ snapshot: CachedAAPSnapshot) async {
        await cache?.saveConversationSnapshot(snapshot)
    }

    // MARK: - Project & Session Mutations (Optimistic + Real Device / AAP RPCs)

    var sidebarProjectGroups: [SidebarProjectGroup] {
        var groups: [SidebarProjectGroup] = []
        var seenKeys = Set<String>()

        for (deviceID, list) in deviceProjects {
            for proj in list where !proj.archived {
                let key = "\(deviceID)::\(proj.cwd)"
                guard seenKeys.insert(key).inserted else { continue }
                groups.append(SidebarProjectGroup(
                    id: "\(deviceID)::\(proj.id)",
                    projectID: proj.id,
                    deviceID: deviceID,
                    name: proj.name,
                    cwd: proj.cwd,
                    pinned: proj.pinned
                ))
            }
        }

        for session in mergedSessions where !session.cwd.isEmpty {
            let key = "\(session.deviceID)::\(session.cwd)"
            guard seenKeys.insert(key).inserted else { continue }
            let name = session.cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? session.cwd
            groups.append(SidebarProjectGroup(
                id: key,
                projectID: nil,
                deviceID: session.deviceID,
                name: name,
                cwd: session.cwd,
                pinned: false
            ))
        }

        return groups.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned && !rhs.pinned }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    func toggleSessionPinned(_ item: MergedSessionItem) async {
        let next = !item.pinned
        if let idx = mergedSessions.firstIndex(where: { $0.compositeKey == item.compositeKey }) {
            mergedSessions[idx].pinned = next
        }
        do {
            let client = try await tunnels.deviceClient(for: item.deviceID)
            _ = try await client.setSessionPinned(sessionID: item.sessionID, pinned: next)
            refreshSessionLists()
        } catch {
            if let idx = mergedSessions.firstIndex(where: { $0.compositeKey == item.compositeKey }) {
                mergedSessions[idx].pinned = item.pinned
            }
        }
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        if let idx = mergedSessions.firstIndex(where: { $0.deviceID == deviceID && $0.id == sessionID }),
           mergedSessions[idx].unread {
            mergedSessions[idx].unread = false
            do {
                let client = try await tunnels.deviceClient(for: deviceID)
                _ = try await client.markSessionRead(sessionID: sessionID, unread: false)
            } catch {
                // Non-fatal if device is temporarily offline.
            }
        }
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = mergedSessions.firstIndex(where: { $0.deviceID == deviceID && $0.id == sessionID }) {
            mergedSessions[idx].title = trimmed
        }
        let client = try await tunnels.deviceClient(for: deviceID)
        _ = try await client.renameSession(sessionID: sessionID, title: trimmed, alsoAgent: true)
        refreshSessionLists()
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        let sessions = try await tunnels.aapSessions(for: deviceID)
        try await sessions.delete(sessionID: sessionID)
        mergedSessions.removeAll { $0.deviceID == deviceID && $0.id == sessionID }
        if destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
            destination = .newSession(deviceID: deviceID)
        }
        refreshSessionLists()
    }

    func createProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord {
        let client = try await tunnels.deviceClient(for: deviceID)
        let created = try await client.ensureProject(cwd: cwd, name: name)
        await refreshDeviceProjects(deviceID: deviceID)
        return created
    }

    func updateProject(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil
    ) async throws {
        let client = try await tunnels.deviceClient(for: deviceID)
        _ = try await client.updateProject(id: projectID, name: name, pinned: pinned, archived: archived)
        await refreshDeviceProjects(deviceID: deviceID)
    }

    func deleteProject(deviceID: String, projectID: String) async throws {
        let client = try await tunnels.deviceClient(for: deviceID)
        _ = try await client.deleteProject(id: projectID)
        await refreshDeviceProjects(deviceID: deviceID)
    }

    func markAllSessionsRead(deviceID: String? = nil) async {
        let unreadItems = mergedSessions.filter { item in
            item.unread && (deviceID == nil || item.deviceID == deviceID)
        }
        for item in unreadItems {
            await markSessionRead(deviceID: item.deviceID, sessionID: item.sessionID)
        }
    }

    func renameDevice(deviceID: String, name: String) async throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].name = trimmed
        }
        _ = try await control.renameDevice(deviceID: deviceID, name: trimmed)
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            if let client = try? await tunnels.deviceClient(for: deviceID) {
                _ = try? await client.updateSettings(deviceName: trimmed)
            }
        }
        await cache?.saveDevices(devices)
    }

    func setDeviceColor(deviceID: String, color: String?) async throws {
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].color = color
        }
        _ = try await control.setDeviceColor(deviceID: deviceID, color: color)
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            if let client = try? await tunnels.deviceClient(for: deviceID) {
                _ = try? await client.updateSettings(deviceColor: color)
            }
        }
        await cache?.saveDevices(devices)
    }

    func deleteDevice(deviceID: String) async throws {
        try await control.deleteDevice(deviceID: deviceID)
        devices.removeAll { $0.id == deviceID }
        deviceProjects.removeValue(forKey: deviceID)
        mergedSessions.removeAll { $0.deviceID == deviceID }
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        if case .device(let currentID) = destination, currentID == deviceID {
            destination = .newSession()
        }
        await cache?.saveDevices(devices)
    }

    func refreshDeviceProjects(deviceID: String) async {
        do {
            let client = try await tunnels.deviceClient(for: deviceID)
            let resp = try await client.listProjects(includeArchived: false)
            deviceProjects[deviceID] = resp.projects
        } catch {
            // Keep existing project list on transient offline state.
        }
    }

    // MARK: - Live Streams & Offline Hydration

    private func startConnectedSession() async {
        if let uid = currentUser?.id {
            let localCache = LocalCache.forAccount(uid)
            self.cache = localCache
            let cachedDevices = await localCache.devices()
            if !cachedDevices.isEmpty {
                self.devices = cachedDevices
                let slices = await localCache.allSessionSlices(deviceIDs: cachedDevices.map(\.id))
                self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
                self.mergedSessions = merger.mergedSessions(sortMode: sortMode)
            }
        }

        await syncPushRegistration()
        startWatchingDevices()
    }

    private func startWatchingDevices() {
        devicesWatchTask?.cancel()
        devicesWatchTask = Task { [weak self] in
            guard let self else { return }
            do {
                let stream = try await control.watchDevices()
                for try await event in stream {
                    await self.applyDeviceWatchEvent(event)
                }
            } catch {
                if !Task.isCancelled {
                    self.devicesError = error.localizedDescription
                }
            }
        }
    }

    private func applyDeviceWatchEvent(_ event: WatchDevicesEvent) async {
        devicesError = nil
        switch event.type {
        case "snapshot":
            if let list = event.devices {
                devices = list
                devicesLoaded = true
                await tunnels.updateModeHints(list)
                await cache?.saveDevices(list)
                refreshSessionLists()
                for device in list where isDeviceAccessible(device) {
                    Task { await self.refreshDeviceProjects(deviceID: device.id) }
                }
            }
        case "upsert":
            if let updated = event.device {
                if let idx = devices.firstIndex(where: { $0.id == updated.id }) {
                    devices[idx] = updated
                } else {
                    devices.append(updated)
                }
                await tunnels.updateModeHint(deviceID: updated.id, modeHint: updated.modeHint)
                await cache?.saveDevices(devices)
                if isDeviceAccessible(updated) {
                    Task { await self.refreshDeviceProjects(deviceID: updated.id) }
                }
            }
        case "remove":
            if let removedID = event.deviceID {
                devices.removeAll { $0.id == removedID }
                deviceProjects.removeValue(forKey: removedID)
                await tunnels.invalidate(deviceID: removedID)
                await cache?.saveDevices(devices)
            }
        default:
            break
        }
    }

    func refreshSessionLists() {
        sessionsTask?.cancel()
        sessionsTask = Task { [weak self] in
            guard let self else { return }
            merger.localE2EEDevices = trust.pinnedDeviceIDs()
            do {
                let stream = try await control.listSessions()
                for try await result in stream {
                    let slice = result.value.map { payload in
                        DeviceSessionSlice(
                            projects: payload.projects ?? [],
                            sessions: (payload.sessions ?? []).map { MergedSessionItem(summary: $0) }
                        )
                    }
                    merger.apply(
                        SessionMergeEvent(
                            source: .controlPlane,
                            deviceID: result.deviceID,
                            status: result.status,
                            value: slice,
                            errorCode: result.error?.code,
                            errorMessage: result.error?.message
                        )
                    )
                    if result.status == "ok", let slice {
                        await cache?.saveSessionSlice(slice, deviceID: result.deviceID)
                    }
                    mergedSessions = merger.mergedSessions(sortMode: sortMode)
                }
            } catch {
                // Keep cached slices intact on transient control-plane failures.
            }

            for device in devices where device.modeHint == "encrypted" && device.presence == "online" && isDevicePaired(device.id) {
                await refreshEncryptedDeviceSessions(deviceID: device.id)
            }
        }
    }

    func refreshEncryptedDeviceSessions(deviceID: String) async {
        do {
            let sessionsClient = try await tunnels.aapSessions(for: deviceID)
            let (sessions, _) = try await sessionsClient.getSessions(summaryOnly: true)
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            await cache?.saveSessionSlice(slice, deviceID: deviceID)
            mergedSessions = merger.mergedSessions(sortMode: sortMode)
        } catch {
            // Preserve offline cached slice if handshake/network fails.
        }
    }
}
