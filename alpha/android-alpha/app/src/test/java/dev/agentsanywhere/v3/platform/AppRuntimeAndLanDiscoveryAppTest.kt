@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.agentsanywhere.v3.platform

import dev.agentsanywhere.v3.core.generated.LanEndpointSpec
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanAntiDetourDecision
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.AppRuntimeStateHub
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeLanDiscoveryService
import dev.agentsanywhere.v3.core.services.LanDiscoveredPeer
import dev.agentsanywhere.v3.core.services.LanDiscoveryAvailability
import dev.agentsanywhere.v3.core.services.LanDiscoverySessionTracker
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure JVM application-entry behavioral tests for Android's [AppRuntimeWiring],
 * [AndroidAppRuntimeService] transport classification, and [LanNsdDiscovery] capability mapping.
 */
class AppRuntimeAndLanDiscoveryAppTest {

    @Test
    fun appRuntimeWiringDrivesForegroundBackgroundAndOfflineRecoveryViaFakeRuntime() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("android-app-entry", dispatcher = dispatcher)
        val runtime = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.UNKNOWN,
            initialNetwork = NetworkConnectivityState.UNKNOWN,
        )
        val clock = FakeClockService()
        val discovery = FakeLanDiscoveryService(initialAvailability = LanDiscoveryAvailability.ACTIVE)

        mountPeripheralServices(
            scope = appScope,
            http = MockHttpService(),
            secretStore = InMemorySecretStoreService(),
            clock = clock,
            appRuntime = runtime,
            lanDiscovery = discovery,
        )

        val fgCalls = mutableListOf<Boolean>()
        val bgCalls = AtomicInteger(0)
        val networkRecoveredCalls = AtomicInteger(0)

        AppRuntimeWiring.attach(
            appScope = appScope,
            runtime = appScope.require(PeripheralKeys.appRuntime),
            clock = clock,
            dispatcher = dispatcher,
            host = AppRuntimeLifecycleHost(
                onForeground = { fromBg -> fgCalls.add(fromBg) },
                onBackground = { bgCalls.incrementAndGet() },
                onNetworkAvailable = { networkRecoveredCalls.incrementAndGet() },
            ),
        )

        // Initial cold start foreground + initial Wi-Fi snapshot do not falsely trigger reconnect.
        runtime.setLifecycle(AppLifecycleState.FOREGROUND)
        runtime.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(listOf(false), fgCalls)
        assertEquals(0, networkRecoveredCalls.get())

        // Background -> Foreground reports returnedFromBackground = true.
        runtime.setLifecycle(AppLifecycleState.BACKGROUND)
        runtime.setLifecycle(AppLifecycleState.FOREGROUND)
        assertEquals(1, bgCalls.get())
        assertEquals(listOf(false, true), fgCalls)

        // Offline -> Cellular triggers network recovery once.
        runtime.setNetwork(NetworkConnectivityState.OFFLINE)
        runtime.setNetwork(NetworkConnectivityState.CELLULAR)
        advanceUntilIdle()
        assertEquals(1, networkRecoveredCalls.get())

        // Disposing appScope cleans up all watchers and stops late callbacks.
        appScope.dispose()
        assertEquals(0, runtime.activeWatcherCount)
        runtime.setNetwork(NetworkConnectivityState.OFFLINE)
        runtime.setNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(1, networkRecoveredCalls.get())
    }

    @Test
    fun androidAppRuntimeTransportMappingCoversAllFiveStates() {
        assertEquals(
            NetworkConnectivityState.OFFLINE,
            AndroidAppRuntimeService.mapTransportFlags(
                hasActiveNetwork = false,
                hasWifi = true,
                hasCellular = true,
                hasEthernet = true,
            ),
        )
        assertEquals(
            NetworkConnectivityState.WIFI,
            AndroidAppRuntimeService.mapTransportFlags(
                hasActiveNetwork = true,
                hasWifi = true,
                hasCellular = true,
                hasEthernet = false,
            ),
        )
        assertEquals(
            NetworkConnectivityState.ETHERNET,
            AndroidAppRuntimeService.mapTransportFlags(
                hasActiveNetwork = true,
                hasWifi = false,
                hasCellular = false,
                hasEthernet = true,
            ),
        )
        assertEquals(
            NetworkConnectivityState.CELLULAR,
            AndroidAppRuntimeService.mapTransportFlags(
                hasActiveNetwork = true,
                hasWifi = false,
                hasCellular = true,
                hasEthernet = false,
            ),
        )
        assertEquals(
            NetworkConnectivityState.UNKNOWN,
            AndroidAppRuntimeService.mapTransportFlags(
                hasActiveNetwork = true,
                hasWifi = false,
                hasCellular = false,
                hasEthernet = false,
            ),
        )
    }

    @Test
    fun lanNsdFailureClassificationAndAntiDetourPeerOverloadHold() {
        val (permAvail, permMsg) = LanNsdDiscovery.classifyFailure(SecurityException("denied"))
        assertEquals(LanDiscoveryAvailability.PERMISSION_DENIED, permAvail)
        assertTrue(permMsg.contains("权限"))

        val (unsupAvail, _) = LanNsdDiscovery.classifyFailure(UnsupportedOperationException("no nsd"))
        assertEquals(LanDiscoveryAvailability.UNSUPPORTED, unsupAvail)

        val (unavailAvail, _) = LanNsdDiscovery.classifyFailure(IllegalStateException("wifi down"))
        assertEquals(LanDiscoveryAvailability.UNAVAILABLE, unavailAvail)

        assertEquals("_agents-anywhere._tcp.", LanNsdDiscovery.normalizeServiceType("_agents-anywhere._tcp"))

        val peer = LanDiscoveredPeer(
            serviceKey = "mac|_agents-anywhere._tcp.",
            serviceName = "mac",
            deviceId = "dev-cloud-1",
            displayName = "Mac",
            port = 17420,
            endpoints = listOf(LanEndpointSpec(host = "192.168.1.9", port = 17420L, kind = "lan")),
            cloudDeviceId = "dev-cloud-1",
        )
        val cloudDevice = ListDevicesResponseDeviceRecord(
            id = "dev-cloud-1",
            name = "Mac",
            color = null,
            platform = "darwin",
            connectorVersion = "3.0.0",
            modeHint = "encrypted",
            presence = "online",
            createdAt = "2026-01-01T00:00:00Z",
            lastSeenAt = "2026-01-01T00:00:00Z",
        )
        val decision = LanAntiDetour.checkDiscoveredForDirectAdd(
            discovered = peer,
            cloudDevices = listOf(cloudDevice),
            directLanPeers = emptyList(),
        )
        assertTrue(decision is LanAntiDetourDecision.BlockedAlreadyInList)
    }

    @Test
    fun appRuntimeHubCloseAndLanSessionTrackerBlockLateCallbacksAfterDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("android-stale-guard", dispatcher = dispatcher)
        val hub = AppRuntimeStateHub(
            initialLifecycle = AppLifecycleState.FOREGROUND,
            initialNetwork = NetworkConnectivityState.WIFI,
        )
        val clock = FakeClockService()
        val recoverCount = AtomicInteger(0)

        AppRuntimeWiring.attach(
            appScope = appScope,
            runtime = hub,
            clock = clock,
            dispatcher = dispatcher,
            host = AppRuntimeLifecycleHost(
                onForeground = {},
                onBackground = {},
                onNetworkAvailable = { recoverCount.incrementAndGet() },
            ),
        )
        appScope.effect { hub.close() }

        hub.updateNetwork(NetworkConnectivityState.OFFLINE)
        hub.updateNetwork(NetworkConnectivityState.CELLULAR)
        advanceUntilIdle()
        assertEquals(1, recoverCount.get())

        // Simulate appScope.dispose() -> AndroidAppRuntimeService.detach() -> hub.close() + late ConnectivityManager callback.
        appScope.dispose()
        assertTrue(hub.isClosed)
        assertEquals(0, hub.activeWatcherCount)

        hub.updateNetwork(NetworkConnectivityState.OFFLINE)
        hub.updateNetwork(NetworkConnectivityState.WIFI)
        advanceUntilIdle()
        assertEquals(NetworkConnectivityState.CELLULAR, hub.snapshot.network)
        assertEquals(1, recoverCount.get())

        // Verify NSD deduplicating session tracker clears cache on stop and ignores late onServiceLost/onServiceResolved.
        val tracker = LanDiscoverySessionTracker(deduplicateByDeviceOrAddress = true)
        val (gen1, _) = tracker.beginSession()
        val peer = LanDiscoveredPeer(
            serviceKey = "mac|_agents-anywhere._tcp.",
            serviceName = "mac",
            deviceId = "dev-1",
            displayName = "Mac",
            port = 17420,
            endpoints = listOf(LanEndpointSpec(host = "192.168.1.9", port = 17420L, kind = "lan")),
        )
        assertEquals(1, tracker.upsertPeer(gen1, "mac", peer)?.peers?.size)
        val idle = tracker.endSession(emitIdle = true)
        assertEquals(LanDiscoveryAvailability.IDLE, idle?.availability)
        assertTrue(idle!!.peers.isEmpty())
        assertEquals(0, tracker.cachedPeerCount)
        assertEquals(null, tracker.removePeer(gen1, "mac"))
        assertEquals(null, tracker.upsertPeer(gen1, "mac", peer))
    }
}
