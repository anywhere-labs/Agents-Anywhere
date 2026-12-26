package dev.agentsanywhere.v3.core.kernel

import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeLanDiscoveryService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemoryCacheStorage
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.services.LanDiscoveredPeer
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * 100% headless JVM end-to-end integration tests for pure Core [AppKernel] using exclusively
 * pure-memory Fake Layer 2 drivers (0 Android `Context`, 0 UI, 0 network, 0 wall-clock sleep).
 *
 * 1:1 symmetric with iOS `AAClientCoreTests/AppKernelIntegrationTests.swift`.
 */
class AppKernelIntegrationTest {

    private data class Harness(
        val http: MockHttpService,
        val secretStore: InMemorySecretStoreService,
        val secureStore: InMemorySecureStore,
        val clock: FakeClockService,
        val kvStorage: InMemoryKvStorage,
        val appRuntime: FakeAppRuntimeService,
        val lanDiscovery: FakeLanDiscoveryService,
        val cacheStorage: InMemoryCacheStorage,
        val notification: FakeNotificationService,
        val factoryInvoked: AtomicBoolean,
        val kernel: AppKernel,
    )

    private fun createHarness(
        seedDeviceKv: Map<String, KvValue> = emptyMap(),
    ): Harness {
        val http = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val secureStore = InMemorySecureStore()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val kvStorage = InMemoryKvStorage().apply {
            if (seedDeviceKv.isNotEmpty()) {
                seed(LocalConfigService.DEVICE_NAMESPACE, seedDeviceKv)
            }
        }
        val appRuntime = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.FOREGROUND,
            initialNetwork = NetworkConnectivityState.WIFI,
        )
        val lanDiscovery = FakeLanDiscoveryService()
        val cacheStorage = InMemoryCacheStorage()
        val notification = FakeNotificationService(clock = clock)
        val factoryInvoked = AtomicBoolean(false)

