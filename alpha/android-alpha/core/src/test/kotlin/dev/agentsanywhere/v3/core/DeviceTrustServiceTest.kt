package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.DomainKeys
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Unit tests for Layer 4 [DeviceTrustService] (1:1 mirror of iOS `DeviceTrustServiceTests.swift`).
 */
class DeviceTrustServiceTest {

    private val pubA: String = Base64Url.encode(ByteArray(32) { 0x11 })
    private val pubEvil: String = Base64Url.encode(ByteArray(32) { 0x22 })

    private fun makeDevice(
        id: String,
        presence: String = "online",
        modeHint: String = "encrypted",
        e2ePublicKeyHint: String? = pubA,
    ): ListDevicesResponseDeviceRecord = ListDevicesResponseDeviceRecord(
        id = id,
        name = id,
        color = null,
        platform = "darwin",
        connectorVersion = "3.0.0",
        modeHint = modeHint,
        presence = presence,
        createdAt = "2026-01-01T00:00:00Z",
        lastSeenAt = "2026-01-01T00:00:00Z",
        e2ePublicKeyHint = e2ePublicKeyHint,
    )

    @Test
    fun `1 cloud anti-downgrade, pubkey mismatch detection, and explicit unpin recovery`() {
        val trustStore = TrustStore(InMemorySecureStore(), "acct-1")
        val service = DeviceTrustService(trustStore)

        // Unpaired encrypted cloud device requires pairing and stays inaccessible.
        val encDevice = makeDevice("dev-1", presence = "online", modeHint = "encrypted", e2ePublicKeyHint = pubA)
        val beforePin = service.evaluate(encDevice)
        assertFalse(beforePin.paired)
        assertFalse(beforePin.accessible)
        assertTrue(beforePin.needsPairing)
        assertTrue(beforePin.isolatedSidebar)

        // After pinning matching pubkey, device becomes accessible.
        trustStore.save(DeviceTrustRecord(deviceId = "dev-1", devicePub = pubA, requireE2ee = true))
        assertTrue(service.isPaired("dev-1"))
        assertEquals(setOf("dev-1"), service.pinnedDeviceIds())
        assertTrue(service.isAccessible(encDevice))
        assertFalse(service.isDowngraded(encDevice))

        // Mode flip to normal is blocked as normal downgrade.
        val downgradedNormal = makeDevice("dev-1", presence = "online", modeHint = "normal", e2ePublicKeyHint = null)
        val normalDecision = service.evaluate(downgradedNormal)
        assertTrue(normalDecision.normalDowngraded)
        assertTrue(normalDecision.downgraded)
        assertFalse(normalDecision.keyMismatch)
        assertFalse(normalDecision.accessible)

        // Public key substitution (MITM / re-init) is blocked even while mode_hint remains encrypted.
        val mitmDevice = makeDevice("dev-1", presence = "online", modeHint = "encrypted", e2ePublicKeyHint = pubEvil)
        val mitmDecision = service.evaluate(mitmDevice)
        assertTrue(mitmDecision.keyMismatch)
        assertTrue(mitmDecision.downgraded)
        assertFalse(mitmDecision.normalDowngraded)
        assertFalse(mitmDecision.accessible)

        // Removing trust clears pin and allows normal mode access.
        assertNotNull(service.removeTrust("dev-1"))
        assertNull(service.record("dev-1"))
        assertFalse(service.isDowngraded(downgradedNormal))
        assertTrue(service.isAccessible(downgradedNormal))
    }

    @Test
    fun `2 LAN direct and 1-hop relayed devices never trigger cloud downgrade and honor revocation and host reachability`() {
        val trustStore = TrustStore(InMemorySecureStore(), "acct-1")
        trustStore.save(DeviceTrustRecord(deviceId = "lan-host", devicePub = pubA, requireE2ee = true))
        trustStore.save(DeviceTrustRecord(deviceId = "lan-peer", devicePub = pubA, requireE2ee = true))
        val service = DeviceTrustService(trustStore)

        val lanHost = makeDevice("lan-host", presence = "online", modeHint = "normal", e2ePublicKeyHint = pubEvil)
        assertFalse(service.isDowngraded(lanHost, connectionKind = DeviceTrustConnectionKind.LanDirect))
        assertTrue(service.isAccessible(lanHost, connectionKind = DeviceTrustConnectionKind.LanDirect, lanDirectRevoked = false))
        assertFalse(service.isAccessible(lanHost, connectionKind = DeviceTrustConnectionKind.LanDirect, lanDirectRevoked = true))
        assertFalse(service.isPaired("lan-host", connectionKind = DeviceTrustConnectionKind.LanDirect, lanDirectRevoked = true))

        val lanPeer = makeDevice("lan-peer", presence = "online", modeHint = "normal", e2ePublicKeyHint = pubEvil)
        assertFalse(service.isDowngraded(lanPeer, connectionKind = DeviceTrustConnectionKind.LanRelayed))
        assertTrue(service.isAccessible(lanPeer, connectionKind = DeviceTrustConnectionKind.LanRelayed, lanRelayHostAccessible = true))
        assertFalse(service.isAccessible(lanPeer, connectionKind = DeviceTrustConnectionKind.LanRelayed, lanRelayHostAccessible = false))
    }

    @Test
    fun `3 replaceTrustStore isolates accounts and DomainKeys deviceTrust withdraws on appScope dispose`() = runBlocking {
        val secure = InMemorySecureStore()
        val storeA = TrustStore(secure, "acct-a")
        val storeB = TrustStore(secure, "acct-b")
        storeA.save(DeviceTrustRecord(deviceId = "dev-a", devicePub = pubA, requireE2ee = true))

        val appScope = Scope.root("app")
        val service = DeviceTrustService(storeA)
        appScope.provide(DomainKeys.deviceTrust, service)
        assertSame(service, appScope.require(DomainKeys.deviceTrust))
        assertTrue(service.isPaired("dev-a"))

        service.replaceTrustStore(storeB)
        assertFalse(service.isPaired("dev-a"))
        assertTrue(service.pinnedDeviceIds().isEmpty())

        appScope.dispose()
        assertNull(appScope.get(DomainKeys.deviceTrust))
    }
}
