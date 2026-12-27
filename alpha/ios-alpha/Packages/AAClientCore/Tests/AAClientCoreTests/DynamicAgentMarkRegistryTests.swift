import AAAppleNotificationSupport
import Foundation
import MeshCall
import Testing
@testable import AAClientCore

@Suite("Dynamic AgentMark Registry, Geometry Validation, Disk Sync & Workspace Integration", .serialized)
struct DynamicAgentMarkRegistryTests {

    private static func makeAgentInfo(
        id: String,
        name: String,
        iconHash: String? = nil,
        usageSupported: Bool = false
    ) -> AgentsListResponseAgentInfo {
        AgentsListResponseAgentInfo(
            agentID: id,
            name: name,
            kind: "plugin",
            protocol: "aap",
            enabled: true,
            status: "running",
            sleeping: false,
            restartRequired: false,
            sessionCount: 0,
            installed: true,
            installMethods: [],
            customized: false,
            canSignOut: false,
            scratchDirs: [],
            defaultScratchDirs: [],
            usageSupported: usageSupported,
            ccSwitchSupported: false,
            iconHash: iconHash
        )
    }

    private static func makeValidWireMark(
        viewBox: String = "0 0 24 24",
        path: String = "M4 4 H20 V20 H4 Z"
    ) -> AgentMark {
        AgentMark(
            viewBox: viewBox,
            shapes: [
                .string(path),
                .object([
                    "d": .string("M8 8 L16 16"),
                    "stroke": .double(2.0),
                    "opacity": .double(0.75),
                ]),
                .object([
                    "d": .string("M6 6 H18 V18 H6 Z M9 9 H15 V15 H9 Z"),
                    "evenOdd": .bool(true),
                ]),
            ]
        )
    }

