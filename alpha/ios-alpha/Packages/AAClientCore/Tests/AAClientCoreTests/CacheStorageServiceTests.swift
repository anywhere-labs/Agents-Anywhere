import Foundation
import MeshCall
import Testing
@testable import AAClientCore

@Suite("Layer 2 CacheStorageService, LocalCache & SubscriptionUsageStore pure-memory parity")
struct CacheStorageServiceTests {

    @Test("InMemoryCacheStorage round-trip, stats counters, and write fault injection")
    func inMemoryRoundTripCountersAndFaultInjection() throws {
        let storage = InMemoryCacheStorage()
        let payload = Data([1, 2, 3, 4])

        #expect(try storage.readBytes(namespace: "account:u1", key: "blob.bin") == nil)
        try storage.writeBytes(namespace: "account:u1", key: "blob.bin", data: payload)
        #expect(try storage.readBytes(namespace: "account:u1", key: "blob.bin") == payload)

        try storage.writeText(namespace: "account:u1", key: "greeting.txt", text: "你好 Wave B")
        #expect(try storage.readText(namespace: "account:u1", key: "greeting.txt") == "你好 Wave B")
        #expect(try storage.listKeys(namespace: "account:u1") == ["blob.bin", "greeting.txt"])

        try storage.remove(namespace: "account:u1", key: "blob.bin")
        #expect(try storage.readBytes(namespace: "account:u1", key: "blob.bin") == nil)
        #expect(try storage.listKeys(namespace: "account:u1") == ["greeting.txt"])

        #expect(storage.readCount == 4)
        #expect(storage.writeCount == 2)
        #expect(storage.removeCount == 1)
        #expect(storage.listCount == 2)

        storage.injectWriteError(CacheStorageError.ioFailure("simulated disk full"))
        #expect(throws: CacheStorageError.self) {
            try storage.writeBytes(namespace: "account:u1", key: "fail.bin", data: payload)
        }
        storage.injectWriteError(nil)

        try storage.clear(namespace: "account:u1")
        #expect(storage.clearCount == 1)
        #expect(try storage.listKeys(namespace: "account:u1").isEmpty)
        #expect(storage.namespaces().isEmpty)

