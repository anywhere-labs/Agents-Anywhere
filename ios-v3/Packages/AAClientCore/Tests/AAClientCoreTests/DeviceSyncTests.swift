import AAClientCore
import Foundation
import Testing

private func makeDevice(
    id: String,
    name: String,
    modeHint: String = "normal",
    presence: String = "online",
    color: String? = nil
) -> ListDevicesResponseDeviceRecord {
    ListDevicesResponseDeviceRecord(
        id: id,
        name: name,
        color: color,
        platform: "macos",
        connectorVersion: "3.0.0-beta.5",
        modeHint: modeHint,
        presence: presence,
        createdAt: "2026-12-01T00:00:00Z",
        lastSeenAt: "2026-12-13T00:00:00Z"
    )
}

@Suite("DeviceSync, TrustStore Hint Sync, and Cache Lifecycle")
struct DeviceSyncTests {
    @Test("classifyDeviceUpsertTransition matches web-v3 lifecycle transitions")
    func classifyTransitions() {
        let onlineNormal = makeDevice(id: "d1", name: "Mac", modeHint: "normal", presence: "online", color: "blue")
        let offlineNormal = makeDevice(id: "d1", name: "Mac", modeHint: "normal", presence: "offline", color: "blue")
        let onlineEncrypted = makeDevice(id: "d1", name: "Mac", modeHint: "encrypted", presence: "online", color: "blue")
        let offlineEncrypted = makeDevice(id: "d1", name: "Mac", modeHint: "encrypted", presence: "offline", color: "blue")
        let clearedColor = makeDevice(id: "d1", name: "Studio", modeHint: "encrypted", presence: "online", color: nil)

        // 1. online -> offline
        let tOffline = DeviceSync.classifyDeviceUpsertTransition(
            previous: onlineNormal,
            next: offlineNormal,
            hasTrust: false,
            isActivatedEncrypted: false
        )
        #expect(tOffline.wentOffline)
        #expect(!tOffline.cameOnline)
        #expect(!tOffline.appearanceChanged)

        // 2. offline -> online (normal device)
        let tNormalBack = DeviceSync.classifyDeviceUpsertTransition(
            previous: offlineNormal,
            next: onlineNormal,
            hasTrust: false,
            isActivatedEncrypted: false
        )
        #expect(tNormalBack.cameOnline)
        #expect(tNormalBack.shouldRefreshNormalOnline)
        #expect(!tNormalBack.shouldAutoReconnectEncrypted)

        // 3. offline -> online (paired & activated encrypted device)
        let tEncBack = DeviceSync.classifyDeviceUpsertTransition(
            previous: offlineEncrypted,
            next: onlineEncrypted,
            hasTrust: true,
            isActivatedEncrypted: true
        )
        #expect(tEncBack.cameOnline)
        #expect(tEncBack.shouldAutoReconnectEncrypted)
        #expect(!tEncBack.shouldRefreshNormalOnline)

        // 4. normal -> encrypted (unpaired vs paired)
        let tToEncUnpaired = DeviceSync.classifyDeviceUpsertTransition(
            previous: onlineNormal,
            next: onlineEncrypted,
            hasTrust: false,
            isActivatedEncrypted: false
        )
        #expect(tToEncUnpaired.switchedToEncryptedUnpaired)

        let tToEncPaired = DeviceSync.classifyDeviceUpsertTransition(
            previous: onlineNormal,
            next: onlineEncrypted,
            hasTrust: true,
            isActivatedEncrypted: true
        )
        #expect(!tToEncPaired.switchedToEncryptedUnpaired)

        // 5. encrypted -> normal
        let tToNormal = DeviceSync.classifyDeviceUpsertTransition(
            previous: onlineEncrypted,
            next: onlineNormal,
            hasTrust: true,
            isActivatedEncrypted: true
        )
        #expect(tToNormal.switchedToNormal)

        // 6. appearanceChanged (rename + color cleared to nil)
        let tAppearance = DeviceSync.classifyDeviceUpsertTransition(
            previous: onlineEncrypted,
            next: clearedColor,
            hasTrust: true,
            isActivatedEncrypted: true
        )
        #expect(tAppearance.appearanceChanged)
    }

