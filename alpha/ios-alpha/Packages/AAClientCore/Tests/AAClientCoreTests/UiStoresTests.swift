import Foundation
import Observation
import Testing
@testable import AAClientCore

private final class UiStoresTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    @discardableResult
    func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class DummyObserverOwner: Sendable {}

/// 100% headless Swift Testing unit tests for iOS's 4 zero-business-logic `@Observable` UI Stores
/// (`NavigationStore`, `WorkspaceStore`, `SettingsStore`, `ConversationStore`) mounted on a pure
/// Fake-backed `AppKernel` (0 UIKit, 0 SwiftUI, 0 network, 0 wall-clock sleep).
///
/// 1:1 symmetric with Android `app/src/test/.../stores/UiStoresTest.kt`.
@Suite("UI Stores Headless Isolation & Lifecycle")
struct UiStoresTests {

    @MainActor
    private struct StoreHarness {
        let kvStorage: InMemoryKvStorage
        let kernel: AppKernel
        let navigation: NavigationStore
        let workspace: WorkspaceStore
        let settings: SettingsStore
        let conversation: ConversationStore
        let chromePrefsBroadcasts: UiStoresTestCounter
        let lifecycleEventsCount: UiStoresTestCounter
        let notificationEventsCount: UiStoresTestCounter
    }

    @MainActor
    private func makeHarness() throws -> StoreHarness {
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let kvStorage = InMemoryKvStorage()
        let notification = FakeNotificationService(clock: clock)
        let drivers = AppKernelDrivers(
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            legacySecrets: MemorySecretStore(),
            clock: clock,
            kvStorage: kvStorage,
            appRuntime: FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi),
            lanDiscovery: FakeLanDiscoveryService(),
            cacheStorage: InMemoryCacheStorage()
        )
        let kernel = try AppKernel(drivers: drivers) { _, _, _ in notification }
        let navigation = NavigationStore(kernel: kernel)
        let workspace = WorkspaceStore(kernel: kernel)
        let settings = SettingsStore(kernel: kernel)
        let conversation = ConversationStore(kernel: kernel)
        let chromePrefsBroadcasts = UiStoresTestCounter()
        let lifecycleEventsCount = UiStoresTestCounter()
        let notificationEventsCount = UiStoresTestCounter()

        workspace.onAccountLifecycleEvent = { _ in lifecycleEventsCount.increment() }
        settings.onNotificationPolicyEvent = { _ in notificationEventsCount.increment() }
        settings.onChromePrefsChanged = { _ in chromePrefsBroadcasts.increment() }

        workspace.attach()
        settings.attach()