        storage.resetStats()
        #expect(storage.readCount == 0)
        #expect(storage.writeCount == 0)
    }

    @Test("Path traversal, control chars, separators, and blank identifiers are rejected across all operations")
    func rejectsPathTraversalAndControlChars() {
        let storage = InMemoryCacheStorage()
        let badValues = [
            "",
            "   ",
            ".",
            "..",
            "../secret",
            "a..b",
            "dir/file",
            "dir\\file",
            "bad\u{0}key",
            "line\nbreak",
            "tab\tchar",
            "del\u{7F}char",
            String(repeating: "a", count: 256),
        ]

        for bad in badValues {
            #expect(throws: CacheStorageError.self) {
                _ = try storage.readBytes(namespace: bad, key: "ok.json")
            }
            #expect(throws: CacheStorageError.self) {
                _ = try storage.readBytes(namespace: "default", key: bad)
            }
            #expect(throws: CacheStorageError.self) {
                try storage.writeBytes(namespace: bad, key: "ok.json", data: Data([1]))
            }
            #expect(throws: CacheStorageError.self) {
                try storage.writeBytes(namespace: "default", key: bad, data: Data([1]))
            }
            #expect(throws: CacheStorageError.self) {
                try storage.remove(namespace: bad, key: "ok.json")
            }
            #expect(throws: CacheStorageError.self) {
                try storage.remove(namespace: "default", key: bad)
            }
            #expect(throws: CacheStorageError.self) {
                try storage.clear(namespace: bad)
            }
            #expect(throws: CacheStorageError.self) {
                _ = try storage.listKeys(namespace: bad)
            }
            #expect(throws: CacheStorageError.self) {
                _ = try storage.forNamespace(bad)
            }
        }
    }

    @Test("Segment encoding preserves legacy names and avoids collisions")
    func segmentEncodingPreservesLegacyAndAvoidsCollisions() throws {
        #expect(CacheStorageKeyValidator.sanitizeNamespace("   ") == "default")

        // Cross-platform golden vectors: must match Android `CacheStorageServiceTest` byte-for-byte.
        let longPrefix = String(repeating: "x", count: 250)
        let goldenVectors: [(String, String)] = [
            ("a:b", "a-b--6783a31eabf68ccc0660f935c0826282"),
            ("a_b", "a_b--648fa9b31bc7ff7eb914e7a7180f07e0"),
            ("a..b", "a-b--f62b42414c514fa689d3e087ba397c60"),
            ("ab", "ab--fb8e20fc2e4c3f248c60c39bd652f3c1"),
            ("UserA", "UserA--da95c3bd7566ac8c92937f9a0d11cd06"),
            ("usera", "usera--43595993db0980e4b214bd521a3d324d"),
            ("lan-local", "lan-local--b01a4767a678f1822c7e811c61b423e0"),
            ("https://v3.agents-anywhere.com/api/control::usr_123", "https-v3-agents-anywhere-com-api--ad7a1a1d96bdbe5e1eab2ec19f0ccfa5"),
            ("../..", "acct--0cfd1c96cbc0c0e025888750a8b75d7d"),
            ("   ", "acct--0aad7da77d2ed59c396c99a74e49f3a4"),
            ("用户", "acct--0d0e1a86b3aa787709b00329fcd32b5b"),
            ("你好", "acct--670d9743542cae3ea7ebe36af56bd536"),
            ("用户A", "A--0705b5f12cb6c9aa55aded6a16b638c3"),
            ("用户B", "B--f215a77d9326191bddf0515359976990"),
            ("e\u{0301}", "e--bf12767b0f2a56b2190075bae8169f65"),
            ("\(longPrefix)1", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx--559b548f548be2a445de60e704ce18f1"),
            ("\(longPrefix)2", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx--c3af5d9788003e0284fa64e174d37791"),
        ]
        var outputs = Set<String>()
        var lowerOutputs = Set<String>()
        for (raw, expected) in goldenVectors {
            let actual = CacheStorageKeyValidator.accountNamespace(for: raw)
            #expect(actual == expected, "Golden vector mismatch for \(raw)")
            #expect(LocalCache.accountNamespace(for: raw) == expected)
            #expect(try CacheStorageKeyValidator.validateNamespace(actual) == actual)
            #expect(outputs.insert(actual).inserted, "Collision detected for \(raw) -> \(actual)")
            #expect(lowerOutputs.insert(actual.lowercased()).inserted, "Case-insensitive FS collision for \(raw) -> \(actual)")
        }
        #expect(CacheStorageKeyValidator.sanitizeNamespace("a..b") == CacheStorageKeyValidator.accountNamespace(for: "a..b"))
        #expect(CacheStorageKeyValidator.sanitizeNamespace(".") == CacheStorageKeyValidator.accountNamespace(for: "."))

        #expect(try CacheStorageKeyValidator.encodeFileSegment("devices.json") == "devices.json")
        #expect(try CacheStorageKeyValidator.encodeFileSegment("slice_abc-123.json") == "slice_abc-123.json")

        let encColon = try CacheStorageKeyValidator.encodeFileSegment("account:u1", isNamespace: true)
        let encUnderscore = try CacheStorageKeyValidator.encodeFileSegment("account_u1", isNamespace: true)
        let encLiteralPct = try CacheStorageKeyValidator.encodeFileSegment("account%3Au1", isNamespace: true)
        #expect(encColon != encUnderscore)
        #expect(encColon != encLiteralPct)
        #expect(CacheStorageKeyValidator.decodeFileSegment(encColon) == "account:u1")
        #expect(CacheStorageKeyValidator.decodeFileSegment(encUnderscore) == "account_u1")
        #expect(CacheStorageKeyValidator.decodeFileSegment(encLiteralPct) == "account%3Au1")
    }

    @Test("Multi-account namespace isolation ensures clear(namespace:) never harms sibling accounts")
    func multiAccountNamespaceIsolation() throws {
        let storage = InMemoryCacheStorage()
        let acctA = try storage.forNamespace("account:alpha")
        let acctB = try storage.forNamespace("account:beta")
        let lan = try storage.forNamespace("lan-local")

        try acctA.writeText(key: "devices.json", text: #"["a"]"#)
        try acctB.writeText(key: "devices.json", text: #"["b"]"#)
        try lan.writeText(key: "devices.json", text: #"["lan"]"#)

        try acctA.clear()
        #expect(try acctA.readText(key: "devices.json") == nil)
        #expect(try acctB.readText(key: "devices.json") == #"["b"]"#)
        #expect(try lan.readText(key: "devices.json") == #"["lan"]"#)
    }

    @Test("LocalCache and SubscriptionUsageStore pure-memory round-trip, multi-account isolation, and corrupt data resilience")
    @MainActor
    func localCacheAndSubscriptionUsagePureMemoryAndCorruptResilience() async throws {
        let storage = InMemoryCacheStorage()
        let cacheA = LocalCache(storage: storage, namespace: LocalCache.accountNamespace(for: "user-a"))
        let cacheB = LocalCache(storage: storage, namespace: LocalCache.accountNamespace(for: "user-b"))

        let devA = ListDevicesResponseDeviceRecord(
            id: "dev-a",
            name: "Studio A",
            platform: "macos",
            connectorVersion: "3.0.1",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-26T00:00:00Z",
            lastSeenAt: "2026-12-26T00:00:00Z"
        )
        let devB = ListDevicesResponseDeviceRecord(
            id: "dev-b",
            name: "Studio B",
            platform: "macos",
            connectorVersion: "3.0.1",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-26T00:00:00Z",
            lastSeenAt: "2026-12-26T00:00:00Z"
        )
        await cacheA.saveDevices([devA])
        await cacheB.saveDevices([devB])
        #expect(await cacheA.devices() == [devA])
        #expect(await cacheB.devices() == [devB])

        let slice = DeviceSessionSlice(projects: ["/repo"], sessions: [
            MergedSessionItem(
                id: "claude:s1",
                title: "Wave B",
                agent: "claude",
                deviceID: "dev-a",
                cwd: "/repo",
                state: "idle",
                updatedAt: "2026-12-26T00:00:00Z"
            ),
        ])
        await cacheA.saveSessionSlice(slice, deviceID: "dev-a")
        #expect(await cacheA.sessionSlice(deviceID: "dev-a") == slice)

        let snap = CachedAAPSnapshot(
            deviceID: "dev-a",
            sessionID: "claude:s1",
            snapshot: .object(["v": .int(1)]),
            savedAt: Date(timeIntervalSince1970: 1_800_000_000)
        )
        await cacheA.saveConversationSnapshot(snap)
        #expect(await cacheA.conversationSnapshot(deviceID: "dev-a", sessionID: "claude:s1") == snap)
        await cacheA.clearConversationSnapshots()
        #expect(await cacheA.conversationSnapshot(deviceID: "dev-a", sessionID: "claude:s1") == nil)
        #expect(await cacheA.sessionSlice(deviceID: "dev-a") == slice)

        // Clearing account A leaves account B untouched.
        await cacheA.clear()
        #expect(await cacheA.devices().isEmpty)
        #expect(await cacheB.devices() == [devB])

        // Corrupt JSON recovers cleanly instead of crashing.
        let nsB = LocalCache.accountNamespace(for: "user-b")
        try storage.writeBytes(namespace: nsB, key: LocalCache.devicesKey, data: Data("{broken".utf8))
        #expect(await cacheB.devices().isEmpty)

        // Write error does not crash LocalCache.
        storage.injectWriteError(CacheStorageError.ioFailure("read-only volume"))
        await cacheB.saveDevices([devB])
        storage.injectWriteError(nil)

        // SubscriptionUsageStore with CacheStorageSubscriptionUsagePersistence: 0ms cold-start & corrupt tolerance.
        let scope = Scope.root("ios-cache-usage-test")
        defer { scope.disposeAsync() }
        let clock = FakeClockService(initialNowMs: 1_750_000_000_000)
        let usagePersistence = CacheStorageSubscriptionUsagePersistence(storage: storage, namespace: "user-b")
        let usageStore = SubscriptionUsageStore(ownerScope: scope, clock: clock, persistence: usagePersistence)

        let task = usageStore.load(deviceID: "dev-b", agentID: "claude", force: false) { _, agID, _ in
            SubscriptionUsageResponse(
                agentID: agID,
                supported: true,
                cached: false,
                usage: .init(
                    status: "ok",
                    plan: "Max 20x",
                    windows: [.init(name: "five_hour", usedPercent: 42, resetsAt: nil)],
                    queriedAt: 1_750_000_000_000
                )
            )
        }
        await task.value
        #expect(usageStore.entry(deviceID: "dev-b", agentID: "claude").usage?.plan == "Max 20x")

        // New store cold-starts at 0ms from InMemoryCacheStorage.
        let warmStore = SubscriptionUsageStore(ownerScope: scope, clock: clock, persistence: usagePersistence)
        #expect(warmStore.entry(deviceID: "dev-b", agentID: "claude").usage?.plan == "Max 20x")
        #expect(warmStore.entry(deviceID: "dev-b", agentID: "claude").cached == true)

        // Corrupt usage JSON degrades to empty map cleanly.
        try storage.writeBytes(
            namespace: "user-b",
            key: CacheStorageSubscriptionUsagePersistence.storageKey,
            data: Data([0xFF, 0x00, 0x7B])
        )
        #expect(usagePersistence.loadSubscriptionUsageMap().isEmpty)
    }

    @Test("mountPeripheralServices registers PeripheralKeys.cacheStorage on Scope")
    func mountPeripheralServicesRegistersCacheStorage() throws {
        let scope = Scope.root("ios-peripheral-cache-test")
        defer { scope.disposeAsync() }
        let mem = InMemoryCacheStorage()
        let mounted = try mountPeripheralServices(
            scope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: FakeClockService(),
            cacheStorage: mem
        )
        #expect(mounted.cacheStorage as AnyObject === mem)
        let resolved = try scope.require(PeripheralKeys.cacheStorage)
        #expect(resolved as AnyObject === mem)
    }
}
