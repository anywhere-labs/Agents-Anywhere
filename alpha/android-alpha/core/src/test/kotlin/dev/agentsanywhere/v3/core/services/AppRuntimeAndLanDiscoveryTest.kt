@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.generated.LanEndpointSpec
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Deterministic tests for Layer 2 peripheral services #5 ([AppRuntimeService]) and #6
 * ([LanDiscoveryService]), plus [bindAppRuntimeTransitions] application-entry recovery semantics.
 *
 * 1:1 mirror of iOS `AppRuntimeAndLanDiscoveryTests.swift`.
 */
class AppRuntimeAndLanDiscoveryTest {

    @Test
    fun `1 AppRuntimeService enforces explicit tri-state lifecycle, 5-state network, dedup, and zero-leak dispose`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("app-runtime-test", dispatcher = dispatcher)
        val childScope = appScope.fork("child", dispatcher = dispatcher)

        val host = HostRuntimeInfo(
            platform = "android",
            osVersion = "Android 15",
            appVersion = "3.1.0-alpha.1",
            channel = "alpha",
        )
        val runtime = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.UNKNOWN,
            initialNetwork = NetworkConnectivityState.UNKNOWN,
            host = host,
        )

        // Explicit capability semantics: UNKNOWN is NEVER treated as foreground or online/offline.
        assertEquals(AppLifecycleState.UNKNOWN, runtime.snapshot.lifecycle)
        assertFalse(runtime.snapshot.isForeground, "UNKNOWN lifecycle must NOT report isForeground=true")
        assertEquals(NetworkConnectivityState.UNKNOWN, runtime.snapshot.network)
        assertFalse(runtime.snapshot.network.isOnline)
        assertFalse(runtime.snapshot.network.isDefinitelyOffline)
        assertEquals(host, runtime.snapshot.host)

        val lifecycleEvents = mutableListOf<AppLifecycleState>()
        val networkEvents = mutableListOf<NetworkConnectivityState>()

        val disposeLifecycle = runtime.watchLifecycle(childScope) { lifecycleEvents.add(it) }
        val disposeNetwork = runtime.watchNetwork(childScope) { networkEvents.add(it) }
        assertEquals(2, runtime.activeWatcherCount)

        // Lifecycle transitions + dedup.
        runtime.setLifecycle(AppLifecycleState.UNKNOWN) // duplicate -> ignored
        runtime.setLifecycle(AppLifecycleState.FOREGROUND)
        runtime.setLifecycle(AppLifecycleState.FOREGROUND) // duplicate -> ignored
        assertTrue(runtime.snapshot.isForeground)
        runtime.setLifecycle(AppLifecycleState.BACKGROUND)
        assertFalse(runtime.snapshot.isForeground)
        runtime.setLifecycle(AppLifecycleState.UNKNOWN)
        assertFalse(runtime.snapshot.isForeground)

        assertEquals(
            listOf(AppLifecycleState.FOREGROUND, AppLifecycleState.BACKGROUND, AppLifecycleState.UNKNOWN),
            lifecycleEvents,
        )

        // All 5 network states + dedup.
        runtime.setNetwork(NetworkConnectivityState.WIFI)
        runtime.setNetwork(NetworkConnectivityState.WIFI) // duplicate -> ignored
        assertTrue(runtime.snapshot.network.isOnline)
        runtime.setNetwork(NetworkConnectivityState.CELLULAR)
        assertTrue(runtime.snapshot.network.isOnline)
        runtime.setNetwork(NetworkConnectivityState.ETHERNET)
        assertTrue(runtime.snapshot.network.isOnline)
        runtime.setNetwork(NetworkConnectivityState.OFFLINE)
        assertFalse(runtime.snapshot.network.isOnline)
        assertTrue(runtime.snapshot.network.isDefinitelyOffline)
        runtime.setNetwork(NetworkConnectivityState.UNKNOWN)
        assertFalse(runtime.snapshot.network.isOnline)
        assertFalse(runtime.snapshot.network.isDefinitelyOffline)

        assertEquals(
            listOf(
                NetworkConnectivityState.WIFI,
                NetworkConnectivityState.CELLULAR,
                NetworkConnectivityState.ETHERNET,
                NetworkConnectivityState.OFFLINE,
                NetworkConnectivityState.UNKNOWN,
            ),
            networkEvents,
        )

        // Explicit manual disposal detaches cleanly with 0 abort-listener leaks.
        disposeLifecycle()
        assertEquals(1, runtime.activeWatcherCount)
        assertEquals(1, childScope.abortListenerCountForTest)

        // Scope disposal detaches remaining watcher and blocks all late callbacks.
        childScope.dispose()
        assertEquals(0, runtime.activeWatcherCount)
        assertEquals(0, childScope.abortListenerCountForTest)

        runtime.setLifecycle(AppLifecycleState.FOREGROUND)
        runtime.setNetwork(NetworkConnectivityState.WIFI)
        assertEquals(3, lifecycleEvents.size)
        assertEquals(5, networkEvents.size)

        // Registering on an already-disposed scope is a safe no-op.
        disposeNetwork() // idempotent
        runtime.watchLifecycle(childScope) { error("must never fire on disposed scope") }
        assertEquals(0, runtime.activeWatcherCount)

        appScope.dispose()
    }

    @Test
    fun `2 LanDiscoveryService surfaces explicit capability states, peer updates, and cleans up on scope dispose`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("lan-discovery-test", dispatcher = dispatcher)
        val sheetScope = appScope.fork("lan-sheet", dispatcher = dispatcher)

        val discovery = FakeLanDiscoveryService(initialAvailability = LanDiscoveryAvailability.ACTIVE)
        val snapshots = mutableListOf<LanDiscoverySnapshot>()

        discovery.startBrowse(serviceType = LanConstants.MDNS_SERVICE_TYPE, scope = sheetScope) { snap ->
            snapshots.add(snap)
        }
        assertEquals(1, discovery.activeBrowseCount)
        assertEquals(listOf(LanConstants.MDNS_SERVICE_TYPE), discovery.activeServiceTypes)
        assertEquals(1, snapshots.size)
        assertEquals(LanDiscoveryAvailability.ACTIVE, snapshots.last().availability)
        assertTrue(snapshots.last().isSearching)

        // Peer upsert, update, and removal (sorted deterministically by displayName).
        val peerB = LanDiscoveredPeer(
            serviceKey = "studio|_agents-anywhere._tcp.",
            serviceName = "studio",
            deviceId = "dev-studio",
            displayName = "Mac Studio",
            platform = "darwin",
            color = "coral",
            port = 17420,
            endpoints = listOf(LanEndpointSpec(host = "192.168.1.20", port = 17420L, kind = "lan")),
        )
        val peerA = LanDiscoveredPeer(
            serviceKey = "alpha|_agents-anywhere._tcp.",
            serviceName = "alpha",
            deviceId = "dev-alpha",
            displayName = "Alpha Box",
            platform = "linux",
            color = "teal",
            port = 17420,
            endpoints = emptyList(),
        )
        discovery.upsertPeer(peerB)
        discovery.upsertPeer(peerA)
        assertEquals(listOf("Alpha Box", "Mac Studio"), snapshots.last().peers.map { it.displayName })
        assertEquals("alpha.local:17420", peerA.primaryAddressText)
        assertEquals("192.168.1.20:17420", peerB.primaryAddressText)
        assertEquals("alpha.local", peerA.toLanEndpoints().first().host)

        discovery.removePeer(peerA.serviceKey)
        assertEquals(listOf("Mac Studio"), snapshots.last().peers.map { it.displayName })

        // Explicit non-active capability states MUST surface verbatim (never masked as active).
        for (state in listOf(
            LanDiscoveryAvailability.PERMISSION_DENIED,
            LanDiscoveryAvailability.UNSUPPORTED,
            LanDiscoveryAvailability.UNAVAILABLE,
            LanDiscoveryAvailability.UNKNOWN,
            LanDiscoveryAvailability.IDLE,
        )) {
            discovery.setAvailability(state, errorMessage = "state=$state")
            assertEquals(state, snapshots.last().availability)
            assertFalse(snapshots.last().isSearching)
            assertEquals("state=$state", snapshots.last().errorMessage)
        }

        // Disposing sheetScope immediately stops browsing and leaks 0 abort listeners.
        val countBeforeDispose = snapshots.size
        sheetScope.dispose()
        assertEquals(0, discovery.activeBrowseCount)
        assertEquals(0, sheetScope.abortListenerCountForTest)

        discovery.upsertPeer(peerA)
        discovery.setAvailability(LanDiscoveryAvailability.ACTIVE)
        assertEquals(countBeforeDispose, snapshots.size, "Zero late snapshots permitted after scope.dispose()")

        appScope.dispose()
    }

    @Test
    fun `3 mountPeripheralServices resolves appRuntime and lanDiscovery lexically with child shadowing`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("app", dispatcher = dispatcher)
        val rootRuntime = FakeAppRuntimeService()
        val rootDiscovery = FakeLanDiscoveryService()

        mountPeripheralServices(
            scope = appScope,
            http = MockHttpService(),
            secretStore = InMemorySecretStoreService(),
            clock = FakeClockService(),
            kvStorage = InMemoryKvStorage(),
            appRuntime = rootRuntime,
            lanDiscovery = rootDiscovery,
        )

        assertSame(rootRuntime, appScope.require(PeripheralKeys.appRuntime))
        assertSame(rootDiscovery, appScope.require(PeripheralKeys.lanDiscovery))

        // Child scope inherits root services and supports lexical shadowing.
        val child = appScope.fork("sheet", dispatcher = dispatcher)
        assertSame(rootRuntime, child.require(PeripheralKeys.appRuntime))
        assertSame(rootDiscovery, child.require(PeripheralKeys.lanDiscovery))

        val overrideDiscovery = FakeLanDiscoveryService(initialAvailability = LanDiscoveryAvailability.PERMISSION_DENIED)
        child.provide(PeripheralKeys.lanDiscovery, overrideDiscovery)
        assertSame(overrideDiscovery, child.require(PeripheralKeys.lanDiscovery))
        assertSame(rootDiscovery, appScope.require(PeripheralKeys.lanDiscovery))

        appScope.dispose()
    }

    @Test
    fun `4 bindAppRuntimeTransitions drives foreground resume, offline-to-online recovery, debounce, and dispose cleanup`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val clock = FakeClockService(initialNowMs = 1_775_000_000_000L)

        // Policy A: AFTER_OFFLINE_ONLY (Android)
        val scopeA = Scope.root("runtime-android-policy", dispatcher = dispatcher)
        val runtimeA = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.UNKNOWN,
            initialNetwork = NetworkConnectivityState.UNKNOWN,
        )
        val fgFlags = mutableListOf<Boolean>()
        val bgCount = AtomicInteger(0)
        val recoverCountA = AtomicInteger(0)

        bindAppRuntimeTransitions(
            scope = scopeA,
            runtime = runtimeA,
            clock = clock,
            recoveryPolicy = NetworkRecoveryPolicy.AFTER_OFFLINE_ONLY,
            networkDebounceMs = 0L,
            dispatcher = dispatcher,
            onForeground = { fromBg -> fgFlags.add(fromBg) },
            onBackground = { bgCount.incrementAndGet() },
            onNetworkRecovered = { recoverCountA.incrementAndGet() },
        )

        // Cold start UNKNOWN -> FOREGROUND reports returnedFromBackground=false; UNKNOWN -> WIFI emits 0 recoveries.
        runtimeA.setLifecycle(AppLifecycleState.FOREGROUND)
        runtimeA.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(listOf(false), fgFlags)
        assertEquals(0, recoverCountA.get())

        // Transport handoff WIFI -> CELLULAR without offline does not trigger AFTER_OFFLINE_ONLY.
        runtimeA.setNetwork(NetworkConnectivityState.CELLULAR)
        advanceUntilIdle()
        assertEquals(0, recoverCountA.get())

        // OFFLINE -> WIFI triggers recovery exactly once.
        runtimeA.setNetwork(NetworkConnectivityState.OFFLINE)
        runtimeA.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(1, recoverCountA.get())

        // BACKGROUND -> UNKNOWN -> FOREGROUND reports returnedFromBackground=true; UNKNOWN itself emits nothing.
        runtimeA.setLifecycle(AppLifecycleState.BACKGROUND)
        runtimeA.setLifecycle(AppLifecycleState.UNKNOWN)
        assertEquals(1, bgCount.get())
        assertEquals(1, fgFlags.size)
        runtimeA.setLifecycle(AppLifecycleState.FOREGROUND)
        assertEquals(listOf(false, true), fgFlags)

        scopeA.dispose()
        assertEquals(0, runtimeA.activeWatcherCount)

        // Policy B: ON_ONLINE_TRANSITION with 350ms FakeClock debounce (iOS parity)
        val scopeB = Scope.root("runtime-ios-policy", dispatcher = dispatcher)
        val runtimeB = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.FOREGROUND,
            initialNetwork = NetworkConnectivityState.UNKNOWN,
        )
        val recoverCountB = AtomicInteger(0)
        bindAppRuntimeTransitions(
            scope = scopeB,
            runtime = runtimeB,
            clock = clock,
            recoveryPolicy = NetworkRecoveryPolicy.ON_ONLINE_TRANSITION,
            networkDebounceMs = 350L,
            dispatcher = dispatcher,
            onForeground = {},
            onBackground = {},
            onNetworkRecovered = { recoverCountB.incrementAndGet() },
        )

        // Initial UNKNOWN -> WIFI only seeds baseline (0 recoveries).
        runtimeB.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(0, clock.pendingSleepCount)

        // Rapid WIFI -> OFFLINE -> CELLULAR -> WIFI coalesces into ONE 350ms debounced recovery.
        runtimeB.setNetwork(NetworkConnectivityState.OFFLINE)
        runtimeB.setNetwork(NetworkConnectivityState.CELLULAR)
        advanceUntilIdle()
        clock.advanceBy(200L)
        runtimeB.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(0, recoverCountB.get())
        clock.advanceBy(349L)
        advanceUntilIdle()
        assertEquals(0, recoverCountB.get())
        clock.advanceBy(1L)
        advanceUntilIdle()
        assertEquals(1, recoverCountB.get())

        // Entering BACKGROUND or disposing scope cancels any pending debounce sleep immediately.
        runtimeB.setNetwork(NetworkConnectivityState.CELLULAR)
        advanceUntilIdle()
        assertEquals(1, clock.pendingSleepCount)
        runtimeB.setLifecycle(AppLifecycleState.BACKGROUND)
        advanceUntilIdle()
        assertEquals(0, clock.pendingSleepCount)

        runtimeB.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(1, clock.pendingSleepCount)
        scopeB.dispose()
        advanceUntilIdle()
        assertEquals(0, clock.pendingSleepCount)
        assertEquals(0, runtimeB.activeWatcherCount)
        assertEquals(1, recoverCountB.get())
    }

    @Test
    fun `5 LanDiscoverySessionTracker clears peers on stop and drops stale-generation late callbacks`() {
        val tracker = LanDiscoverySessionTracker(deduplicateByDeviceOrAddress = true)
        val (gen1, start1) = tracker.beginSession()
        assertTrue(tracker.isActive)
        assertTrue(tracker.isCurrent(gen1))
        assertEquals(LanDiscoveryAvailability.ACTIVE, start1.availability)
        assertTrue(start1.peers.isEmpty())

        val peer1 = LanDiscoveredPeer(
            serviceKey = "mac|_agents-anywhere._tcp.",
            serviceName = "mac",
            deviceId = "dev-mac",
            displayName = "MacBook",
            port = 17420,
            endpoints = listOf(LanEndpointSpec(host = "192.168.1.10", port = 17420L, kind = "lan")),
        )
        val upsert1 = tracker.upsertPeer(gen1, "mac", peer1)
        assertEquals(1, upsert1?.peers?.size)
        assertEquals(1, tracker.cachedPeerCount)

        // Stopping clears cached peers and bumps generation.
        val stopSnap = tracker.endSession(emitIdle = true)
        assertFalse(tracker.isActive)
        assertFalse(tracker.isCurrent(gen1))
        assertEquals(0, tracker.cachedPeerCount)
        assertEquals(LanDiscoveryAvailability.IDLE, stopSnap?.availability)
        assertTrue(stopSnap!!.peers.isEmpty())

        // Late callbacks from gen1 after stop MUST emit zero snapshots and leave cache empty.
        assertEquals(null, tracker.upsertPeer(gen1, "mac", peer1))
        assertEquals(null, tracker.removePeer(gen1, "mac"))
        assertEquals(
            null,
            tracker.updatePeerEndpoints(
                gen1,
                "mac",
                listOf(LanEndpointSpec(host = "192.168.1.99", port = 17420L, kind = "lan")),
            ),
        )
        assertEquals(null, tracker.updateStatus(gen1, LanDiscoveryAvailability.ACTIVE, null))
        assertEquals(null, tracker.failSession(gen1, LanDiscoveryAvailability.UNAVAILABLE, "stale"))
        assertEquals(0, tracker.cachedPeerCount)

        // Restarting starts gen2; late gen1 callbacks cannot pollute or delete gen2 peers.
        val (gen2, start2) = tracker.beginSession()
        assertTrue(gen2 > gen1)
        assertTrue(start2.peers.isEmpty())

        val freshPeer = LanDiscoveredPeer(
            serviceKey = "mac|_agents-anywhere._tcp.",
            serviceName = "mac",
            deviceId = "dev-mac",
            displayName = "MacBook Fresh",
            port = 17420,
            endpoints = emptyList(),
        )
        assertEquals(listOf("MacBook Fresh"), tracker.upsertPeer(gen2, "mac", freshPeer)?.peers?.map { it.displayName })

        assertEquals(null, tracker.removePeer(gen1, "mac"))
        assertEquals(
            null,
            tracker.updatePeerEndpoints(
                gen1,
                "mac",
                listOf(LanEndpointSpec(host = "10.0.0.99", port = 17420L, kind = "lan")),
            ),
        )
        assertEquals(null, tracker.upsertPeer(gen1, "stale", peer1))
        assertEquals(null, tracker.failSession(gen1, LanDiscoveryAvailability.UNAVAILABLE, "stale"))
        assertTrue(tracker.isActive)
        assertEquals(1, tracker.cachedPeerCount)
        assertTrue(tracker.existingEndpoints(gen2, "mac").isEmpty())

        // Failure in current generation clears peers and blocks any further gen2 callbacks.
        val failSnap = tracker.failSession(gen2, LanDiscoveryAvailability.UNAVAILABLE, "nsd error")
        assertEquals(LanDiscoveryAvailability.UNAVAILABLE, failSnap?.availability)
        assertEquals("nsd error", failSnap?.errorMessage)
        assertFalse(tracker.isActive)
        assertEquals(0, tracker.cachedPeerCount)
        assertEquals(null, tracker.upsertPeer(gen2, "mac", freshPeer))
    }

    @Test
    fun `6 AppRuntimeStateHub close detaches watchers and ignores late lifecycle and network updates`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("runtime-close-test", dispatcher = dispatcher)
        val childScope = appScope.fork("live-child", dispatcher = dispatcher)
        val hub = AppRuntimeStateHub(
            initialLifecycle = AppLifecycleState.UNKNOWN,
            initialNetwork = NetworkConnectivityState.UNKNOWN,
        )

        val lifecycleEvents = mutableListOf<AppLifecycleState>()
        val networkEvents = mutableListOf<NetworkConnectivityState>()
        hub.watchLifecycle(childScope) { lifecycleEvents.add(it) }
        hub.watchNetwork(childScope) { networkEvents.add(it) }
        assertEquals(2, hub.activeWatcherCount)
        assertEquals(2, childScope.abortListenerCountForTest)

        hub.updateLifecycle(AppLifecycleState.FOREGROUND)
        hub.updateNetwork(NetworkConnectivityState.WIFI)
        assertEquals(listOf(AppLifecycleState.FOREGROUND), lifecycleEvents)
        assertEquals(listOf(NetworkConnectivityState.WIFI), networkEvents)

        // Closing hub (on appScope dispose -> detach) cleans up watchers & abort listeners and blocks late callbacks.
        hub.close()
        assertTrue(hub.isClosed)
        assertEquals(0, hub.activeWatcherCount)
        assertEquals(0, childScope.abortListenerCountForTest)

        hub.updateLifecycle(AppLifecycleState.BACKGROUND)
        hub.updateNetwork(NetworkConnectivityState.OFFLINE)
        assertEquals(AppLifecycleState.FOREGROUND, hub.snapshot.lifecycle)
        assertEquals(NetworkConnectivityState.WIFI, hub.snapshot.network)
        assertEquals(1, lifecycleEvents.size)
        assertEquals(1, networkEvents.size)

        // Registering new watchers on a closed hub is a safe no-op with zero leaked abort listeners.
        hub.watchNetwork(childScope) { networkEvents.add(it) }
        assertEquals(0, hub.activeWatcherCount)
        assertEquals(0, childScope.abortListenerCountForTest)

        appScope.dispose()
    }
}
