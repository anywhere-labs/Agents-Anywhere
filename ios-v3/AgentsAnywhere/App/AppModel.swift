import AAClientCore
import Foundation
import MeshCall
import Observation
import SwiftUI

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}

enum MainDestination: Hashable {
    case conversation(deviceID: String, sessionID: String)
    case device(deviceID: String)
    case drive(path: String)
    case empty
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
    var sortMode: SessionSortMode = .recent

    var devices: [ListDevicesResponseDeviceRecord] = []
    var devicesLoaded = false
    var devicesError: String?
    var mergedSessions: [MergedSessionItem] = []

    var destination: MainDestination = .empty
    var showingSettings = false
    var showingNewConversation = false
    var pairingDeviceTarget: ListDevicesResponseDeviceRecord?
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
        await startConnectedSession()
    }

    func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String) async throws {
        let user = try await auth.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state)
        UserDefaults.standard.set(serverURL, forKey: "aa.v3.serverURL")
        self.serverURLText = serverURL
        self.currentUser = user
        self.isSignedIn = true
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
        self.destination = .empty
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
            }
        case "remove":
            if let removedID = event.deviceID {
                devices.removeAll { $0.id == removedID }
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

            // Refresh paired online encrypted devices directly over their Noise_IK tunnels.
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