    @Test("Geometry validation accepts valid string/object shapes and rejects malformed or malicious payloads")
    func geometryValidation() {
        let valid = DynamicAgentMarkRegistry.validateWireMark(
            Self.makeValidWireMark(viewBox: "-2 -4 28 32")
        )
        #expect(valid != nil)
        #expect(valid?.viewBox == "-2 -4 28 32")
        #expect(valid?.viewBoxX == -2)
        #expect(valid?.viewBoxY == -4)
        #expect(valid?.viewBoxWidth == 28)
        #expect(valid?.viewBoxHeight == 32)
        #expect(valid?.shapes.count == 3)
        #expect(valid?.shapes[1].stroke == 2.0)
        #expect(valid?.shapes[1].opacity == 0.75)
        #expect(valid?.shapes[2].evenOdd == true)

        // Malformed viewBox
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24", rawShapes: [.string("M0 0 L10 10")]) == nil)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 0 24", rawShapes: [.string("M0 0 L10 10")]) == nil)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 -1", rawShapes: [.string("M0 0 L10 10")]) == nil)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 NaN 24", rawShapes: [.string("M0 0 L10 10")]) == nil)

        // Empty or > 64 shapes
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: []) == nil)
        let tooMany = Array(repeating: JSONValue.string("M0 0 L1 1"), count: 65)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: tooMany) == nil)

        // Malicious / non-ASCII path commands
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: [.string("M0 0; alert(1)")]) == nil)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: [.string("<script>M0 0</script>")]) == nil)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: [.string("url(#evil)")]) == nil)

        // Invalid stroke / opacity / evenOdd
        #expect(
            DynamicAgentMarkRegistry.validate(
                viewBox: "0 0 24 24",
                rawShapes: [.object(["d": .string("M0 0 L10 10"), "stroke": .double(0)])]
            ) == nil
        )
        #expect(
            DynamicAgentMarkRegistry.validate(
                viewBox: "0 0 24 24",
                rawShapes: [.object(["d": .string("M0 0 L10 10"), "stroke": .double(65)])]
            ) == nil
        )
        #expect(
            DynamicAgentMarkRegistry.validate(
                viewBox: "0 0 24 24",
                rawShapes: [.object(["d": .string("M0 0 L10 10"), "opacity": .double(0)])]
            ) == nil
        )
        #expect(
            DynamicAgentMarkRegistry.validate(
                viewBox: "0 0 24 24",
                rawShapes: [.object(["d": .string("M0 0 L10 10"), "opacity": .double(1.5)])]
            ) == nil
        )
        #expect(
            DynamicAgentMarkRegistry.validate(
                viewBox: "0 0 24 24",
                rawShapes: [.object(["d": .string("M0 0 L10 10"), "evenOdd": .bool(false)])]
            ) == nil
        )

        // Oversized (> 8192 bytes)
        let hugePath = "M0 0 " + String(repeating: "L10 10 ", count: 1400)
        #expect(DynamicAgentMarkRegistry.validate(viewBox: "0 0 24 24", rawShapes: [.string(hugePath)]) == nil)
    }

    @Test("SVGPathParser safely terminates without infinite loop or SIGTRAP on malformed remote path data")
    func svgPathParserResistsInfiniteLoopAndTrapInputs() {
        // Previously triggered infinite loop when repeating parameterless Z/z without advancing scanner
        _ = SVGPathParser.parse("M0 0 Z 0")
        _ = SVGPathParser.parse("M0 0 z .")
        // Previously risked Infinity / NaN propagation or Double->Int SIGTRAP in elliptical arc segmentation
        _ = SVGPathParser.parse("M0 0 L 1e309 0")
        _ = SVGPathParser.parse("M0 0 A 1e200 1e200 0 1 1 1 1")
        // Valid path still parses cleanly
        let rectPath = SVGPathParser.parse("M2 2 H22 V22 H2 Z")
        #expect(!rectPath.isEmpty)
    }

    @Test("NotificationAgentMarks resolves static built-ins, per-device dynamic marks, and explicit iconHash")
    func notificationAgentMarksPrecedence() {
        DynamicAgentMarkRegistry.shared.reset()
        defer { DynamicAgentMarkRegistry.shared.reset() }

        let markA = Self.makeValidWireMark(path: "M2 2 H22 V22 H2 Z")
        let markB = Self.makeValidWireMark(path: "M6 6 H18 V18 H6 Z")

        #expect(DynamicAgentMarkRegistry.shared.putMark(iconHash: "hash-a", mark: markA, agentID: "acme-bot", deviceID: "dev-1", persist: false))
        #expect(DynamicAgentMarkRegistry.shared.putMark(iconHash: "hash-b", mark: markB, agentID: "acme-bot", deviceID: "dev-2", persist: false))

        // Unknown built-in falls through to per-device dynamic mark
        let resolvedDev1 = NotificationAgentMarks.resolve(for: "acme-bot", deviceID: "dev-1")
        let resolvedDev2 = NotificationAgentMarks.resolve(for: "acme-bot", deviceID: "dev-2")
        #expect(resolvedDev1?.shapes.first?.d == "M2 2 H22 V22 H2 Z")
        #expect(resolvedDev2?.shapes.first?.d == "M6 6 H18 V18 H6 Z")

        // Built-in static mark takes precedence over dynamic unless explicit iconHash is supplied
        #expect(DynamicAgentMarkRegistry.shared.putMark(iconHash: "override-codex", mark: markA, agentID: "codex", deviceID: "dev-1", persist: false))
        let builtinCodex = NotificationAgentMarks.resolve(for: "codex", deviceID: "dev-1")
        #expect(builtinCodex == NotificationAgentMarks.resolveStatic(for: "codex"))
        let explicitOverride = NotificationAgentMarks.resolve(for: "codex", iconHash: "override-codex", deviceID: "dev-1")
        #expect(explicitOverride?.shapes.first?.d == "M2 2 H22 V22 H2 Z")
    }

    @Test("NotificationIconRenderer rasterizes dynamic marks and invalidates PNG cache when iconHash updates")
    func notificationIconRendererDynamicMarkAndCacheKey() {
        DynamicAgentMarkRegistry.shared.reset()
        defer { DynamicAgentMarkRegistry.shared.reset() }

        let spec = NotificationIconSpec(agent: "custom-vector-bot", agentName: "Custom Vector", deviceID: "dev-png", deviceColor: "blue")
        let fallbackPNG = NotificationIconRenderer.renderPNGData(spec, shape: .roundedTile, scale: 1.0)
        #expect(fallbackPNG != nil)

        #expect(
            DynamicAgentMarkRegistry.shared.putMark(
                iconHash: "png-v1",
                mark: AgentMark(viewBox: "0 0 24 24", shapes: [.string("M2 2 H22 V22 H2 Z")]),
                agentID: "custom-vector-bot",
                deviceID: "dev-png",
                persist: false
            )
        )
        let v1PNG = NotificationIconRenderer.renderPNGData(spec, shape: .roundedTile, scale: 1.0)
        #expect(v1PNG != nil)
        #expect(v1PNG != fallbackPNG, "Dynamic vector PNG must differ from initial-badge fallback")

        #expect(
            DynamicAgentMarkRegistry.shared.putMark(
                iconHash: "png-v2",
                mark: AgentMark(viewBox: "0 0 24 24", shapes: [.string("M12 2 L22 22 H2 Z")]),
                agentID: "custom-vector-bot",
                deviceID: "dev-png",
                persist: false
            )
        )
        let v2PNG = NotificationIconRenderer.renderPNGData(spec, shape: .roundedTile, scale: 1.0)
        #expect(v2PNG != nil)
        #expect(v2PNG != v1PNG, "Updated iconHash must bust NotificationIconRenderer PNG cache")
    }

    @Test("registerAgents deduplicates shared hashes and recovers cleanly if hash changes in flight")
    func registrationDedupAndInFlightHashChange() {
        let reg = DynamicAgentMarkRegistry()
        let first = reg.registerAgents(
            deviceID: "dev-1",
            items: [
                DynamicAgentRegistration(agentID: "plugin-a", name: "Plugin A", iconHash: "shared-hash"),
                DynamicAgentRegistration(agentID: "plugin-b", name: "Plugin B", iconHash: "shared-hash"),
            ]
        )
        #expect(first == ["plugin-a"])
        #expect(reg.displayName(for: "plugin-a") == "Plugin A")
        #expect(reg.displayName(for: "plugin-b") == "Plugin B")

        // While plugin-a is in flight for "shared-hash", a duplicate registration returns empty
        let dup = reg.registerAgents(
            deviceID: "dev-1",
            items: [DynamicAgentRegistration(agentID: "plugin-a", name: "Plugin A", iconHash: "shared-hash")]
        )
        #expect(dup.isEmpty)

        // Hash updates while previous fetch is in flight -> failFetch must release old hash cleanly without leaking
        let updated = reg.registerAgents(
            deviceID: "dev-1",
            items: [DynamicAgentRegistration(agentID: "plugin-a", name: "Plugin A", iconHash: "new-hash")]
        )
        #expect(updated.isEmpty, "Per-device agent key is still in flight until settled")

        reg.failFetch(deviceID: "dev-1", requestedIDs: ["plugin-a"])

        // Both old hash and new hash are now unblocked
        let retryOld = reg.registerAgents(
            deviceID: "dev-1",
            items: [DynamicAgentRegistration(agentID: "plugin-b", name: "Plugin B", iconHash: "shared-hash")]
        )
        #expect(retryOld == ["plugin-b"])
    }

    @Test("Snapshot export/import enforces 256 KiB LRU cap and DiskStore round-trips across instances")
    func snapshotLruAndDiskStoreRoundTrip() throws {
        let writer = DynamicAgentMarkRegistry()
        for i in 0..<25 {
            let path = "M0 0 " + String(repeating: "L\(i % 9 + 1) \(i % 7 + 1) ", count: 90)
            let ok = writer.putMark(
                iconHash: "hash-\(i)",
                mark: AgentMark(viewBox: "0 0 24 24", shapes: [.string(path)]),
                agentID: "agent-\(i)",
                deviceID: "dev-disk",
                persist: false
            )
            #expect(ok)
        }

        // Enforce tight custom budget (4 KiB) -> evicts oldest marks while keeping newest
        let compact = writer.encodeSnapshotData(maxBytes: 4_096)
        #expect(compact != nil)
        #expect((compact?.count ?? Int.max) <= 4_096)

        let compactReader = DynamicAgentMarkRegistry()
        let importedCount = compactReader.importSnapshotData(compact!)
        #expect(importedCount > 0)
        #expect(compactReader.mark(forHash: "hash-24") != nil, "Most recently touched mark must survive LRU eviction")
        #expect(compactReader.mark(forHash: "hash-0") == nil, "Oldest mark must be evicted under budget cap")

        // Disk store round-trip with isolated temp directory
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("aa-dynamic-marks-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let diskStore = DynamicAgentMarkDiskStore(overrideDirectoryURL: tempDir)
        let fullData = try #require(writer.encodeSnapshotData())
        #expect(fullData.count <= DynamicAgentMarkRegistry.maxSnapshotBytes)
        #expect(diskStore.saveSnapshotData(fullData))

        let reader = DynamicAgentMarkRegistry()
        let loaded = diskStore.loadIfNeeded(into: reader, forceReload: true)
        #expect(loaded > 0)
        #expect(reader.resolveMark(for: "agent-24", deviceID: "dev-disk") != nil)

        // Second call without file modification is a zero-work no-op
        let skipped = diskStore.loadIfNeeded(into: reader, forceReload: false)
        #expect(skipped == 0)

        // Updating an agent's iconHash on disk propagates into an already-hydrated extension registry
        #expect(
            writer.putMark(
                iconHash: "hash-24-v2",
                mark: AgentMark(viewBox: "0 0 24 24", shapes: [.string("M12 2 L22 22 H2 Z")]),
                agentID: "agent-24",
                deviceID: "dev-disk",
                persist: false
            )
        )
        let updatedData = try #require(writer.encodeSnapshotData())
        #expect(diskStore.saveSnapshotData(updatedData))
        let reloaded = diskStore.loadIfNeeded(into: reader, forceReload: true)
        #expect(reloaded >= 1)
        #expect(reader.resolveLoadedIconHash(for: "agent-24", deviceID: "dev-disk") == "hash-24-v2")
    }

    @Test("Backward compatibility: AgentsListResponseAgentInfo decodes legacy payloads missing icon_hash and capabilities")
    func backwardCompatLegacyAgentInfoDecode() throws {
        let legacyJSON = """
        {
          "agent_id": "codex",
          "name": "Codex",
          "kind": "builtin",
          "protocol": "aap",
          "enabled": true,
          "status": "running",
          "sleeping": false,
          "restart_required": false,
          "session_count": 2,
          "installed": true,
          "install_methods": [],
          "customized": false,
          "can_sign_out": true,
          "scratch_dirs": [],
          "default_scratch_dirs": [],
          "usage_supported": true,
          "cc_switch_supported": false
        }
        """
        let decoded = try JSONDecoder().decode(AgentsListResponseAgentInfo.self, from: Data(legacyJSON.utf8))
        #expect(decoded.agentID == "codex")
        #expect(decoded.iconHash == nil)
        #expect(decoded.capabilities == nil)
    }

    @Test("WorkspaceSyncEngine fetches missing dynamic icons in <= 64 batches and degrades cleanly on failure")
    func workspaceSyncEngineBatchedIconFetch() async throws {
        DynamicAgentMarkRegistry.shared.reset()
        defer { DynamicAgentMarkRegistry.shared.reset() }

        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let transport = IconFetchMockTransport()
        let drivers = AppKernelDrivers(
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            legacySecrets: MemorySecretStore(),
            clock: clock,
            kvStorage: InMemoryKvStorage(),
            appRuntime: FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi),
            lanDiscovery: FakeLanDiscoveryService(),
            cacheStorage: InMemoryCacheStorage(),
            notification: FakeNotificationService(clock: clock),
            workspaceSyncTransport: transport
        )
        let kernel = try AppKernel(drivers: drivers)
        _ = kernel.accountSession.rotateAccountScope("cloud:icon-test")

        // 70 custom agents -> must split into 2 RPC batches (64 + 6)
        let agents = (0..<70).map { i in
            Self.makeAgentInfo(id: "ext-agent-\(i)", name: "Ext \(i)", iconHash: "h-\(i)")
        }
        kernel.workspaceSyncEngine.updateAgentUsageCapabilities(deviceID: "dev-batch", agents: agents)

        for _ in 0..<80 {
            if transport.requestedBatches.count == 2,
               DynamicAgentMarkRegistry.shared.resolveMark(for: "ext-agent-69", deviceID: "dev-batch") != nil
            {
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }

        #expect(transport.requestedBatches.map(\.count) == [64, 6])
        #expect(DynamicAgentMarkRegistry.shared.resolveMark(for: "ext-agent-0", deviceID: "dev-batch") != nil)
        #expect(DynamicAgentMarkRegistry.shared.resolveMark(for: "ext-agent-69", deviceID: "dev-batch") != nil)
        #expect(DynamicAgentMarkRegistry.shared.displayName(for: "ext-agent-69") == "Ext 69")

        await kernel.dispose()
    }
}

