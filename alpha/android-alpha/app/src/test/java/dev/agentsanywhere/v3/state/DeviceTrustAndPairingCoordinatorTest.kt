package dev.agentsanywhere.v3.state

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for [DeviceTrustAndPairingCoordinator]: verifies anti-downgrade detection,
 * fallback dialog dismissal/re-open, LAN pairing status rules, and Scenario 1/2 revocation guards.
 */
class DeviceTrustAndPairingCoordinatorTest {

    private class Harness {
        val secureStore = InMemorySecureStore()
        val identityStore = ClientIdentityStore(secureStore)
        val auth = AuthSession(secureStore)
        val control = ControlPlaneClient(auth)
        val trustStore = TrustStore(secureStore, "acct-test")
        val tunnelPool = DeviceTunnelPool(issuer = control, trustStore = trustStore, identityStore = identityStore)
        val sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        var devices: List<ListDevicesResponseDeviceRecord> = emptyList()
        var lanDirectIds: Set<String> = emptySet()
        var lanRelayedIds: Set<String> = emptySet()
        var lanRuntimeById: Map<String, LanPeerRuntimeState> = emptyMap()
        val cleanedDeviceIds = mutableListOf<String>()
        val directLanRevoked = mutableListOf<String>()
        val toasts = mutableListOf<Pair<String, String>>()

        val coordinator = DeviceTrustAndPairingCoordinator(
            identityStore = identityStore,
            scope = scope,
            host = object : DeviceTrustAndPairingCoordinator.Host {
                override val trustStore: TrustStore get() = this@Harness.trustStore
                override val sasCoordinator: SasPairingCoordinator get() = this@Harness.sasCoordinator
                override val tunnelPool: DeviceTunnelPool get() = this@Harness.tunnelPool
                override val devices: List<ListDevicesResponseDeviceRecord> get() = this@Harness.devices
                override val deviceLabel: String get() = "Test Pixel"
                override val destination: PrimaryDestination get() = PrimaryDestination.NewSession()
                override val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = this@Harness.lanRuntimeById
                override fun isLanDirectDevice(deviceId: String): Boolean = deviceId in lanDirectIds
                override fun isLanRelayedDevice(deviceId: String): Boolean = deviceId in lanRelayedIds
                override fun isLanDevice(deviceId: String): Boolean = deviceId in lanDirectIds || deviceId in lanRelayedIds
                override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = device.presence == "online"
                override fun resolveDeviceName(deviceId: String): String =
                    devices.firstOrNull { it.id == deviceId }?.name ?: deviceId
                override fun onHandleDirectLanRevoked(deviceId: String, err: PairingException) {
                    directLanRevoked.add(deviceId)
                }
                override fun onMarkEncryptedDeviceActivated(deviceId: String) {}
                override fun onRemoveEncryptedDeviceActivated(deviceId: String) {}
                override fun onClearEncryptedError(deviceId: String) {}
                override fun onSetEncryptedError(deviceId: String, message: String) {}
                override fun onClearDeviceInfoError(deviceId: String) {}
                override fun onCleanupLocalTrustDeviceState(deviceId: String) {
                    cleanedDeviceIds.add(deviceId)
                }
                override fun onSyncDeviceWatchers(forceRebuild: Boolean) {}
                override fun onRestartWatchersForDevice(deviceId: String) {}
                override suspend fun onRefreshAllSessions() {}
                override suspend fun onRefreshDeviceProjects(deviceId: String) {}
                override fun onPushDevicesToActiveWebViews() {}
                override fun onRefreshLiveUpdatesForDeviceChange() {}
                override fun onReplayCurrentRouteToMain() {}
                override fun onReconnectActiveConversation(force: Boolean) {}
                override fun onClearActiveConversationErrorBanner() {}
                override fun showToast(message: String, tone: String) {
                    toasts.add(message to tone)
                }
            },
        )

        fun pinDevice(deviceId: String, pubSeed: Int = 7) {
            val pub = Base64Url.encode(ByteArray(32) { (it + pubSeed).toByte() })
            trustStore.save(
                DeviceTrustRecord(
                    deviceId = deviceId,
                    devicePub = pub,
                    requireE2ee = true,
                    deviceNameHint = "Device $deviceId",
                ),
            )
            coordinator.bumpTrustStoreRevision()
        }

