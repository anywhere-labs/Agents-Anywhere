package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.lan.UnifiedDeviceReconciler
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.CachedDeviceSettings
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class UnifiedDeviceReconcilerTest {

    private fun cloudDevice(
        id: String,
        name: String,
        presence: String = "online",
        color: String? = null,
        ownership: String = "owner",
    ) = ListDevicesResponseDeviceRecord(
        id = id,
        name = name,
        color = color,
        platform = "darwin",
        connectorVersion = "3.0.1",
        modeHint = "normal",
        presence = presence,
        ownership = ownership,
        createdAt = "2026-12-01T00:00:00Z",
        lastSeenAt = "2026-12-20T00:00:00Z",
    )

    private fun directPeer(
        id: String,
        name: String,
        cloudDeviceId: String? = null,
    ) = LanPeerRecord(
        peerDeviceId = id,
        name = name,
        deviceColor = "emerald",
        platform = "darwin",
        e2ePublicKey = "pub_$id",
        endpoints = listOf(LanEndpoint("192.168.1.10", 17420, LanEndpointKind.LAN.wire)),
        lastGoodEndpoint = "192.168.1.10:17420",
        cloudDeviceId = cloudDeviceId,
        addedAt = "2026-12-10T00:00:00Z",
    )

    private fun relayedPeer(
        id: String,
        hostId: String,
        viaCloud: Boolean,
        status: LanPeerConnectionStatus = LanPeerConnectionStatus.ONLINE,
        cloudDeviceId: String? = null,
    ) = LanRelayedPeerEntry(
        peerDeviceId = id,
        name = "Relayed $id",
        deviceColor = "sky",
        platform = "linux",
        status = status,
        relayHostDeviceId = hostId,
        relayHostName = "Old Host Name",
        relayHostOnline = true,
        viaCloud = viaCloud,
        activeEndpoint = "10.0.0.5:17420",
        activeEndpointKind = LanEndpointKind.LAN.wire,
        cloudDeviceId = cloudDeviceId,
    )

    @Test
    fun signedInCloudModeExcludesLocalDirectPeersAndIncludesOwnedCloudRelayedOnly() {
        val ownedHost = cloudDevice("dev-mac", "MacBook Pro")
        val sharedHost = cloudDevice("dev-shared", "Alice Mac", ownership = "shared")
        val direct = directPeer("lan-local", "Local LAN Mac")
        val ownedRelay = relayedPeer("lan-gpu", hostId = "dev-mac", viaCloud = true)
        val sharedRelay = relayedPeer("lan-from-shared", hostId = "dev-shared", viaCloud = true)

        val snap = UnifiedDeviceReconciler.reconcile(
            isSignedInCloud = true,
            cloudDevices = listOf(ownedHost, sharedHost),
            lanDirectPeers = listOf(direct),
            lanRuntimeById = mapOf("lan-local" to LanPeerRuntimeState(status = LanPeerConnectionStatus.ONLINE)),
            lanRelayedByHost = emptyMap(),
            cloudRelayedByHost = mapOf(
                "dev-mac" to listOf(ownedRelay),
                "dev-shared" to listOf(sharedRelay),
            ),
            deviceInfoById = mapOf(
                "dev-mac" to CachedDeviceInfoState(
                    settings = CachedDeviceSettings(mode = "normal", allowMcp = false, deviceName = "Mac Studio Live"),
                ),
            ),
            isDeviceAccessible = { it.presence == "online" },
        )

        assertEquals(listOf("dev-mac", "dev-shared", "lan-gpu"), snap.devices.map { it.id })
        assertEquals(1, snap.lanRelayedPeers.size)
        assertEquals("Mac Studio Live", snap.lanRelayedPeers.single().relayHostName)
        assertTrue(snap.lanRelayedPeers.single().viaCloud)
        assertEquals(setOf("lan-gpu"), snap.lanRouteSnapshot.keys)
        assertIs<LanDeviceRoute.Relayed>(snap.lanRouteSnapshot["lan-gpu"])
    }

    @Test
    fun signedOutLanOnlyModeEnforcesSinglePrimaryDirectHostAndItsRelayedPeers() {
        val host1 = directPeer("lan-1", "Host 1")
        val host2 = directPeer("lan-2", "Host 2")
        val r1 = relayedPeer("gpu-1", hostId = "lan-1", viaCloud = false)
        val r2 = relayedPeer("gpu-2", hostId = "lan-2", viaCloud = false)

        val snap = UnifiedDeviceReconciler.reconcile(
            isSignedInCloud = false,
            cloudDevices = emptyList(),
            lanDirectPeers = listOf(host1, host2),
            lanRuntimeById = mapOf("lan-1" to LanPeerRuntimeState(status = LanPeerConnectionStatus.ONLINE)),
            lanRelayedByHost = mapOf("lan-1" to listOf(r1), "lan-2" to listOf(r2)),
            cloudRelayedByHost = emptyMap(),
            deviceInfoById = emptyMap(),
            isDeviceAccessible = { true },
        )

        assertEquals(listOf("lan-1", "gpu-1"), snap.devices.map { it.id })
        assertEquals("online", snap.devices[0].presence)
        assertEquals("online", snap.devices[1].presence)
        assertIs<LanDeviceRoute.Direct>(snap.lanRouteSnapshot["lan-1"])
        assertIs<LanDeviceRoute.Relayed>(snap.lanRouteSnapshot["gpu-1"])
    }

    @Test
    fun bridgeJsonEmitsExplicitNullColorSharedOverrideAndLanMetadata() {
        val ownedClearedColor = cloudDevice("dev-1", "Owned", color = null)
        val sharedWithLocalColor = cloudDevice("dev-shared", "Shared", color = "amber", ownership = "shared")
        val direct = directPeer("lan-1", "Direct Host", cloudDeviceId = "cloud-ref")
        val directRec = ListDevicesResponseDeviceRecord(
            id = direct.peerDeviceId,
            name = direct.name,
            color = direct.deviceColor,
            platform = "darwin",
            connectorVersion = "",
            modeHint = "encrypted",
            presence = "online",
            createdAt = "2026-12-10T00:00:00Z",
            lastSeenAt = "2026-12-10T00:00:00Z",
        )

        val arr = UnifiedDeviceReconciler.buildDevicesBridgeJson(
            devices = listOf(ownedClearedColor, sharedWithLocalColor, directRec),
            resolveEffectiveColor = { id -> if (id == "dev-shared") "violet" else null },
            lanMetaForDevice = { id ->
                if (id == "lan-1") {
                    LanDeviceMeta.Direct(
                        record = direct,
                        runtime = LanPeerRuntimeState(
                            status = LanPeerConnectionStatus.ONLINE,
                            activeEndpoint = direct.endpoints.first(),
                        ),
                    )
                } else {
                    null
                }
            },
        ) as JsonArray

        assertEquals(3, arr.size)
        val obj0 = arr[0] as JsonObject
        assertTrue("color" in obj0)
        assertEquals(JsonNull, obj0["color"])
        assertFalse("is_lan" in obj0)

        val obj1 = arr[1] as JsonObject
        assertEquals(JsonPrimitive("violet"), obj1["color"])

        val obj2 = arr[2] as JsonObject
        assertEquals(JsonPrimitive(true), obj2["is_lan"])
        assertEquals(JsonPrimitive("192.168.1.10:17420"), obj2["lan_endpoint"])
        assertEquals(JsonPrimitive("lan"), obj2["lan_endpoint_kind"])
        assertEquals(JsonPrimitive("cloud-ref"), obj2["lan_cloud_device_id"])
    }

    @Test
    fun retryableTransportErrorClassifiesCorrectly() {
        assertTrue(DeviceSync.isRetryableTransportError(RuntimeException("socket reset")))
    }
}
