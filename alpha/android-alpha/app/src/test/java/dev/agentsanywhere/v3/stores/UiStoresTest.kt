package dev.agentsanywhere.v3.stores

import androidx.compose.runtime.snapshots.Snapshot
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.auth.AccountLifecycleEvent
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.UserView
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.kernel.AppKernelDrivers
import dev.agentsanywhere.v3.core.push.NotificationPolicyEvent
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeLanDiscoveryService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.InMemoryCacheStorage
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 100% headless JVM unit tests for Android's 4 zero-business-logic thin UI Stores
 * ([NavigationStore], [WorkspaceStore], [SettingsStore], [ConversationStore]) mounted on a
 * Fake-backed [AppKernel] (0 Android `Context`, 0 UI, 0 network, 0 wall-clock sleep).
 *
 * 1:1 symmetric with iOS `AAClientCoreTests/UiStoresTests.swift`.
 */
class UiStoresTest {

    private data class StoreHarness(
        val kernel: AppKernel,
        val navigation: NavigationStore,
        val workspace: WorkspaceStore,
        val settings: SettingsStore,
        val conversation: ConversationStore,
        val lifecycleEvents: MutableList<AccountLifecycleEvent>,
        val notificationEvents: MutableList<NotificationPolicyEvent>,
        val chromePrefsBroadcasts: AtomicInteger,
    )