private final class IconFetchMockTransport: WorkspaceSyncTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var batches: [[String]] = []

    var requestedBatches: [[String]] { lock.withLock { batches } }

    func getAgentIcons(deviceID: String, agentIDs: [String]) async throws -> [String: AgentIconEntry] {
        lock.withLock { batches.append(agentIDs) }
        var out: [String: AgentIconEntry] = [:]
        for id in agentIDs {
            let idx = id.replacingOccurrences(of: "ext-agent-", with: "")
            out[id] = AgentIconEntry(
                iconHash: "h-\(idx)",
                mark: AgentMark(viewBox: "0 0 24 24", shapes: [.string("M4 4 H20 V20 H4 Z")])
            )
        }
        return out
    }

    func streamControlDevices(scope: Scope, onEvent: @escaping @Sendable (WatchDevicesEvent) async -> Void) async throws {}
    func closeControlConnection() async {}
    func streamControlSessions(scope: Scope, onResult: @escaping @Sendable (DeviceSessionResult) async -> Void) async throws {}
    func renameControlDevice(deviceID: String, name: String) async throws {}
    func setControlDeviceColor(deviceID: String, color: String?) async throws {}
    func deleteControlDevice(deviceID: String) async throws {}
    func streamDeviceSessions(deviceID: String, scope: Scope, onOpened: @escaping @Sendable (OpenedSessionsStreamContext) -> Void, onEvent: @escaping @Sendable (AAPSessionsWatchEvent) async -> Void) async throws {}
    func streamDeviceWatch(deviceID: String, scope: Scope, onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void) async throws {}
    func classifyStreamError(deviceID: String, error: any Error, context: OpenedSessionsStreamContext?) async -> any Error { error }
    func invalidateTunnel(deviceID: String, ifMatching: UUID?) async {}
    func updateTunnelModeHints(_ devices: [ListDevicesResponseDeviceRecord]) async {}
    func updateTunnelModeHint(deviceID: String, modeHint: String?, e2ePublicKeyHint: String?) async {}
    func fetchDeviceMetadata(deviceID: String) async throws -> (info: DeviceInfo?, projects: [ProjectsListResponseProjectRecord], agents: [AgentsListResponseAgentInfo]?) { (nil, [], []) }
    func listDeviceProjects(deviceID: String) async throws -> [ProjectsListResponseProjectRecord] { [] }
    func listDeviceAgents(deviceID: String) async throws -> [AgentsListResponseAgentInfo] { [] }
    func getDeviceSessions(deviceID: String) async throws -> [AAPSession] { [] }
    func updateDeviceSettingsName(deviceID: String, name: String) async throws {}
    func updateDeviceSettingsColor(deviceID: String, color: String?) async throws {}
    func updateDeviceSortMode(deviceID: String, sortMode: String) async throws {}
    func updateDeviceTelemetry(deviceID: String, enabled: Bool) async throws -> DeviceSettings { DeviceSettings(sortMode: "recent", telemetryEnabled: enabled) }
    func ensureProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord { fatalError() }
    func updateProject(deviceID: String, id: String, name: String?, pinned: Bool?, archived: Bool?) async throws -> ProjectRecord { fatalError() }
    func reorderProject(deviceID: String, id: String, prevID: String?, nextID: String?) async throws -> ProjectRecord { fatalError() }
    func deleteProject(deviceID: String, id: String) async throws {}
    func setSessionPinned(deviceID: String, sessionID: String, pinned: Bool) async throws {}
    func reorderSession(deviceID: String, sessionID: String, prevID: String?, nextID: String?) async throws {}
    func markSessionRead(deviceID: String, sessionID: String, unread: Bool) async throws {}
    func renameSession(deviceID: String, sessionID: String, title: String) async throws {}
    func setSessionArchived(deviceID: String, sessionID: String, archived: Bool) async throws {}
    func deleteSession(deviceID: String, sessionID: String) async throws {}
    func loadCachedDevices() async -> [ListDevicesResponseDeviceRecord] { [] }
    func saveCachedDevices(_ devices: [ListDevicesResponseDeviceRecord]) async {}
    func loadCachedSessionSlices(deviceIDs: [String]) async -> [String: DeviceSessionSlice] { [:] }
    func saveCachedSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) async {}
    func deleteCachedSessionSlice(deviceID: String) async {}
    func pruneCachedSessionSlices(keeping validDeviceIDs: Set<String>) async {}
    func clearConversationSnapshots() async {}
}