        return StoreHarness(
            kvStorage: kvStorage,
            kernel: kernel,
            navigation: navigation,
            workspace: workspace,
            settings: settings,
            conversation: conversation,
            chromePrefsBroadcasts: chromePrefsBroadcasts,
            lifecycleEventsCount: lifecycleEventsCount,
            notificationEventsCount: notificationEventsCount
        )
    }

    private func sampleDevice(id: String, name: String) -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: name,
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-01-01T00:00:00Z",
            lastSeenAt: "2026-01-01T00:00:00Z"
        )
    }

    @Test("1. WorkspaceStore and SettingsStore automatically project AppKernel snapshot updates")
    @MainActor
    func workspaceAndSettingsProjectKernelSnapshots() async throws {
        let h = try makeHarness()
        defer { h.kernel.disposeAsync() }

        // Account lifecycle projection
        h.kernel.accountLifecycle.applyDebugLifecyclePreview(scopeLabel: "cloud:u-1")
        #expect(h.workspace.isSignedIn)
        #expect(h.workspace.hasActiveWorkspace)

        // LAN / unified device topology projection
        _ = h.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .signedIn,
            cloudDevices: [sampleDevice(id: "dev-1", name: "Mac Studio")],
            lanDirectDevices: [],
            lanDirectPresence: [:],
            lanDirectStatus: [:],
            lanRelayedPeersByHost: [:],
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: [:]
        )
        #expect(h.workspace.devices.map(\.id) == ["dev-1"])
        #expect(h.workspace.devices.first?.name == "Mac Studio")

        // Workspace sync projection
        h.kernel.workspaceSyncEngine.setDevicesLoaded(true, error: nil)
        #expect(h.workspace.devicesLoaded)

        // Notification policy projection
        #expect(h.settings.notifyOnApproval)
        h.kernel.notificationEngine.updateNotifyOnApproval(false)
        #expect(!h.settings.notifyOnApproval)

        // LocalConfig watchGroup projection + chrome prefs broadcast
        let beforeBroadcasts = h.chromePrefsBroadcasts.value
        h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "dark")
        #expect(h.settings.appearance == .dark)
        #expect(h.chromePrefsBroadcasts.value > beforeBroadcasts)

        await h.kernel.dispose()
    }

    @Test("2. NavigationStore modal/sheet mutations never trigger WorkspaceStore or SettingsStore observation invalidation")
    @MainActor
    func navigationMutationsDoNotInvalidateWorkspaceOrSettings() async throws {
        let h = try makeHarness()
        defer { h.kernel.disposeAsync() }

        _ = h.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .signedIn,
            cloudDevices: [sampleDevice(id: "dev-1", name: "Mac Studio")],
            lanDirectDevices: [],
            lanDirectPresence: [:],
            lanDirectStatus: [:],
            lanRelayedPeersByHost: [:],
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: [:]
        )
        h.kernel.workspaceSyncEngine.setDevicesLoaded(true, error: nil)

        let workspaceInvalidations = UiStoresTestCounter()
        let settingsInvalidations = UiStoresTestCounter()

        withObservationTracking {
            _ = h.workspace.devices
            _ = h.workspace.devicesLoaded
            _ = h.workspace.isSignedIn
            _ = h.workspace.mergedSessions
        } onChange: {
            workspaceInvalidations.increment()
        }

        withObservationTracking {
            _ = h.settings.appearance
            _ = h.settings.chatDetail
            _ = h.settings.notifyOnApproval
            _ = h.settings.pushEnabledByUser
        } onChange: {
            settingsInvalidations.increment()
        }

        let beforeAccountRev = h.workspace.accountLifecycleSnapshot.revision
        let beforeLanRev = h.workspace.lanRevision
        let beforeSyncRev = h.workspace.workspaceSyncRevision
        let beforeNotifRev = h.settings.notificationPolicySnapshot.revision

        // Exercise every transient navigation/sheet/modal/prompt mutation.
        h.navigation.showingSettings = true
        h.navigation.showingAddDevice = true
        h.navigation.showingUpdateSheet = true
        h.navigation.showingLanConnectSheet = true
        h.navigation.pendingLanPairingURI = "aa://lan-pair?v=1"
        h.navigation.deviceSettingsDeviceID = "dev-1"
        h.navigation.deviceSettingsSectionWire = "general"
        h.navigation.revokedRepairPrompt = RevokedRepairPrompt(id: "dev-1", deviceName: "Mac Studio")
        h.navigation.destination = .conversation(deviceID: "dev-1", sessionID: "claude:s1")
        h.navigation.showToast("Saved")

        // Also exercise ConversationStore foreground/terminal state mutations.
        h.conversation.hasActiveTerminals = true
        h.conversation.isAppInForeground = false

        #expect(
            workspaceInvalidations.value == 0,
            "NavigationStore/ConversationStore mutations must NEVER trigger WorkspaceStore SwiftUI observation invalidation"
        )
        #expect(
            settingsInvalidations.value == 0,
            "NavigationStore/ConversationStore mutations must NEVER trigger SettingsStore SwiftUI observation invalidation"
        )
        #expect(h.workspace.accountLifecycleSnapshot.revision == beforeAccountRev)
        #expect(h.workspace.lanRevision == beforeLanRev)
        #expect(h.workspace.workspaceSyncRevision == beforeSyncRev)
        #expect(h.settings.notificationPolicySnapshot.revision == beforeNotifRev)

        // Confirm observation hooks ARE live (non-vacuous): mutating WorkspaceStore invalidates only WorkspaceStore.
        h.kernel.workspaceSyncEngine.setDevicesLoaded(false, error: nil)
        #expect(workspaceInvalidations.value == 1)
        #expect(settingsInvalidations.value == 0)

        // Mutating SettingsStore invalidates SettingsStore.
        h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "dark")
        #expect(settingsInvalidations.value == 1)

        await h.kernel.dispose()
    }

    @Test("3. kernel.dispose() zeroes all appScope store watchers with zero late callbacks")
    @MainActor
    func kernelDisposeZeroesAllStoreWatchersWithZeroLateCallbacks() async throws {
        let h = try makeHarness()

        #expect(h.kernel.accountLifecycle.activeWatcherCount >= 2, "Expected accountLifecycle snapshot+event watchers")
        #expect(h.kernel.lanTopology.activeWatcherCount >= 1, "Expected lanTopology snapshot watcher")
        #expect(h.kernel.workspaceSyncEngine.activeWatcherCount >= 2, "Expected workspaceSyncEngine snapshot+event watchers")
        #expect(h.kernel.notificationEngine.activeWatcherCount >= 2, "Expected notificationEngine snapshot+event watchers")

        await h.kernel.dispose()

        #expect(h.kernel.accountLifecycle.activeWatcherCount == 0, "accountLifecycle watchers must drop to 0")
        #expect(h.kernel.lanTopology.activeWatcherCount == 0, "lanTopology watchers must drop to 0")
        #expect(h.kernel.workspaceSyncEngine.activeWatcherCount == 0, "workspaceSyncEngine watchers must drop to 0")
        #expect(h.kernel.notificationEngine.activeWatcherCount == 0, "notificationEngine watchers must drop to 0")

        // Late mutations after dispose must produce zero callbacks or store state mutations.
        let broadcastsAfterDispose = h.chromePrefsBroadcasts.value
        let lifecycleAfterDispose = h.lifecycleEventsCount.value
        let notifAfterDispose = h.notificationEventsCount.value
        let appearanceBefore = h.settings.appearance

        h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "dark")
        _ = h.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .signedIn,
            cloudDevices: [sampleDevice(id: "dev-late", name: "Late Device")],
            lanDirectDevices: [],
            lanDirectPresence: [:],
            lanDirectStatus: [:],
            lanRelayedPeersByHost: [:],
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: [:]
        )

        #expect(h.chromePrefsBroadcasts.value == broadcastsAfterDispose, "No late chromePrefs broadcasts after dispose")
        #expect(h.lifecycleEventsCount.value == lifecycleAfterDispose, "No late lifecycle events after dispose")
        #expect(h.notificationEventsCount.value == notifAfterDispose, "No late notification events after dispose")
        #expect(h.settings.appearance == appearanceBefore, "Disposed SettingsStore must not mutate on late config writes")
        #expect(!h.workspace.devices.contains(where: { $0.id == "dev-late" }), "Disposed WorkspaceStore must not receive late device snapshots")
    }

    @Test("4. Disposing AppKernel and releasing strong references deallocates kernel and all 4 UI Stores with zero retain cycles")
    @MainActor
    func disposeDeallocatesKernelAndAllFourStoresWithoutRetainCycles() async throws {
        weak var weakKernel: AppKernel?
        weak var weakNav: NavigationStore?
        weak var weakWorkspace: WorkspaceStore?
        weak var weakSettings: SettingsStore?
        weak var weakConversation: ConversationStore?
        let observerOwner = DummyObserverOwner()

        do {
            let h = try makeHarness()
            weakKernel = h.kernel
            weakNav = h.navigation
            weakWorkspace = h.workspace
            weakSettings = h.settings
            weakConversation = h.conversation

            // Wire cross-store callbacks using the exact weak-capture pattern used by AppShellAssembly.
            let nav = h.navigation
            let ws = h.workspace
            let st = h.settings
            let conv = h.conversation
            nav.onDestinationChanged = { [weak conv] _, next in
                if case .conversation(let devID, let sessID) = next {
                    conv?.syncViewingConversation(deviceID: devID, sessionID: sessID)
                } else {
                    conv?.syncViewingConversation(deviceID: nil, sessionID: nil)
                }
                conv?.syncLiveActivity()
            }
            ws.onRequestLiveActivitySync = { [weak conv] in conv?.syncLiveActivity() }
            ws.onShowToast = { [weak nav] in nav?.showToast($0, tone: $1) }
            ws.onResetNavigationForSignOut = { [weak nav] in nav?.resetForSignOut() }
            st.onShowToast = { [weak nav] in nav?.showToast($0, tone: $1) }
            ws.observeAccountScopeChanges(owner: observerOwner) { _ in }

            // Exercise the displayNameResolver and destination callbacks before teardown.
            nav.destination = .conversation(deviceID: "dev-1", sessionID: "claude:s1")
            _ = h.kernel.lanTopology.applyPreviewSnapshot(
                modeOverride: .signedIn,
                cloudDevices: [sampleDevice(id: "dev-1", name: "Mac Studio")],
                lanDirectDevices: [],
                lanDirectPresence: [:],
                lanDirectStatus: [:],
                lanRelayedPeersByHost: [:],
                cloudRelayedPeersByHost: [:],
                lanRelayedPeers: [:]
            )

            await h.kernel.dispose()
        }

        // Allow any main-actor cleanup hops to drain before asserting full ARC release.
        await Task.yield()

        #expect(weakNav == nil, "NavigationStore must deallocate with zero retain cycles")
        #expect(weakWorkspace == nil, "WorkspaceStore must deallocate with zero retain cycles")
        #expect(weakSettings == nil, "SettingsStore must deallocate with zero retain cycles")
        #expect(weakConversation == nil, "ConversationStore must deallocate with zero retain cycles")
        #expect(weakKernel == nil, "AppKernel must deallocate with zero retain cycles (including displayNameResolver)")
        _ = observerOwner
    }

    @Test("5. External localConfig.set updates SettingsStore without triggering re-entrant didSet KvStorage writeback")
    @MainActor
    func externalLocalConfigUpdateDoesNotReenterDidSetWriteback() async throws {
        let h = try makeHarness()
        defer { h.kernel.disposeAsync() }

        // Flush any initial schema migration writes so writeCount baseline is deterministic.
        try await h.kernel.localConfig.flush()
        let writesBeforeExternalSet = h.kvStorage.writeCount

        // External write to localConfig should trigger exactly 1 KvStorage write (from localConfig.set)
        // and update SettingsStore.appearance WITHOUT re-entering SettingsStore.appearance.didSet.
        h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "dark")
        try await h.kernel.localConfig.flush()

        #expect(h.settings.appearance == .dark)
        #expect(
            h.kvStorage.writeCount == writesBeforeExternalSet + 1,
            "External localConfig.set must trigger exactly 1 KvStorage write (0 re-entrant SettingsStore didSet writebacks), got \(h.kvStorage.writeCount - writesBeforeExternalSet)"
        )

        // Contrast with an intentional UI mutation on SettingsStore, which SHOULD write once.
        let writesBeforeUiMutation = h.kvStorage.writeCount
        h.settings.appearance = .light
        try await h.kernel.localConfig.flush()

        #expect(h.kernel.localConfig.get(ClientConfigKeys.uiAppearance) == "light")
        #expect(
            h.kvStorage.writeCount == writesBeforeUiMutation + 1,
            "Direct SettingsStore mutation must persist exactly once"
        )

        await h.kernel.dispose()
    }
}