        val kernel = AppKernel(
            drivers = AppKernelDrivers(
                http = http,
                secretStore = secretStore,
                secureStore = secureStore,
                clock = clock,
                kvStorage = kvStorage,
                appRuntime = appRuntime,
                lanDiscovery = lanDiscovery,
                cacheStorage = cacheStorage,
                notificationFactory = { rootScope, auth, dedup ->
                    assertFalse(rootScope.isDisposed)
                    assertNotNull(auth)
                    assertNotNull(dedup)
                    factoryInvoked.set(true)
                    notification
                },
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        return Harness(
            http = http,
            secretStore = secretStore,
            secureStore = secureStore,
            clock = clock,
            kvStorage = kvStorage,
            appRuntime = appRuntime,
            lanDiscovery = lanDiscovery,
            cacheStorage = cacheStorage,
            notification = notification,
            factoryInvoked = factoryInvoked,
            kernel = kernel,
        )
    }

    private fun tokenResponse(
        userId: String,
        email: String,
        accessToken: String = "at-$userId",
        refreshToken: String = "rt-$userId",
    ): HttpResponse = HttpResponse(
        status = 200,
        body = """
            {
              "access_token": "$accessToken",
              "refresh_token": "$refreshToken",
              "expires_in": 300,
              "client_id": "android-kernel-test",
              "user": {
                "id": "$userId",
                "email": "$email",
                "display_name": "$userId",
                "role": "admin"
              }
            }
        """.trimIndent().encodeToByteArray(),
    )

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
    fun `1 cold-start assembly resolves all 8 peripheral services and 6 appScope core domains`() = runBlocking {
        val h = createHarness()
        val k = h.kernel
        try {
            assertTrue(h.factoryInvoked.get(), "notificationFactory must be invoked during AppKernel assembly")
            assertFalse(k.appScope.isDisposed)
            assertEquals("app", k.appScope.name)

            // All 8 Layer 2 peripheral services resolve identically from appScope.
            assertSame(h.http, k.appScope.require(PeripheralKeys.http))
            assertSame(h.secretStore, k.appScope.require(PeripheralKeys.secretStore))
            assertSame(h.clock, k.appScope.require(PeripheralKeys.clock))
            assertSame(h.kvStorage, k.appScope.require(PeripheralKeys.kvStorage))
            assertSame(h.appRuntime, k.appScope.require(PeripheralKeys.appRuntime))
            assertSame(h.lanDiscovery, k.appScope.require(PeripheralKeys.lanDiscovery))
            assertSame(h.cacheStorage, k.appScope.require(PeripheralKeys.cacheStorage))
            assertSame(h.notification, k.appScope.require(PeripheralKeys.notification))

            // All 6 appScope Layer 4 core domains + LanTopologyEngine + WorkspaceSyncEngine resolve cleanly.
            assertSame(k.accountSession, k.appScope.require(DomainKeys.accountSession))
            assertSame(k.deviceTopology, k.appScope.require(DomainKeys.deviceTopology))
            assertSame(k.deviceTrust, k.appScope.require(DomainKeys.deviceTrust))
            assertSame(k.workspaceSync, k.appScope.require(DomainKeys.workspaceSync))
            assertSame(k.conversationSync, k.appScope.require(DomainKeys.conversationSync))
            assertSame(k.localConfig, k.appScope.require(DomainKeys.localConfig))
            assertNotNull(k.lanTopology)
            assertTrue(k.lanTopology.snapshot.revision >= 1L)
            assertNotNull(k.workspaceSyncEngine)
            assertTrue(k.workspaceSyncEngine.snapshot.mergedSessions.isEmpty())
            assertEquals(1, k.workspaceSyncEngine.activeWatcherCount)
            assertNotNull(k.accountLifecycle)
            assertEquals(0, k.accountLifecycle.activeWatcherCount)
            assertNotNull(k.notificationEngine)
            assertEquals(0, k.notificationEngine.activeWatcherCount)
        } finally {
            k.dispose()
        }
    }

    @Test
    fun `2 config hydration, v0-to-v1 migration, lexical account shadowing, and cross-account isolation`() = runBlocking {
        val h = createHarness(
            seedDeviceKv = mapOf(
                "appearance" to KvValue.StringValue("dark"),
                "aa.v3.notifySharedActivity" to KvValue.BoolValue(true),
            ),
        )
        val k = h.kernel
        try {
            k.hydrateConfig()
            k.localConfig.flush()
            assertEquals("dark", k.localConfig.get(ClientConfigKeys.uiAppearance))
            assertEquals(1, k.localConfig.schemaVersion())
            assertEquals(
                KvValue.Int64Value(1L),
                h.kvStorage.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
            )

            // Sign in Account A and bind lexical account config.
            h.http.enqueue(tokenResponse(userId = "user-a", email = "a@example.com"))
            k.accountSession.signInLocal("https://control.example", "a@example.com", "pw")
            val scopeA = assertNotNull(k.accountSession.currentAccountScope)
            val keyA = assertNotNull(k.accountSession.accountScopeKey)
            val resA = k.bindAccountResources(accountId = keyA, accountScopeKey = keyA, accountScope = scopeA)

            val resolvedInScopeA = scopeA.require(DomainKeys.localConfig)
            assertNotSame(k.localConfig, resolvedInScopeA)
            assertSame(resolvedInScopeA, k.currentAccountConfig)
            assertSame(resolvedInScopeA, resA.config)
            // Account A inherits legacy shared-activity flag once, and stores its own device colors.
            assertTrue(resolvedInScopeA.get(ClientConfigKeys.notificationsSharedActivity))
            resolvedInScopeA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "crimson"))
            k.localConfig.flush()

            // Switch to Account B: strictly isolated from Account A's colors & claimed legacy key.
            h.http.enqueue(tokenResponse(userId = "user-b", email = "b@example.com"))
            k.accountSession.signInLocal("https://control.example", "b@example.com", "pw")
            val scopeB = assertNotNull(k.accountSession.currentAccountScope)
            val keyB = assertNotNull(k.accountSession.accountScopeKey)
            k.bindAccountResources(accountId = keyB, accountScopeKey = keyB, accountScope = scopeB)

            val resolvedInScopeB = scopeB.require(DomainKeys.localConfig)
            assertTrue(resolvedInScopeB.get(ClientConfigKeys.workspaceSharedDeviceColors).isEmpty())
            assertFalse(resolvedInScopeB.get(ClientConfigKeys.notificationsSharedActivity))
            resolvedInScopeB.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "ocean"))
            k.localConfig.flush()

            // Re-signing into Account A restores Account A's isolated config without bleed from B.
            h.http.enqueue(tokenResponse(userId = "user-a", email = "a@example.com"))
            k.accountSession.signInLocal("https://control.example", "a@example.com", "pw")
            val scopeA2 = assertNotNull(k.accountSession.currentAccountScope)
            k.bindAccountResources(accountId = keyA, accountScopeKey = keyA, accountScope = scopeA2)
            assertEquals(
                mapOf("dev-1" to "crimson"),
                scopeA2.require(DomainKeys.localConfig).get(ClientConfigKeys.workspaceSharedDeviceColors),
            )
        } finally {
            k.dispose()
        }
    }

    @Test
    fun `3 account lifecycle transitions cascade-dispose scopes and isolate caches including colliding IDs`() = runBlocking {
        val h = createHarness()
        val k = h.kernel
        try {
            // 1) Cloud Account A
            h.http.enqueue(tokenResponse(userId = "a:b", email = "ab@example.com"))
            k.accountSession.signInLocal("https://control.example", "ab@example.com", "pw")
            val scopeA = assertNotNull(k.accountSession.currentAccountScope)
            val keyA = assertNotNull(k.accountSession.accountScopeKey)
            val resA = k.bindAccountResources(accountId = keyA, accountScopeKey = keyA, accountScope = scopeA)

            k.deviceTopology.setCloudDevices(listOf(CloudDeviceInput(deviceId = "dev-alpha", online = true)))
            val devScopeA = assertNotNull(k.deviceTopology.deviceScope("dev-alpha"))
            assertFalse(devScopeA.isDisposed)
            resA.cache.saveDevices(listOf(sampleDevice("dev-alpha", "Alpha Mac")))
            assertEquals(listOf("dev-alpha"), resA.cache.devices().map { it.id })

            // Verify colliding-character IDs ("a:b" vs "a_b") NEVER alias in cache namespace.
            assertNotEquals(k.accountCacheNamespace("a:b"), k.accountCacheNamespace("a_b"))
            val cacheColon = k.accountCache("a:b")
            val cacheUnderscore = k.accountCache("a_b")
            cacheColon.saveDevices(listOf(sampleDevice("dev-colon", "Colon")))
            cacheUnderscore.saveDevices(listOf(sampleDevice("dev-under", "Under")))
            assertEquals(listOf("dev-colon"), cacheColon.devices().map { it.id })
            assertEquals(listOf("dev-under"), cacheUnderscore.devices().map { it.id })

            // 2) Switch to Cloud Account B ("a_b"): old accountScope & deviceScope cascade-dispose.
            h.http.enqueue(tokenResponse(userId = "a_b", email = "au@example.com"))
            k.accountSession.signInLocal("https://control.example", "au@example.com", "pw")
            val scopeB = assertNotNull(k.accountSession.currentAccountScope)
            val keyB = assertNotNull(k.accountSession.accountScopeKey)
            val resB = k.bindAccountResources(accountId = keyB, accountScopeKey = keyB, accountScope = scopeB)

            assertTrue(scopeA.isDisposed, "Previous accountScope A must cascade-dispose on switch to B")
            assertTrue(devScopeA.isDisposed, "Device scope mounted under accountScope A must cascade-dispose")
            assertNotEquals(resA.cacheNamespace, resB.cacheNamespace)
            assertTrue(resB.cache.devices().isEmpty(), "Account B cache must not see Account A devices")
            resB.cache.saveDevices(listOf(sampleDevice("dev-beta", "Beta Linux")))
            assertEquals(listOf("dev-alpha"), resA.cache.devices().map { it.id })

            // 3) Sign out -> LAN mode: Account B scope disposes, account config unbinds, LAN cache isolated.
            h.http.enqueue(HttpResponse(status = 200, body = "{}".encodeToByteArray()))
            k.accountSession.signOut()
            assertTrue(scopeB.isDisposed)
            val lanDecision = k.accountSession.enterLanMode()
            assertEquals(AccountLifecycleStatus.Lan, lanDecision.snapshot.status)
            val lanScope = assertNotNull(k.accountSession.currentAccountScope)
            val resLan = k.bindAccountResources(accountId = null, accountScopeKey = "__lan__", accountScope = lanScope)

            assertNull(k.localConfig.currentAccountId)
            assertSame(k.localConfig, k.currentAccountConfig)
            assertTrue(resLan.cache.devices().isEmpty(), "LAN cache must stay isolated from Account A and B")
            resLan.cache.saveDevices(listOf(sampleDevice("dev-lan", "LAN Box")))
            assertEquals(listOf("dev-lan"), resLan.cache.devices().map { it.id })
            assertEquals(listOf("dev-alpha"), resA.cache.devices().map { it.id })
            assertEquals(listOf("dev-beta"), resB.cache.devices().map { it.id })
        } finally {
            k.dispose()
        }
    }

    @Test
    fun `4 idempotent dispose unregisters all watchers, flushes config, cancels tasks, and blocks late callbacks`() = runBlocking {
        val h = createHarness()
        val k = h.kernel

        val lifecycleEvents = AtomicInteger(0)
        val networkEvents = AtomicInteger(0)
        val lanEvents = AtomicInteger(0)
        val pushTokenEvents = AtomicInteger(0)
        val topologyEvents = AtomicInteger(0)
        val workspaceSyncEvents = AtomicInteger(0)
        val accountLifecycleEvents = AtomicInteger(0)
        val notificationPolicyEvents = AtomicInteger(0)

        h.appRuntime.watchLifecycle(k.appScope) { lifecycleEvents.incrementAndGet() }
        h.appRuntime.watchNetwork(k.appScope) { networkEvents.incrementAndGet() }
        h.lanDiscovery.startBrowse(scope = k.appScope) { lanEvents.incrementAndGet() }
        h.notification.watchPushToken(k.appScope) { pushTokenEvents.incrementAndGet() }
        k.lanTopology.watch(k.appScope) { topologyEvents.incrementAndGet() }
        k.workspaceSyncEngine.watch(k.appScope) { workspaceSyncEvents.incrementAndGet() }
        k.accountLifecycle.watch(k.appScope) { accountLifecycleEvents.incrementAndGet() }
        k.notificationEngine.watch(k.appScope) { notificationPolicyEvents.incrementAndGet() }

        assertEquals(2, h.appRuntime.activeWatcherCount)
        assertEquals(1, h.lanDiscovery.activeBrowseCount)
        assertEquals(2, h.notification.activePushTokenWatcherCount)
        assertEquals(1, k.lanTopology.activeWatcherCount)
        assertEquals(2, k.workspaceSyncEngine.activeWatcherCount)
        assertEquals(1, k.accountLifecycle.activeWatcherCount)
        assertEquals(1, k.notificationEngine.activeWatcherCount)

        // Launch a long-lived child task on appScope to confirm deterministic cancellation on dispose().
        val taskStarted = CompletableDeferred<Unit>()
        val taskCancelled = AtomicBoolean(false)
        val longTask = k.appScope.launch {
            taskStarted.complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                taskCancelled.set(true)
                throw e
            }
        }
        taskStarted.await()

        // Mutate config without manually calling flush(); kernel.dispose() must flush durably.
        k.localConfig.set(ClientConfigKeys.uiAppearance, "light")

        // Dispose twice to verify strict idempotency.
        k.dispose()
        k.dispose()

        assertTrue(k.appScope.isDisposed)
        assertTrue(k.ioScope.isDisposed)
        assertTrue(k.usageScope.isDisposed)
        assertTrue(longTask.isCancelled)
        assertTrue(taskCancelled.get(), "Child coroutine tethered to appScope must be cancelled on dispose")
        assertEquals(0, h.appRuntime.activeWatcherCount)
        assertEquals(0, h.lanDiscovery.activeBrowseCount)
        assertEquals(0, h.notification.activePushTokenWatcherCount)
        assertEquals(0, k.lanTopology.activeWatcherCount)
        assertEquals(0, k.workspaceSyncEngine.activeWatcherCount)
        assertEquals(0, k.accountLifecycle.activeWatcherCount)
        assertEquals(0, k.notificationEngine.activeWatcherCount)

        // Post-dispose mutations on all fake drivers must deliver ZERO late callbacks.
        val beforeLifecycle = lifecycleEvents.get()
        val beforeNetwork = networkEvents.get()
        val beforeLan = lanEvents.get()
        val beforeToken = pushTokenEvents.get()
        val beforeTopology = topologyEvents.get()
        val beforeWorkspaceSync = workspaceSyncEvents.get()
        val beforeAccountLifecycle = accountLifecycleEvents.get()
        val beforeNotificationPolicy = notificationPolicyEvents.get()

        h.appRuntime.setLifecycle(AppLifecycleState.BACKGROUND)
        h.appRuntime.setNetwork(NetworkConnectivityState.OFFLINE)
        h.lanDiscovery.upsertPeer(
            LanDiscoveredPeer(
                serviceKey = "late-peer",
                serviceName = "Late Peer",
                displayName = "Late Peer",
                port = 8443,
            ),
        )
        h.notification.emitPushToken(PushTokenUpdate(provider = PushTokenProviderKind.JPUSH, token = "late-token"))
        k.lanTopology.recomputeUnifiedDevices()
        k.workspaceSyncEngine.setDevicesLoaded(true)
        k.accountLifecycle.recordServerWebOrigin("https://late.example", "https://late.example")
        k.notificationEngine.updateNotifySound(false)

        assertEquals(beforeLifecycle, lifecycleEvents.get())
        assertEquals(beforeNetwork, networkEvents.get())
        assertEquals(beforeLan, lanEvents.get())
        assertEquals(beforeToken, pushTokenEvents.get())
        assertEquals(beforeTopology, topologyEvents.get())
        assertEquals(beforeWorkspaceSync, workspaceSyncEvents.get())
        assertEquals(beforeAccountLifecycle, accountLifecycleEvents.get())
        assertEquals(beforeNotificationPolicy, notificationPolicyEvents.get())

        // Unflushed config mutation was durably flushed to backing InMemoryKvStorage during dispose().
        assertEquals(
            KvValue.StringValue("light"),
            h.kvStorage.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiAppearance.id),
        )
    }
}
