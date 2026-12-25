/*
 * Layer 4 pure `DeviceTrustEvaluator` (locked 1:1 by `native-state-machines.json` `device_trust_policy`)
 * and `DeviceTrustService` implementing `DeviceTrustDomain` (zero Android Framework dependency).
 *
 * 1:1 mirror of iOS `AAClientCore/Security/DeviceTrustService.swift`.
 *
 * Security invariants:
 * - Anti-downgrade: once a cloud device has a pinned trust record (`requireE2ee = true`), any
 *   non-`"encrypted"` mode hint (including `"normal"` or `null`) is blocked (`downgraded = true`).
 * - Anti-key-swap (MITM / unconfirmed re-init): any non-blank `e2ePublicKeyHint` that differs
 *   from `pinnedTrust.devicePub` is blocked (`keyMismatch = true`, `downgraded = true`).
 * - LAN isolation: direct LAN and 1-hop LAN relayed devices use local `Noise_IK` peer identity
 *   and are never falsely flagged as cloud E2EE downgrades.
 */
package dev.agentsanywhere.v3.core.security

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain

public enum class DeviceTrustConnectionKind(public val wireValue: String) {
    Cloud("cloud"),
    LanDirect("lan_direct"),
    LanRelayed("lan_relayed"),
    ;

    public companion object {
        public fun fromWire(raw: String): DeviceTrustConnectionKind = when (raw) {
            "cloud" -> Cloud
            "lan_direct" -> LanDirect
            "lan_relayed" -> LanRelayed
            else -> throw IllegalArgumentException("Unknown DeviceTrustConnectionKind: $raw")
        }
    }
}

public data class PinnedTrustSnapshot(
    public val devicePub: String,
    public val requireE2ee: Boolean = true,
) {
    public companion object {
        public fun fromRecord(record: DeviceTrustRecord): PinnedTrustSnapshot =
            PinnedTrustSnapshot(devicePub = record.devicePub, requireE2ee = record.requireE2ee)
    }
}

public data class DeviceTrustInput(
    public val deviceId: String,
    public val presence: String,
    public val modeHint: String? = null,
    public val e2ePublicKeyHint: String? = null,
    public val connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
    public val lanDirectRevoked: Boolean = false,
    public val lanRelayHostAccessible: Boolean = true,
    public val pinnedTrust: PinnedTrustSnapshot? = null,
)

public data class DeviceTrustDecision(
    public val paired: Boolean,
    public val normalDowngraded: Boolean,
    public val keyMismatch: Boolean,
    public val downgraded: Boolean,
    public val accessible: Boolean,
    public val needsPairing: Boolean,
    public val isolatedSidebar: Boolean,
)

/**
 * Pure deterministic evaluator locking cloud E2EE anti-downgrade, public-key mismatch detection,
 * LAN direct/1-hop relay accessibility, and sidebar isolation rules across Android & iOS.
 */
public object DeviceTrustEvaluator {
    public fun evaluate(input: DeviceTrustInput): DeviceTrustDecision {
        val online = input.presence == "online"
        return when (input.connectionKind) {
            DeviceTrustConnectionKind.LanDirect -> {
                val paired = !input.lanDirectRevoked
                DeviceTrustDecision(
                    paired = paired,
                    normalDowngraded = false,
                    keyMismatch = false,
                    downgraded = false,
                    accessible = online && paired,
                    needsPairing = false,
                    isolatedSidebar = false,
                )
            }
            DeviceTrustConnectionKind.LanRelayed -> {
                DeviceTrustDecision(
                    paired = true,
                    normalDowngraded = false,
                    keyMismatch = false,
                    downgraded = false,
                    accessible = online && input.lanRelayHostAccessible,
                    needsPairing = false,
                    isolatedSidebar = false,
                )
            }
            DeviceTrustConnectionKind.Cloud -> {
                val pinned = input.pinnedTrust
                val paired = pinned != null
                val requireE2ee = pinned?.requireE2ee == true
                val normalDowngraded = requireE2ee && input.modeHint == "normal"
                val hint = input.e2ePublicKeyHint?.trim()?.takeIf { it.isNotEmpty() }
                val keyMismatch = pinned != null && hint != null && hint != pinned.devicePub
                val downgraded = (requireE2ee && input.modeHint != "encrypted") || keyMismatch
                val accessible = online && !downgraded && (input.modeHint != "encrypted" || paired)
                val needsPairing = input.modeHint == "encrypted" && !paired
                val isolatedSidebar = input.modeHint == "encrypted" || paired
                DeviceTrustDecision(
                    paired = paired,
                    normalDowngraded = normalDowngraded,
                    keyMismatch = keyMismatch,
                    downgraded = downgraded,
                    accessible = accessible,
                    needsPairing = needsPairing,
                    isolatedSidebar = isolatedSidebar,
                )
            }
        }
    }
}

/**
 * Cordis-Lite Layer 4 device trust domain service backed by the active account's [TrustStore].
 * Supports atomic per-account store replacement via [replaceTrustStore] when switching accounts.
 */
public class DeviceTrustService(
    initialTrustStore: TrustStore,
) : DeviceTrustDomain {
    @Volatile
    private var trustStore: TrustStore = initialTrustStore

    public fun replaceTrustStore(nextStore: TrustStore) {
        trustStore = nextStore
    }

    public fun record(deviceId: String): DeviceTrustRecord? = trustStore.record(deviceId)

    public fun pinnedDeviceIds(): Set<String> = trustStore.localE2eeDeviceIds()

    public fun removeTrust(deviceId: String): DeviceTrustRecord? = trustStore.remove(deviceId)

    public fun evaluate(
        deviceId: String,
        presence: String,
        modeHint: String?,
        e2ePublicKeyHint: String?,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): DeviceTrustDecision {
        val pinned = if (connectionKind == DeviceTrustConnectionKind.Cloud) {
            trustStore.record(deviceId)?.let(PinnedTrustSnapshot::fromRecord)
        } else {
            null
        }
        return DeviceTrustEvaluator.evaluate(
            DeviceTrustInput(
                deviceId = deviceId,
                presence = presence,
                modeHint = modeHint,
                e2ePublicKeyHint = e2ePublicKeyHint,
                connectionKind = connectionKind,
                lanDirectRevoked = lanDirectRevoked,
                lanRelayHostAccessible = lanRelayHostAccessible,
                pinnedTrust = pinned,
            ),
        )
    }

    public fun evaluate(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): DeviceTrustDecision = evaluate(
        deviceId = device.id,
        presence = device.presence,
        modeHint = device.modeHint,
        e2ePublicKeyHint = device.e2ePublicKeyHint,
        connectionKind = connectionKind,
        lanDirectRevoked = lanDirectRevoked,
        lanRelayHostAccessible = lanRelayHostAccessible,
    )

    public fun isPaired(
        deviceId: String,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
    ): Boolean = evaluate(
        deviceId = deviceId,
        presence = "online",
        modeHint = null,
        e2ePublicKeyHint = null,
        connectionKind = connectionKind,
        lanDirectRevoked = lanDirectRevoked,
    ).paired

    public fun isDowngraded(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
    ): Boolean = evaluate(device = device, connectionKind = connectionKind).downgraded

    public fun isNormalDowngraded(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
    ): Boolean = evaluate(device = device, connectionKind = connectionKind).normalDowngraded

    public fun isAccessible(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): Boolean = evaluate(
        device = device,
        connectionKind = connectionKind,
        lanDirectRevoked = lanDirectRevoked,
        lanRelayHostAccessible = lanRelayHostAccessible,
    ).accessible
}