        fun makeDevice(
            id: String,
            modeHint: String = "encrypted",
            presence: String = "online",
            e2ePubHint: String? = null,
        ) = ListDevicesResponseDeviceRecord(
            id = id,
            name = "Mac $id",
            platform = "darwin",
            connectorVersion = "3.0.1",
            modeHint = modeHint,
            e2ePublicKeyHint = e2ePubHint,
            presence = presence,
            createdAt = "2026-12-01T00:00:00Z",
            lastSeenAt = "2026-12-20T00:00:00Z",
        )
    }

    @Test
    fun normalModeDowngradeDetectionAndDismissReopenLifecycle() {
        val h = Harness()
        h.pinDevice("dev-enc")
        val downgraded = h.makeDevice("dev-enc", modeHint = "normal")
        h.devices = listOf(downgraded)

        assertTrue(h.coordinator.isDevicePaired("dev-enc"))
        assertTrue(h.coordinator.isDeviceNormalDowngraded(downgraded))
        assertTrue(h.coordinator.isDeviceDowngraded(downgraded))
        assertEquals("dev-enc", h.coordinator.activeNormalFallbackDevice?.id)

        // Dismiss hides the automatic prompt, while manual request explicitly re-opens it.
        h.coordinator.dismissNormalFallbackConfirm("dev-enc")
        assertNull(h.coordinator.activeNormalFallbackDevice)

        h.coordinator.requestNormalFallbackConfirm("dev-enc")
        assertEquals("dev-enc", h.coordinator.activeNormalFallbackDevice?.id)
    }

    @Test
    fun clientRevocationPurgesCloudTrustAndOpensSasReadyButIgnoresNormalDowngradedDevice() = runBlocking {
        val h = Harness()
        h.pinDevice("dev-normal-downgrade")
        h.pinDevice("dev-encrypted-revoked")
        h.devices = listOf(
            h.makeDevice("dev-normal-downgrade", modeHint = "normal"),
            h.makeDevice("dev-encrypted-revoked", modeHint = "encrypted"),
        )

        // Scenario 2 guard: never treat a downgraded `mode_hint == "normal"` device as a revocation!
        h.coordinator.onClientRevokedFromTunnel("dev-normal-downgrade")
        assertTrue(h.coordinator.isDevicePaired("dev-normal-downgrade"))
        assertNull(h.coordinator.sasPairingSheet)
        assertTrue(h.cleanedDeviceIds.isEmpty())

        // Scenario 1: encrypted device revocation removes local pin, cleans state, toasts, and opens SAS Ready.
        h.coordinator.onClientRevokedFromTunnel("dev-encrypted-revoked")
        assertFalse(h.coordinator.isDevicePaired("dev-encrypted-revoked"))
        assertEquals(listOf("dev-encrypted-revoked"), h.cleanedDeviceIds)
        val sheet = h.coordinator.sasPairingSheet
        assertTrue(sheet is SasPairingUiState.Ready && sheet.deviceId == "dev-encrypted-revoked")
        assertEquals(1, h.toasts.size)
    }

    @Test
    fun lanPairingAndRevocationRespectLanModeInvariants() = runBlocking {
        val h = Harness()
        h.lanDirectIds = setOf("lan-host")
        h.lanRelayedIds = setOf("lan-gpu")
        h.lanRuntimeById = mapOf("lan-host" to LanPeerRuntimeState(status = LanPeerConnectionStatus.ONLINE))

        assertTrue(h.coordinator.isDevicePaired("lan-host"))
        assertTrue(h.coordinator.isDevicePaired("lan-gpu"))

        h.lanRuntimeById = mapOf("lan-host" to LanPeerRuntimeState(status = LanPeerConnectionStatus.REVOKED))
        assertFalse(h.coordinator.isDevicePaired("lan-host"))

        h.coordinator.onClientRevokedFromTunnel("lan-host")
        assertEquals(listOf("lan-host"), h.directLanRevoked)
    }
}