    private fun createHarness(): StoreHarness {
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val kernel = AppKernel(
            drivers = AppKernelDrivers(
                http = MockHttpService(),
                secretStore = InMemorySecretStoreService(),
                secureStore = InMemorySecureStore(),
                clock = clock,
                kvStorage = InMemoryKvStorage(),
                appRuntime = FakeAppRuntimeService(
                    initialLifecycle = AppLifecycleState.FOREGROUND,
                    initialNetwork = NetworkConnectivityState.WIFI,
                ),
                lanDiscovery = FakeLanDiscoveryService(),
                cacheStorage = InMemoryCacheStorage(),
                notification = FakeNotificationService(clock = clock),
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        val navigation = NavigationStore(kernel)
        val workspace = WorkspaceStore(kernel)
        val settings = SettingsStore(kernel, ioDispatcher = Dispatchers.Unconfined)
        val conversation = ConversationStore(kernel)
        val lifecycleEvents = mutableListOf<AccountLifecycleEvent>()
        val notificationEvents = mutableListOf<NotificationPolicyEvent>()
        val chromePrefsBroadcasts = AtomicInteger(0)

        workspace.attach(onAccountLifecycleEvent = { lifecycleEvents += it })
        settings.attach(
            onNotificationEvent = { notificationEvents += it },
            onChromePrefsChanged = { chromePrefsBroadcasts.incrementAndGet() },
        )

        return StoreHarness(
            kernel = kernel,
            navigation = navigation,
            workspace = workspace,
            settings = settings,
            conversation = conversation,
            lifecycleEvents = lifecycleEvents,
            notificationEvents = notificationEvents,
            chromePrefsBroadcasts = chromePrefsBroadcasts,
        )
    }

    private fun sampleDevice(id: String, name: String): ListDevicesResponseDeviceRecord =
        ListDevicesResponseDeviceRecord(
            id = id,
            name = name,
            platform = "macos",
            connectorVersion = "3.0.0",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-01-01T00:00:00Z",
            lastSeenAt = "2026-01-01T00:00:00Z",
        )

    @Test
    fun workspaceAndSettingsAutomaticallyProjectKernelSnapshots() = runBlocking {
        val h = createHarness()
        try {
            // Start lifecycle engine & verify real LAN-mode + signed-in projections
            h.kernel.accountLifecycle.start()
            h.kernel.accountLifecycle.enterLanMode()
            assertTrue(h.workspace.lanOnlyMode)
            assertTrue(h.workspace.canEnterWorkspace)

            // Notification policy projection (local-only when signed out / LAN mode, plus privacy consent)
            assertTrue(h.settings.notifyOnApproval)
            h.kernel.notificationEngine.updateNotifyOnApproval(false)
            assertFalse(h.settings.notifyOnApproval)
            assertFalse(h.settings.privacyConsented)
            h.kernel.notificationEngine.grantPrivacyConsent()
            assertTrue(h.settings.privacyConsented)

            val user = UserView(id = "u-1", email = "a@example.com", displayName = "Alice")
            h.kernel.accountLifecycle.applyDebugDemoLifecycle(
                scopeLabel = "cloud:u-1",
                signedInOverride = AuthState.SignedIn("https://example.com", "cid-1", user),
            )
            assertTrue(h.workspace.isSignedInCloud)
            assertTrue(h.workspace.canEnterWorkspace)

            // LAN / unified device topology projection
            h.kernel.lanTopology.setCloudDevices(listOf(sampleDevice("dev-1", "Mac Studio")))
            assertEquals(listOf("dev-1"), h.workspace.devices.map { it.id })
            assertEquals("Mac Studio", h.workspace.devices.single().name)

            // Workspace sync projection
            h.kernel.workspaceSyncEngine.setDevicesLoaded(true, null)
            assertTrue(h.workspace.devicesLoaded)

            // LocalConfig watchGroup projection + chrome prefs broadcast
            val beforeBroadcasts = h.chromePrefsBroadcasts.get()
            h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "dark")
            assertEquals("dark", h.settings.appearance)
            assertTrue(h.chromePrefsBroadcasts.get() > beforeBroadcasts)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun navigationMutationsNeverInvalidateWorkspaceOrSettingsSnapshots() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.lanTopology.setCloudDevices(listOf(sampleDevice("dev-1", "Mac Studio")))
            h.kernel.workspaceSyncEngine.setDevicesLoaded(true, null)

            // Capture exact Compose state objects read by WorkspaceStore and SettingsStore views.
            val workspaceReadObjects = mutableSetOf<Any>()
            val settingsReadObjects = mutableSetOf<Any>()
            Snapshot.observe(readObserver = { workspaceReadObjects += it }) {
                h.workspace.devices
                h.workspace.devicesLoaded
                h.workspace.authState
                h.workspace.mergedSessions
            }
            Snapshot.observe(readObserver = { settingsReadObjects += it }) {
                h.settings.appearance
                h.settings.chatDetail
                h.settings.notifyOnApproval
                h.settings.pushEnabled
            }
            assertTrue("Expected Compose reads on WorkspaceStore", workspaceReadObjects.isNotEmpty())
            assertTrue("Expected Compose reads on SettingsStore", settingsReadObjects.isNotEmpty())

            val beforeAccountRev = h.workspace.accountLifecycleSnapshot.revision
            val beforeLanRev = h.workspace.lanTopologySnapshot.revision
            val beforeSyncRev = h.workspace.workspaceSyncSnapshot.revision
            val beforeNotifRev = h.settings.notificationPolicySnapshot.revision

            val writtenDuringNavigation = mutableSetOf<Any>()
            Snapshot.observe(writeObserver = { writtenDuringNavigation += it }) {
                h.navigation.drawerOpen = true
                h.navigation.settingsOpen = true
                h.navigation.updateSheetOpen = true
                h.navigation.addLanDeviceSheetOpen = true
                h.navigation.exportContextOpen = true
                h.navigation.destination = PrimaryDestination.Conversation("dev-1", "claude:s1")
                h.navigation.showToast("Saved")
            }

            // Prove zero overlap between NavigationStore writes and WorkspaceStore / SettingsStore reads.
            assertTrue(
                "NavigationStore mutations must NEVER invalidate WorkspaceStore Compose snapshot objects",
                writtenDuringNavigation.none { it in workspaceReadObjects },
            )
            assertTrue(
                "NavigationStore mutations must NEVER invalidate SettingsStore Compose snapshot objects",
                writtenDuringNavigation.none { it in settingsReadObjects },
            )
            assertEquals(beforeAccountRev, h.workspace.accountLifecycleSnapshot.revision)
            assertEquals(beforeLanRev, h.workspace.lanTopologySnapshot.revision)
            assertEquals(beforeSyncRev, h.workspace.workspaceSyncSnapshot.revision)
            assertEquals(beforeNotifRev, h.settings.notificationPolicySnapshot.revision)

            // ConversationStore mutations also stay isolated from WorkspaceStore & SettingsStore.
            val writtenDuringConversation = mutableSetOf<Any>()
            Snapshot.observe(writeObserver = { writtenDuringConversation += it }) {
                h.conversation.isSendingMessage = true
                h.conversation.mainHasActiveTerminals = true
            }
            assertTrue(writtenDuringConversation.none { it in workspaceReadObjects })
            assertTrue(writtenDuringConversation.none { it in settingsReadObjects })
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun kernelDisposeZeroesAllAppScopeStoreWatchersWithZeroLateCallbacks() = runBlocking {
        val h = createHarness()

        // All 4 Core engines have active watchers registered on kernel.appScope.
        assertTrue("Expected accountLifecycle snapshot+event watchers", h.kernel.accountLifecycle.activeWatcherCount >= 2)
        assertTrue("Expected lanTopology snapshot watcher", h.kernel.lanTopology.activeWatcherCount >= 1)
        assertTrue("Expected workspaceSyncEngine snapshot watcher", h.kernel.workspaceSyncEngine.activeWatcherCount >= 1)
        assertTrue("Expected notificationEngine snapshot+event watchers", h.kernel.notificationEngine.activeWatcherCount >= 2)

        h.kernel.dispose()

        // Every store watcher on appScope must automatically unregister to 0.
        assertEquals("accountLifecycle watchers must drop to 0", 0, h.kernel.accountLifecycle.activeWatcherCount)
        assertEquals("lanTopology watchers must drop to 0", 0, h.kernel.lanTopology.activeWatcherCount)
        assertEquals("workspaceSyncEngine watchers must drop to 0", 0, h.kernel.workspaceSyncEngine.activeWatcherCount)
        assertEquals("notificationEngine watchers must drop to 0", 0, h.kernel.notificationEngine.activeWatcherCount)

        // Late kernel/config mutations after dispose must produce zero store callbacks.
        val broadcastsAfterDispose = h.chromePrefsBroadcasts.get()
        val lifecycleCountAfterDispose = h.lifecycleEvents.size
        val notifCountAfterDispose = h.notificationEvents.size
        val appearanceBefore = h.settings.appearance

        h.kernel.localConfig.set(ClientConfigKeys.uiAppearance, "light")
        h.kernel.lanTopology.setCloudDevices(listOf(sampleDevice("dev-late", "Late Device")))

        assertEquals("No late chromePrefs broadcasts after dispose", broadcastsAfterDispose, h.chromePrefsBroadcasts.get())
        assertEquals("No late lifecycle events after dispose", lifecycleCountAfterDispose, h.lifecycleEvents.size)
        assertEquals("No late notification events after dispose", notifCountAfterDispose, h.notificationEvents.size)
        assertEquals("Disposed SettingsStore must not mutate on late config writes", appearanceBefore, h.settings.appearance)
        assertTrue("Disposed WorkspaceStore must not receive late device snapshots", h.workspace.devices.none { it.id == "dev-late" })
    }
}
