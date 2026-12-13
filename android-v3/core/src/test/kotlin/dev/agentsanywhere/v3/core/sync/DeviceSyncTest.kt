package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfoDeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.MethodNotFoundException
import kotlinx.serialization.builtins.ListSerializer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DeviceSyncTest {

    private fun sampleDevice(
        id: String = "dev-1",
        name: String = "Mac",
        color: String? = "blue",
        modeHint: String = "normal",
        presence: String = "online",
    ) = ListDevicesResponseDeviceRecord(
        id = id,
        name = name,
        color = color,
        platform = "macos",
        connectorVersion = "3.0.0",
        modeHint = modeHint,
        presence = presence,
        createdAt = "2026-12-01T00:00:00Z",
        lastSeenAt = "2026-12-13T00:00:00Z",
    )

    private fun sampleAgentInfo(
        agentId: String,
        name: String = agentId,
        installed: Boolean = true,
        enabled: Boolean = true,
        usageSupported: Boolean = false,
        scratchDirs: List<String> = emptyList(),
    ) = AgentsListResponseAgentInfo(
        agentId = agentId,
        name = name,
        kind = "builtin",
        protocol = "acp",
        enabled = enabled,
        status = if (enabled) "running" else "stopped",
        sleeping = false,
        restartRequired = false,
        lastError = null,
        protocolVersion = 2L,
        startedAt = null,
        providerId = null,
        sessionCount = 1L,
        installed = installed,
        program = agentId,
        missing = null,
        version = "1.0.0",
        website = null,
        login = null,
        installMethods = emptyList(),
        customized = false,
        canSignOut = false,
        scratchDirs = scratchDirs,
        defaultScratchDirs = emptyList(),
        agyAppDataDir = null,
        usageSupported = usageSupported,
        ccSwitchSupported = false,
    )

    @Test
    fun `classifies watch_devices upsert lifecycle transitions`() {
        val wentOffline = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(presence = "online", modeHint = "encrypted"),
            next = sampleDevice(presence = "offline", modeHint = "encrypted"),
            hasTrust = true,
            isActivatedEncrypted = true,
        )
        assertTrue(wentOffline.wentOffline)
        assertFalse(wentOffline.cameOnline)
        assertFalse(wentOffline.shouldAutoReconnectEncrypted)

        val cameOnlineEncryptedActivated = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(presence = "offline", modeHint = "encrypted", name = "Mac", color = "blue"),
            next = sampleDevice(presence = "online", modeHint = "encrypted", name = "Studio Mac", color = "blue"),
            hasTrust = true,
            isActivatedEncrypted = true,
        )
        assertTrue(cameOnlineEncryptedActivated.cameOnline)
        assertTrue(cameOnlineEncryptedActivated.shouldAutoReconnectEncrypted)
        assertTrue(cameOnlineEncryptedActivated.appearanceChanged)

        val cameOnlineEncryptedInactive = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(presence = "offline", modeHint = "encrypted"),
            next = sampleDevice(presence = "online", modeHint = "encrypted"),
            hasTrust = true,
            isActivatedEncrypted = false,
        )
        assertTrue(cameOnlineEncryptedInactive.cameOnline)
        assertFalse(cameOnlineEncryptedInactive.shouldAutoReconnectEncrypted)

        val cameOnlineNormal = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(presence = "offline", modeHint = "normal"),
            next = sampleDevice(presence = "online", modeHint = "normal"),
            hasTrust = false,
            isActivatedEncrypted = false,
        )
        assertTrue(cameOnlineNormal.shouldRefreshNormalOnline)

        val switchedEncryptedUnpaired = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(modeHint = "normal", color = null),
            next = sampleDevice(modeHint = "encrypted", color = null),
            hasTrust = false,
            isActivatedEncrypted = false,
        )
        assertTrue(switchedEncryptedUnpaired.switchedToEncryptedUnpaired)

        val switchedEncryptedPaired = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(modeHint = "normal"),
            next = sampleDevice(modeHint = "encrypted"),
            hasTrust = true,
            isActivatedEncrypted = false,
        )
        assertFalse(switchedEncryptedPaired.switchedToEncryptedUnpaired)

        val switchedNormal = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(modeHint = "encrypted"),
            next = sampleDevice(modeHint = "normal"),
            hasTrust = true,
            isActivatedEncrypted = true,
        )
        assertTrue(switchedNormal.switchedToNormal)
        assertFalse(switchedNormal.shouldRefreshNormalOnline)

        val downgradedDev = sampleDevice(id = "dev-downgraded", modeHint = "normal")
        val normalDev = sampleDevice(id = "dev-normal", modeHint = "normal")
        val encDev = sampleDevice(id = "dev-enc", modeHint = "encrypted")
        assertTrue(DeviceSync.isRemoteEncryptedDevice(downgradedDev, hasTrust = true))
        assertFalse(DeviceSync.isRemoteEncryptedDevice(normalDev, hasTrust = false))
        assertTrue(DeviceSync.isNormalModeDowngraded(downgradedDev, hasTrust = true))
        assertFalse(DeviceSync.isNormalModeDowngraded(encDev, hasTrust = true))
        assertEquals(
            listOf("dev-downgraded"),
            DeviceSync.normalModeDowngradeDevices(
                listOf(downgradedDev, normalDev, encDev),
                trustedDeviceIds = setOf("dev-downgraded", "dev-enc"),
            ).map { it.id },
        )

        val colorCleared = DeviceSync.classifyDeviceUpsertTransition(
            prev = sampleDevice(name = "Mac", color = "blue"),
            next = sampleDevice(name = "Mac", color = null),
            hasTrust = false,
            isActivatedEncrypted = false,
        )
        assertTrue(colorCleared.appearanceChanged)
    }

    @Test
    fun `prefers live device name over frozen device_name_hint and refreshes TrustStore hint safely`() {
        val pubKey = Base64Url.encode(ByteArray(32) { (it + 1).toByte() })
        val trustStore = TrustStore(InMemorySecureStore(), "acct-test")
        trustStore.save(
            DeviceTrustRecord(
                deviceId = "dev-1",
                devicePub = pubKey,
                requireE2ee = true,
                trustTier = "verified_app",
                pairedAt = "2026-12-01T00:00:00Z",
                deviceNameHint = "Old Name",
            ),
        )

        val initial = trustStore.record("dev-1")!!
        assertEquals(
            "Renamed Mac",
            DeviceSync.resolveTrustedDeviceLabel(initial, listOf(sampleDevice(id = "dev-1", name = "Renamed Mac"))),
        )
        assertEquals(
            "Old Name",
            DeviceSync.resolveTrustedDeviceLabel(initial, listOf(sampleDevice(id = "dev-2", name = "Other Mac"))),
        )
        assertEquals(
            "dev-missing",
            DeviceSync.resolveTrustedDeviceLabel(
                initial.copy(deviceId = "dev-missing", deviceNameHint = null),
                emptyList(),
            ),
        )

        assertTrue(trustStore.updateNameHint("dev-1", "Renamed Mac"))
        assertFalse(trustStore.updateNameHint("dev-1", "Renamed Mac"))
        assertFalse(trustStore.updateNameHint("dev-unknown", "Whatever"))

        val persisted = trustStore.record("dev-1")!!
        assertEquals("Renamed Mac", persisted.deviceNameHint)
        assertEquals(pubKey, persisted.devicePub)
        assertTrue(persisted.requireE2ee)
        assertEquals("verified_app", persisted.trustTier)
        assertEquals("2026-12-01T00:00:00Z", persisted.pairedAt)
    }

    @Test
    fun `resolves device display name without prioritizing local hostname over device name`() {
        assertEquals("Alice-MBP", DeviceSync.stripLocalHostnameSuffix("Alice-MBP.local"))
        assertEquals("Alice-MBP", DeviceSync.stripLocalHostnameSuffix("Alice-MBP.LOCAL."))

        assertEquals(
            "Studio Mac",
            DeviceSync.resolveDeviceDisplayName(
                settingsName = null,
                deviceName = "Studio Mac",
                statusName = "Fallback",
                hostname = "Alice-MBP.local",
                deviceId = "dev-1",
            ),
        )
        assertEquals(
            "Explicit Settings Name",
            DeviceSync.resolveDeviceDisplayName(
                settingsName = "Explicit Settings Name",
                deviceName = "Studio Mac",
                statusName = "Status Name",
                hostname = "Alice-MBP.local",
                deviceId = "dev-1",
            ),
        )
        assertEquals(
            "Alice-MBP",
            DeviceSync.resolveDeviceDisplayName(
                settingsName = null,
                deviceName = null,
                statusName = null,
                hostname = "Alice-MBP.local",
                deviceId = "dev-1",
            ),
        )
        assertEquals(
            "dev-1",
            DeviceSync.resolveDeviceDisplayName(deviceId = "dev-1"),
        )
    }

    @Test
    fun `reconciles device colors and serializes explicit null color for WebView bridge`() {
        val reconciled = DeviceSync.reconcileDeviceColorPreferences(
            current = mapOf("dev-1" to "blue", "dev-2" to "emerald"),
            devices = listOf(
                sampleDevice(id = "dev-1", color = null),
                sampleDevice(id = "dev-2", color = "amber"),
            ),
        )
        assertEquals(mapOf("dev-2" to "amber"), reconciled)

        assertNull(
            DeviceSync.reconcileDeviceColorPreferences(
                current = mapOf("dev-1" to "blue"),
                devices = listOf(sampleDevice(id = "dev-1", color = "blue")),
            ),
        )

        val encoded = AAJsonExplicitNulls.encodeToString(
            ListSerializer(ListDevicesResponseDeviceRecord.serializer()),
            listOf(sampleDevice(id = "dev-1", color = null)),
        )
        assertTrue(encoded.contains("\"color\":null"), "Expected explicit color:null in JSON: $encoded")
    }

    @Test
    fun `patches CachedDeviceInfoState from Device watch without wiping runtimes or scratch dirs`() {
        val initial = CachedDeviceInfoState(
            status = CachedDeviceStatus(
                deviceId = "dev-1",
                deviceName = "Initial Mac",
                platform = "macos",
                hostname = "initial.local",
                cwd = "/Users/alice",
                arch = "arm64",
                nodeVersion = "v22.0.0",
                connectorVersion = "3.0.0",
                uptimeSeconds = 10L,
                mode = "encrypted",
                allowMcp = false,
                scratchRoot = "/Users/alice/.aa/scratch",
                runtimes = listOf(CachedDeviceRuntime(id = "claude", name = "Claude Code")),
                agentScratchDirs = mapOf("claude" to listOf("/tmp/claude")),
            ),
            settings = CachedDeviceSettings(
                mode = "encrypted",
                allowMcp = false,
                deviceName = "Initial Mac",
                deviceColor = "blue",
                idleSleepSeconds = 1800L,
                sortMode = "recent",
                defaultCwd = "/Users/alice",
            ),
        )

        val watchInfo = DeviceWatchEventDeviceInfo(
            deviceId = "dev-1",
            deviceName = "Live Watch Mac",
            deviceColor = null,
            platform = "macos",
            arch = "arm64",
            hostname = "initial.local",
            osRelease = "24.0.0",
            nodeVersion = "v22.0.0",
            uptimeSeconds = 99L,
            maxRpcFileBytes = 10_000_000L,
            connectorVersion = "3.0.1",
            mode = "encrypted",
            allowMcp = true,
            scratchRoot = "/Users/alice/.aa/scratch",
            settings = DeviceInfoDeviceSettings(
                idleSleepSeconds = 3600L,
                sortMode = "manual",
                defaultCwd = "/Users/alice/code",
                deviceName = "Live Watch Mac",
                deviceColor = null,
            ),
        )

        val afterPatch = initial.patchFromDeviceInfo(watchInfo, fallbackMode = "encrypted")
        assertEquals("Live Watch Mac", afterPatch.status?.deviceName)
        assertEquals(listOf(CachedDeviceRuntime("claude", "Claude Code")), afterPatch.status?.runtimes)
        assertEquals(mapOf("claude" to listOf("/tmp/claude")), afterPatch.status?.agentScratchDirs)
        assertEquals("manual", afterPatch.settings?.sortMode)
        assertNull(afterPatch.settings?.deviceColor)
        assertEquals(true, afterPatch.settings?.allowMcp)
        assertEquals("/Users/alice/code", afterPatch.settings?.defaultCwd)

        val afterAppearance = afterPatch.patchAppearance(name = "Cloud Renamed", hasColorPatch = true, color = "rose")
        assertEquals("Cloud Renamed", afterAppearance.status?.deviceName)
        assertEquals("Cloud Renamed", afterAppearance.settings?.deviceName)
        assertEquals("rose", afterAppearance.settings?.deviceColor)

        val afterColorClear = afterAppearance.patchAppearance(hasColorPatch = true, color = null)
        assertNull(afterColorClear.settings?.deviceColor)

        val bumped = afterColorClear.bumpPairedClients()
        assertEquals(1, bumped.pairedClientsRevision)

        val afterAgents = bumped.syncAgentInfos(
            listOf(
                sampleAgentInfo("codex", "Codex", installed = true, enabled = true, usageSupported = true, scratchDirs = listOf("/tmp/codex")),
                sampleAgentInfo("claude", "Claude Code", installed = true, enabled = false),
            ),
        )
        assertEquals(listOf(CachedDeviceRuntime("codex", "Codex", usage = true)), afterAgents.status?.runtimes)
        assertEquals(listOf("/tmp/codex"), afterAgents.status?.agentScratchDirs?.get("codex"))
    }

    @Test
    fun `reduces Agents watch snapshots and upserts for NewSession`() {
        val snap = DeviceSync.applyAgentsWatchEvent(
            emptyMap(),
            AgentsEvent(
                type = "snapshot",
                agents = listOf(
                    sampleAgentInfo("claude", "Claude Code", installed = true, enabled = true),
                    sampleAgentInfo("codex", "Codex", installed = true, enabled = false),
                ),
            ),
        )
        assertEquals(listOf("claude"), DeviceSync.enabledInstalledAgents(snap.values).map { it.agentId })

        val upserted = DeviceSync.applyAgentsWatchEvent(
            snap,
            AgentsEvent(
                type = "upsert",
                agent = sampleAgentInfo("codex", "Codex", installed = true, enabled = true),
            ),
        )
        assertEquals(listOf("claude", "codex"), DeviceSync.enabledInstalledAgents(upserted.values).map { it.agentId })

        val disabled = DeviceSync.applyAgentsWatchEvent(
            upserted,
            AgentsEvent(
                type = "upsert",
                agent = sampleAgentInfo("claude", "Claude Code", installed = true, enabled = false),
            ),
        )
        assertEquals(listOf("codex"), DeviceSync.enabledInstalledAgents(disabled.values).map { it.agentId })
    }

    @Test
    fun `detects method_not_found errors for legacy Connector fallback`() {
        assertTrue(DeviceSync.isMethodNotFoundError(MethodNotFoundException("aa.v3.Device/watch")))
        assertTrue(DeviceSync.isMethodNotFoundError(RuntimeException("wrapped", MethodNotFoundException("watch"))))
        assertTrue(DeviceSync.isMethodNotFoundError(IllegalStateException("method_not_found: watch")))
        assertFalse(DeviceSync.isMethodNotFoundError(IllegalStateException("connection reset by peer")))
    }

    @Test
    fun `SessionMerge markDeviceOffline preserves read-only sessions and clears liveTunnelDevices`() {
        val initial = SessionMerge.applyWatchEvent(
            SessionMerge.createState(),
            "dev-enc",
            AapSessionsWatchEvent(
                type = "sessions_snapshot",
                sessions = listOf(
                    AapSession(
                        id = "s-1",
                        agent = AapAgentRef(id = "claude"),
                        title = "Encrypted Session",
                        cwd = "/Users/alice/app",
                        status = "idle",
                        createdAt = "2026-12-13T00:00:00Z",
                        updatedAt = "2026-12-13T01:00:00Z",
                    ),
                ),
            ),
        )
        assertTrue(initial.hasLiveTunnelSlice("dev-enc"))

        val offline = SessionMerge.markDeviceOffline(initial, "dev-enc")
        assertFalse(offline.hasLiveTunnelSlice("dev-enc"))
        val slice = offline.byDevice["dev-enc"]
        assertNotNull(slice)
        assertEquals("offline", slice.status)
        assertTrue(slice.stale)
        assertEquals(1, slice.sessions.size)
        assertEquals("s-1", slice.sessions.first().id)
    }
}