    @Test("resolveTrustedDeviceLabel and resolveDeviceDisplayName follow canonical priority")
    func displayNameResolution() {
        let trust = DeviceTrustRecord(
            deviceID: "dev-enc",
            devicePub: "pub123",
            deviceNameHint: "Old Name"
        )
        let liveDevices = [makeDevice(id: "dev-enc", name: "New Studio Name", modeHint: "encrypted")]
        #expect(DeviceSync.resolveTrustedDeviceLabel(trust: trust, devices: liveDevices) == "New Studio Name")
        #expect(DeviceSync.resolveTrustedDeviceLabel(trust: trust, devices: []) == "Old Name")

        let noHintTrust = DeviceTrustRecord(deviceID: "dev-enc", devicePub: "pub123", deviceNameHint: "  ")
        #expect(DeviceSync.resolveTrustedDeviceLabel(trust: noHintTrust, devices: []) == "dev-enc")

        // Fallback order: settingsName -> deviceName -> statusName -> stripped hostname -> deviceID
        #expect(
            DeviceSync.resolveDeviceDisplayName(
                settingsName: "Custom Name",
                deviceName: "Cloud Name",
                statusName: "Status Name",
                hostname: "MacBook.local",
                deviceID: "dev-1"
            ) == "Custom Name"
        )
        #expect(
            DeviceSync.resolveDeviceDisplayName(
                settingsName: "  ",
                deviceName: "Cloud Name",
                statusName: "Status Name",
                hostname: "MacBook.local",
                deviceID: "dev-1"
            ) == "Cloud Name"
        )
        #expect(
            DeviceSync.resolveDeviceDisplayName(
                settingsName: nil,
                deviceName: nil,
                statusName: nil,
                hostname: "HUAWEI-MateBook.LOCAL.",
                deviceID: "dev-1"
            ) == "HUAWEI-MateBook"
        )
        #expect(
            DeviceSync.resolveDeviceDisplayName(
                settingsName: nil,
                deviceName: nil,
                statusName: nil,
                hostname: "",
                deviceID: "dev-1"
            ) == "dev-1"
        )
    }

    @Test("TrustStore.syncDeviceNameHints updates hints without altering devicePub or requireE2EE")
    func trustStoreHintSync() throws {
        let secrets = MemorySecretStore()
        let store = TrustStore(store: secrets)
        try store.pin(DeviceTrustRecord(
            deviceID: "dev-enc",
            devicePub: "pinned-pub-key",
            requireE2EE: true,
            trustTier: .verifiedApp,
            pairedAt: "2026-12-01T00:00:00Z",
            deviceNameHint: "Frozen Old Name"
        ))

        let changed = store.syncDeviceNameHints(from: [
            makeDevice(id: "dev-enc", name: "Renamed Encrypted Mac", modeHint: "encrypted"),
            makeDevice(id: "dev-other", name: "Unpaired Normal", modeHint: "normal"),
        ])
        #expect(changed)

        // Reload from underlying SecretStore to verify persistence.
        let reloaded = TrustStore(store: secrets)
        let rec = try #require(reloaded.record(for: "dev-enc"))
        #expect(rec.deviceNameHint == "Renamed Encrypted Mac")
        #expect(rec.devicePub == "pinned-pub-key")
        #expect(rec.requireE2EE == true)
        #expect(reloaded.record(for: "dev-other") == nil)

        // Identical second sync is a no-op.
        #expect(!reloaded.syncDeviceNameHints(from: [
            makeDevice(id: "dev-enc", name: "Renamed Encrypted Mac", modeHint: "encrypted")
        ]))
    }

    @Test("LocalCache deletes plaintext slices on mode switch and prunes removed devices")
    func localCacheDeleteAndPrune() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("aa-device-sync-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = LocalCache(directory: dir)
        let sliceA = DeviceSessionSlice(projects: ["/a"], sessions: [
            MergedSessionItem(id: "s1", title: "A", agent: "claude", deviceID: "dev-a", cwd: "/a", state: "idle", updatedAt: "2026-12-13T00:00:00Z")
        ])
        let sliceB = DeviceSessionSlice(projects: ["/b"], sessions: [
            MergedSessionItem(id: "s2", title: "B", agent: "codex", deviceID: "dev-b", cwd: "/b", state: "idle", updatedAt: "2026-12-13T00:00:00Z")
        ])
        await cache.saveSessionSlice(sliceA, deviceID: "dev-a")
        await cache.saveSessionSlice(sliceB, deviceID: "dev-b")

        await cache.deleteSessionSlice(deviceID: "dev-a")
        #expect(await cache.sessionSlice(deviceID: "dev-a") == nil)
        #expect(await cache.sessionSlice(deviceID: "dev-b") == sliceB)

        await cache.saveSessionSlice(sliceA, deviceID: "dev-a")
        await cache.pruneSessionSlices(keeping: ["dev-a"])
        #expect(await cache.sessionSlice(deviceID: "dev-a") == sliceA)
        #expect(await cache.sessionSlice(deviceID: "dev-b") == nil)
    }

    @Test("SessionMerger marks offline devices stale while retaining cache and supports retainDevices")
    func sessionMergerOfflineAndRetain() {
        var merger = SessionMerger()
        let item = MergedSessionItem(id: "s1", title: "Hello", agent: "claude", deviceID: "dev-1", cwd: "/work", state: "idle", updatedAt: "2026-12-13T00:00:00Z")
        merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: "dev-1", status: "ok", value: DeviceSessionSlice(projects: ["/work"], sessions: [item])))
        merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: "dev-2", status: "ok", value: DeviceSessionSlice(projects: [], sessions: [])))
        #expect(merger.hasLiveTunnelSlice(for: "dev-1"))

        // Going offline clears live-tunnel flag & marks stale=true while keeping cached sessions intact.
        merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: "dev-1", status: "offline"))
        #expect(!merger.hasLiveTunnelSlice(for: "dev-1"))
        #expect(merger.deviceStates["dev-1"]?.status == "offline")
        #expect(merger.deviceStates["dev-1"]?.stale == true)
        #expect(merger.mergedSessions().count == 1)

        // retainDevices prunes disappeared devices cleanly.
        merger.retainDevices(["dev-2"])
        #expect(merger.slices["dev-1"] == nil)
        #expect(merger.deviceStates["dev-1"] == nil)
        #expect(merger.slices["dev-2"] != nil)
    }

    @Test("DeviceInfo and DeviceWatchEvent decode cleanly with or without split MCP policy flags (<= beta.5 compat)")
    func deviceInfoOptionalSplitMcpDecoding() throws {
        let legacyInfoJSON = """
        {
          "device_id": "dev-legacy",
          "device_name": "Mac Legacy",
          "device_color": null,
          "platform": "macos",
          "arch": "arm64",
          "hostname": "Mac.local",
          "os_release": "24.0.0",
          "node_version": "v24.0.0",
          "uptime_seconds": 42,
          "max_rpc_file_bytes": 10485760,
          "connector_version": "3.0.0-beta.5",
          "mode": "normal",
          "allow_mcp": true,
          "scratch_root": "/tmp/scratch",
          "settings": {
            "idle_sleep_seconds": 1800,
            "default_cwd": "/Users/test",
            "sort_mode": "recent",
            "device_name": "Mac Legacy",
            "device_color": null
          }
        }
        """
        let legacyInfo = try JSONDecoder().decode(DeviceInfo.self, from: Data(legacyInfoJSON.utf8))
        #expect(legacyInfo.allowMcp == true)
        #expect(legacyInfo.allowLocalMcp == nil)
        #expect(legacyInfo.allowCloudMcp == nil)

        let legacyWatchJSON = """
        {
          "type": "settings_updated",
          "info": \(legacyInfoJSON)
        }
        """
        let legacyWatch = try JSONDecoder().decode(DeviceWatchEvent.self, from: Data(legacyWatchJSON.utf8))
        #expect(legacyWatch.info?.deviceID == "dev-legacy")
        #expect(legacyWatch.info?.allowLocalMcp == nil)
        #expect(legacyWatch.info?.allowCloudMcp == nil)

        let modernInfoJSON = legacyInfoJSON.replacingOccurrences(
            of: "\"allow_mcp\": true,",
            with: "\"allow_mcp\": true, \"allow_local_mcp\": true, \"allow_cloud_mcp\": false,"
        )
        let modernInfo = try JSONDecoder().decode(DeviceInfo.self, from: Data(modernInfoJSON.utf8))
        #expect(modernInfo.allowLocalMcp == true)
        #expect(modernInfo.allowCloudMcp == false)
    }
}
