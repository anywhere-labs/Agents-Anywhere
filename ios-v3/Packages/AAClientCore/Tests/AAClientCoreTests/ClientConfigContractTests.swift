import AAClientCore
import Foundation
import Testing

/// Deterministic golden contract & behavior verification for `LocalConfigService`,
/// `ClientConfigKeys`, `ConfigMigration`, and Cordis lexical Scope shadowing against
/// `alpha/contracts/aa-v3/client-config.json`.
///
/// 1:1 mirror of Android `ClientConfigContractTest.kt`.
@Suite("Client Local Config SSOT Contract & Scoped Shadowing")
struct ClientConfigContractTests {

    private struct SimulatedMigrationCrash: Error {}
    private struct SimulatedStorageIOError: Error {}

    private static func loadContract() throws -> [String: Any] {
        var dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        for _ in 0..<8 {
            let alphaCandidate = dir.appendingPathComponent("alpha/contracts/aa-v3/client-config.json")
            if FileManager.default.fileExists(atPath: alphaCandidate.path) {
                let data = try Data(contentsOf: alphaCandidate)
                return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            }
            let directCandidate = dir.appendingPathComponent("contracts/aa-v3/client-config.json")
            if dir.lastPathComponent == "alpha", FileManager.default.fileExists(atPath: directCandidate.path) {
                let data = try Data(contentsOf: directCandidate)
                return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            }
            dir = dir.deletingLastPathComponent()
        }
        Issue.record("Could not locate alpha/contracts/aa-v3/client-config.json")
        return [:]
    }

    private static func parseKvSeedEntry(_ dict: [String: Any]) throws -> KvValue {
        let type = try #require(dict["type"] as? String)
        let raw = try #require(dict["value"])
        switch type {
        case "string":
            return .string(try #require(raw as? String))
        case "bool":
            return .bool(try #require(raw as? Bool))
        case "int64":
            return .int64((try #require(raw as? NSNumber)).int64Value)
        case "double":
            return .double((try #require(raw as? NSNumber)).doubleValue)
        case "string_list":
            return .stringList(try #require(raw as? [String]))
        case "string_map":
            return .stringMap(try #require(raw as? [String: String]))
        default:
            Issue.record("Unsupported seed type: \(type)")
            return .string("")
        }
    }

    private static func parseRawVector(rawType: String, raw: Any) throws -> KvValue {
        switch rawType {
        case "string":
            return .string(try #require(raw as? String))
        case "bool":
            return .bool(try #require(raw as? Bool))
        case "int64":
            return .int64((try #require(raw as? NSNumber)).int64Value)
        case "double":
            return .double((try #require(raw as? NSNumber)).doubleValue)
        case "string_list":
            return .stringList(try #require(raw as? [String]))
        case "string_map":
            return .stringMap(try #require(raw as? [String: String]))
        default:
            Issue.record("Unsupported raw_type: \(rawType)")
            return .string("")
        }
    }

    private static func readKey(_ config: any LocalConfigDomain, keyID: String, platform: String = "ios") -> Any? {
        switch keyID {
        case "ui.appearance": return config.get(ClientConfigKeys.uiAppearance)
        case "ui.sort_mode": return config.get(ClientConfigKeys.uiSortMode)
        case "ui.chat_font_size": return config.get(ClientConfigKeys.uiChatFontSize)
        case "chat.detail": return config.get(ClientConfigKeys.chatDetail)
        case "chat.subagent_detail": return config.get(ClientConfigKeys.chatSubagentDetail)
        case "chat.send_while_running": return config.get(ClientConfigKeys.chatSendWhileRunning)
        case "composer.placement": return config.get(ClientConfigKeys.composerPlacement)
        case "chat.auto_reorder_session_on_send": return config.get(ClientConfigKeys.chatAutoReorderSessionOnSend)
        case "chat.auto_reorder_project_on_send": return config.get(ClientConfigKeys.chatAutoReorderProjectOnSend)
        case "notifications.push_enabled": return config.get(ClientConfigKeys.notificationsPushEnabled)
        case "notifications.on_approval": return config.get(ClientConfigKeys.notificationsOnApproval)
        case "notifications.on_question": return config.get(ClientConfigKeys.notificationsOnQuestion)
        case "notifications.question_sound": return config.get(ClientConfigKeys.notificationsQuestionSound)
        case "notifications.on_complete": return config.get(ClientConfigKeys.notificationsOnComplete)
        case "notifications.on_error": return config.get(ClientConfigKeys.notificationsOnError)
        case "notifications.sound": return config.get(ClientConfigKeys.notificationsSound)
        case "notifications.only_when_background":
            return config.get(ClientConfigKeys.notificationsOnlyWhenBackground(platform: platform))
        case "notifications.shared_activity": return config.get(ClientConfigKeys.notificationsSharedActivity)
        case "workspace.shared_device_colors": return config.get(ClientConfigKeys.workspaceSharedDeviceColors)
        case "connection.server_url": return config.get(ClientConfigKeys.connectionServerURL)
        case "connection.web_origin": return config.get(ClientConfigKeys.connectionWebOrigin)
        case "connection.lan_only_mode": return config.get(ClientConfigKeys.connectionLanOnlyMode)
        case "app.privacy_consented": return config.get(ClientConfigKeys.appPrivacyConsented)
        case "app.onboarding_seen": return config.get(ClientConfigKeys.appOnboardingSeen)
        case "telemetry.enabled": return config.get(ClientConfigKeys.telemetryEnabled)
        case "telemetry.anon_id": return config.get(ClientConfigKeys.telemetryAnonID)
        case "telemetry.anon_id_month": return config.get(ClientConfigKeys.telemetryAnonIDMonth)
        case "updates.allow_prerelease": return config.get(ClientConfigKeys.updatesAllowPrerelease)
        case "updates.auto_download": return config.get(ClientConfigKeys.updatesAutoDownload)
        case "updates.ignored_versions": return config.get(ClientConfigKeys.updatesIgnoredVersions)
        case "updates.last_checked_at_ms": return config.get(ClientConfigKeys.updatesLastCheckedAtMs)
        default:
            Issue.record("Unknown keyID: \(keyID)")
            return nil
        }
    }

    private static func expectMatches(_ actual: Any?, expected: Any, context: String) {
        if expected is NSNull {
            #expect(actual == nil, "\(context): expected nil, got \(String(describing: actual))")
            return
        }
        if let s = expected as? String {
            #expect(actual as? String == s, "\(context): expected \(s), got \(String(describing: actual))")
        } else if let num = expected as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                #expect(actual as? Bool == num.boolValue, "\(context): expected \(num.boolValue), got \(String(describing: actual))")
            } else {
                #expect(actual as? Int64 == num.int64Value, "\(context): expected \(num.int64Value), got \(String(describing: actual))")
            }
        } else if let arr = expected as? [String] {
            #expect(actual as? [String] == arr, "\(context): expected \(arr), got \(String(describing: actual))")
        } else if let dict = expected as? [String: String] {
            #expect(actual as? [String: String] == dict, "\(context): expected \(dict), got \(String(describing: actual))")
        } else {
            Issue.record("\(context): unsupported expected type \(type(of: expected))")
        }
    }

    @Test("Catalog matches client-config.json keys, scopes, chrome_pref flags, and denylist")
    func catalogMatchesContract() throws {
        let contract = try Self.loadContract()
        let keys = try #require(contract["keys"] as? [[String: Any]])
        #expect(keys.count == ClientConfigKeys.allKeys.count)

        var expectedChrome = Set<String>()
        for entry in keys {
            let id = try #require(entry["id"] as? String)
            let scopeStr = try #require(entry["scope"] as? String)
            let chromePref = try #require(entry["chrome_pref"] as? Bool)
            let key = try #require(ClientConfigKeys.keyByID[id], "Missing key \(id)")
            #expect(key.scope == (scopeStr == "account" ? .account : .device))
            #expect(key.isChromePref == chromePref)
            if chromePref { expectedChrome.insert(id) }
        }
        #expect(Set(ClientConfigKeys.chromePrefKeys.map(\.id)) == expectedChrome)

        let denylist = try #require(contract["sensitive_key_denylist"] as? [String])
        #expect(denylist == ConfigKeySecurity.denylist)
    }

    @Test("Golden defaults and normalization vectors hold")
    func goldenDefaultsAndNormalization() throws {
        let contract = try Self.loadContract()
        let vectors = try #require(contract["vectors"] as? [String: Any])

        let defaults = try #require(vectors["defaults"] as? [[String: Any]])
        for entry in defaults {
            let keyID = try #require(entry["key"] as? String)
            let platform = try #require(entry["platform"] as? String)
            let expect = try #require(entry["expect"])
            let config = LocalConfigService(storage: InMemoryKvStorage())
            config.hydrateSync()
            let actual = Self.readKey(config, keyID: keyID, platform: platform == "default" ? "ios" : platform)
            Self.expectMatches(actual, expected: expect, context: "default \(keyID) (\(platform))")
        }

        let norm = try #require(vectors["normalization"] as? [[String: Any]])
        for entry in norm {
            let keyID = try #require(entry["key"] as? String)
            let rawType = try #require(entry["raw_type"] as? String)
            let raw = try #require(entry["raw"])
            let expect = try #require(entry["expect"])
            let kv = try Self.parseRawVector(rawType: rawType, raw: raw)
            let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: [keyID: kv]])
            let config = LocalConfigService(storage: storage)
            config.hydrateSync()
            let actual = Self.readKey(config, keyID: keyID)
            Self.expectMatches(actual, expected: expect, context: "normalize \(keyID)")
        }
    }

    @Test("Golden legacy migration vectors backfill canonical and preserve legacy keys")
    func goldenLegacyMigration() async throws {
        let contract = try Self.loadContract()
        let vectors = try #require(contract["vectors"] as? [String: Any])
        let legacyList = try #require(vectors["legacy_migration"] as? [[String: Any]])

        for entry in legacyList {
            let name = try #require(entry["name"] as? String)
            let keyID = try #require(entry["key"] as? String)
            let seedDict = try #require(entry["seed"] as? [String: [String: Any]])
            let expect = try #require(entry["expect"])
            let expectCanonical = try #require(entry["expect_canonical_persisted"] as? Bool)
            let expectLegacy = try #require(entry["expect_legacy_preserved"] as? String)

            var seed: [String: KvValue] = [:]
            for (k, v) in seedDict {
                seed[k] = try Self.parseKvSeedEntry(v)
            }
            let appScope = Scope.root("test-\(name)")
            let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: seed])
            let config = LocalConfigService(storage: storage, appScope: appScope)
            config.hydrateSync()

            let actual = Self.readKey(config, keyID: keyID)
            Self.expectMatches(actual, expected: expect, context: "legacy[\(name)]")
            try await config.flush()

            if expectCanonical {
                #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: keyID) != nil)
            }
            #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: expectLegacy) != nil)
            await appScope.dispose()
        }
    }

    @Test("Golden account isolation vectors hold")
    func goldenAccountIsolation() async throws {
        let contract = try Self.loadContract()
        let vectors = try #require(contract["vectors"] as? [String: Any])
        let suites = try #require(vectors["account_isolation"] as? [[String: Any]])

        for suite in suites {
            let steps = try #require(suite["steps"] as? [[String: Any]])
            let appScope = Scope.root("acct-iso")
            let storage = InMemoryKvStorage()
            let config = LocalConfigService(storage: storage, appScope: appScope)
            config.hydrateSync()
            var activeAcctScope: Scope?

            for step in steps {
                let op = try #require(step["op"] as? String)
                switch op {
                case "bind_account":
                    if let prev = activeAcctScope { await prev.dispose() }
                    let aid = try #require(step["account_id"] as? String)
                    let nextScope = try appScope.fork("account:\(aid)")
                    activeAcctScope = nextScope
                    config.bindAccountScope(accountID: aid, accountScope: nextScope)
                case "unbind_account":
                    if let prev = activeAcctScope { await prev.dispose() }
                    activeAcctScope = nil
                    config.unbindAccountScope()
                case "get_bool", "get_string", "get_string_map":
                    let keyID = try #require(step["key"] as? String)
                    let expect = try #require(step["expect"])
                    Self.expectMatches(Self.readKey(config, keyID: keyID), expected: expect, context: "\(op)(\(keyID))")
                case "set_string":
                    let keyID = try #require(step["key"] as? String)
                    let val = try #require(step["value"] as? String)
                    if keyID == "chat.detail" { config.set(ClientConfigKeys.chatDetail, val) }
                case "set_bool":
                    let keyID = try #require(step["key"] as? String)
                    let val = try #require(step["value"] as? Bool)
                    if keyID == "notifications.shared_activity" { config.set(ClientConfigKeys.notificationsSharedActivity, val) }
                case "set_string_map":
                    let keyID = try #require(step["key"] as? String)
                    let val = try #require(step["value"] as? [String: String])
                    if keyID == "workspace.shared_device_colors" { config.set(ClientConfigKeys.workspaceSharedDeviceColors, val) }
                default:
                    Issue.record("Unknown op: \(op)")
                }
            }
            await appScope.dispose()
        }
    }

    @Test("Sensitive keys and reserved __config.* meta keys are rejected")
    func sensitiveAndReservedMetaKeysRejected() throws {
        let contract = try Self.loadContract()
        let vectors = try #require(contract["vectors"] as? [String: Any])
        let sec = try #require(vectors["sensitive_keys"] as? [String: Any])
        let rejected = try #require(sec["rejected"] as? [String])
        let allowed = try #require(sec["allowed"] as? [String])

        let storage = InMemoryKvStorage()
        let config = LocalConfigService(storage: storage)
        config.hydrateSync()

        for badID in rejected {
            #expect(ConfigKeySecurity.isSensitiveKeyID(badID))
            #expect(throws: SensitiveConfigKeyError.self) {
                try ConfigKeySecurity.assertSafeKeyID(badID)
            }
            let badKey = ConfigKey<String>.string(id: badID, defaultValue: "default")
            #expect(throws: SensitiveConfigKeyError.self) {
                try config.setValidated(badKey, "secret-value")
            }
            // Non-throwing path also refuses to persist.
            config.set(badKey, "secret-value")
            #expect(config.get(badKey) == "default")
        }
        #expect(storage.writeCount == 0)

        for goodID in allowed {
            #expect(!ConfigKeySecurity.isSensitiveKeyID(goodID))
            try ConfigKeySecurity.assertSafeKeyID(goodID)
        }

        // Reserved `__config.*` meta keys must be rejected.
        #expect(throws: ReservedConfigMetaKeyError.self) {
            try ConfigKeySecurity.assertSafeKeyID(LocalConfigService.schemaVersionKey)
        }
        #expect(throws: ReservedConfigMetaKeyError.self) {
            try ConfigKeySecurity.assertSafeKeyID("\(LocalConfigService.claimedLegacyPrefix)aa.v3.localSharedDeviceColors")
        }
    }

    @Test("Golden versioned migration vectors hold (v0->v1, idempotency, setIfAbsent, single-claim, downgrade, failure retry)")
    func goldenVersionedMigrationVectors() async throws {
        let contract = try Self.loadContract()
        let vectors = try #require(contract["vectors"] as? [String: Any])
        let migs = try #require(vectors["migration_vectors"] as? [[String: Any]])
        #expect(migs.count == 6)

        for entry in migs {
            let name = try #require(entry["name"] as? String)
            let kind = try #require(entry["kind"] as? String)
            let seedDict = try #require(entry["device_seed"] as? [String: [String: Any]])
            var seed: [String: KvValue] = [:]
            for (k, v) in seedDict { seed[k] = try Self.parseKvSeedEntry(v) }

            switch kind {
            case "initial_v0_to_v1", "idempotent_v1", "set_if_absent":
                let appScope = Scope.root("mig-\(name)")
                let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: seed])
                let config = try LocalConfigService(
                    storage: storage,
                    appScope: appScope,
                    migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
                )
                await config.hydrate()

                let expectedVersion = (try #require(entry["expect_device_version"] as? NSNumber)).intValue
                #expect(config.schemaVersion(for: .device) == expectedVersion)
                #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == .int64(Int64(expectedVersion)))

                let expectVals = try #require(entry["expect_values"] as? [String: [String: Any]])
                for (k, v) in expectVals {
                    let expectedKv = try Self.parseKvSeedEntry(v)
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: k) == expectedKv, "\(name)/\(k)")
                }
                if let legKeys = entry["expect_legacy_preserved"] as? [String] {
                    for leg in legKeys {
                        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: leg) != nil)
                    }
                }
                await appScope.dispose()

            case "device_to_account_single_claim":
                let appScope = Scope.root("mig-\(name)")
                let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: seed])
                let config = try LocalConfigService(
                    storage: storage,
                    appScope: appScope,
                    migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
                )
                await config.hydrate()

                let firstAcct = try #require(entry["first_account"] as? String)
                let secondAcct = try #require(entry["second_account"] as? String)
                let scopeA = try appScope.fork("account:a")
                let viewA = config.bindAccountScope(accountID: firstAcct, accountScope: scopeA)
                try await config.flush()

                #expect(viewA.schemaVersion(for: .account) == 1)
                let expectA = try #require(entry["expect_first_account_colors"] as? [String: String])
                let expectAShared = try #require(entry["expect_first_account_shared_activity"] as? Bool)
                #expect(viewA.get(ClientConfigKeys.workspaceSharedDeviceColors) == expectA)
                #expect(viewA.get(ClientConfigKeys.notificationsSharedActivity) == expectAShared)

                for claimKey in try #require(entry["expect_claimed_keys"] as? [String]) {
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: claimKey) == .bool(true))
                }
                for leg in try #require(entry["expect_legacy_preserved"] as? [String]) {
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: leg) != nil)
                }

                // Account B binds -> must NOT inherit Account A's legacy device-global colors/flags.
                await scopeA.dispose()
                let scopeB = try appScope.fork("account:b")
                let viewB = config.bindAccountScope(accountID: secondAcct, accountScope: scopeB)
                try await config.flush()

                #expect(viewB.schemaVersion(for: .account) == 1)
                let expectB = try #require(entry["expect_second_account_colors"] as? [String: String])
                let expectBShared = try #require(entry["expect_second_account_shared_activity"] as? Bool)
                #expect(viewB.get(ClientConfigKeys.workspaceSharedDeviceColors) == expectB)
                #expect(viewB.get(ClientConfigKeys.notificationsSharedActivity) == expectBShared)

                // Re-bind Account A -> retains its migrated values.
                await scopeB.dispose()
                let scopeA2 = try appScope.fork("account:a2")
                let viewA2 = config.bindAccountScope(accountID: firstAcct, accountScope: scopeA2)
                #expect(viewA2.get(ClientConfigKeys.workspaceSharedDeviceColors) == expectA)
                await appScope.dispose()

            case "downgrade_safety":
                let appScope = Scope.root("mig-\(name)")
                let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: seed])
                let config = try LocalConfigService(
                    storage: storage,
                    appScope: appScope,
                    migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
                )
                await config.hydrate()

                let expectedVersion = (try #require(entry["expect_device_version"] as? NSNumber)).intValue
                #expect(config.schemaVersion(for: .device) == expectedVersion)
                #expect(storage.writeCount == 0)
                let expectVals = try #require(entry["expect_values"] as? [String: [String: Any]])
                for (k, v) in expectVals {
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: k) == (try Self.parseKvSeedEntry(v)))
                }
                let expectRaw = try #require(entry["expect_raw_preserved"] as? [String: [String: Any]])
                for (k, v) in expectRaw {
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: k) == (try Self.parseKvSeedEntry(v)))
                }
                await appScope.dispose()

            case "failed_migration_retry":
                let storage = InMemoryKvStorage(initialData: [LocalConfigService.deviceNamespace: seed])
                let errorBox = LockedCounter()
                let failScope = Scope.root("mig-fail")
                let failingMigration = ConfigMigration(fromVersion: 0, toVersion: 1, scope: .device) { tx in
                    try tx.migrateKeyIfAbsent(ClientConfigKeys.chatDetail)
                    throw SimulatedMigrationCrash()
                }
                let firstAttempt = try LocalConfigService(
                    storage: storage,
                    appScope: failScope,
                    migrations: [failingMigration],
                    onError: { _, _ in errorBox.increment() }
                )
                await firstAttempt.hydrate()

                #expect(errorBox.value == 1)
                let versionAfterFail = (try #require(entry["expect_version_after_failure"] as? NSNumber)).intValue
                #expect(firstAttempt.schemaVersion(for: .device) == versionAfterFail)
                #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == nil)
                #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == nil)
                await failScope.dispose()

                // Retry with healthy migration -> idempotent success.
                let retryScope = Scope.root("mig-retry")
                let retryConfig = try LocalConfigService(
                    storage: storage,
                    appScope: retryScope,
                    migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
                )
                await retryConfig.hydrate()

                let versionAfterRetry = (try #require(entry["expect_version_after_retry"] as? NSNumber)).intValue
                #expect(retryConfig.schemaVersion(for: .device) == versionAfterRetry)
                let expectAfterRetry = try #require(entry["expect_values_after_retry"] as? [String: [String: Any]])
                for (k, v) in expectAfterRetry {
                    #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: k) == (try Self.parseKvSeedEntry(v)))
                }
                await retryScope.dispose()

            default:
                Issue.record("Unhandled migration vector kind: \(kind)")
            }
        }
    }

    @Test("Cordis lexical Scope shadowing, stale-write blocking, hierarchical scoped views, and app-entry cold restore")
    func cordisScopeShadowingAndAppEntryRoundTrip() async throws {
        let storage = InMemoryKvStorage()

        // ── Boot #1 ──
        let boot1Scope = Scope.root("app-boot1")
        _ = try mountPeripheralServices(
            boot1Scope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: FakeClockService(),
            kvStorage: storage
        )
        let rootConfig = try LocalConfigService(
            storage: storage,
            appScope: boot1Scope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        try boot1Scope.provide(DomainKeys.localConfig, rootConfig)
        await rootConfig.hydrate()

        // Single watchGroup driving chrome.prefs broadcasts
        let chromeEvents = LockedArray<Set<String>>()
        rootConfig.watchGroup(ClientConfigKeys.chromePrefKeys, scope: boot1Scope) { changed in
            chromeEvents.append(changed)
        }

        rootConfig.set(ClientConfigKeys.chatDetail, "compact")
        rootConfig.set(ClientConfigKeys.chatSubagentDetail, "minimal")
        rootConfig.set(ClientConfigKeys.chatSendWhileRunning, "steer")
        rootConfig.set(ClientConfigKeys.composerPlacement, "centered") // alias -> "center"
        #expect(chromeEvents.snapshot() == [
            ["chat.detail"],
            ["chat.subagent_detail"],
            ["chat.send_while_running"],
        ])

        // Core consumers: Telemetry, AppUpdate, ComposerDraftStore all persist through LocalConfigService
        let telemetryStore = LocalConfigTelemetryPreferencesStore(config: rootConfig)
        telemetryStore.setEnabled(false)
        let marchDate = Date(timeIntervalSince1970: 1_772_323_200)
        let anonID = telemetryStore.getOrRotateAnonID(now: marchDate)

        let updateStore = LocalConfigAppUpdatePreferencesStore(config: rootConfig)
        updateStore.saveAllowPrerelease(true)
        updateStore.saveIgnoredVersions(["3.0.9", "3.0.2"])
        let checkedAt = Date(timeIntervalSince1970: 1_735_200_000)
        updateStore.saveLastCheckedAt(checkedAt)

        let draftStore = ComposerDraftStore(config: rootConfig)
        let sessionDraftKey = ComposerDraftStore.sessionKey(deviceID: "dev1", sessionID: "sess1")
        draftStore.save("draft survives cold restart", for: sessionDraftKey)

        // Account A lexical Scope shadowing on accountScopeA
        let accountScopeA = try boot1Scope.fork("account:A")
        rootConfig.bindAccountScope(accountID: "acct-A", accountScope: accountScopeA)
        let resolvedA = try accountScopeA.require(DomainKeys.localConfig)
        #expect(resolvedA.currentAccountID == "acct-A")
        resolvedA.set(ClientConfigKeys.workspaceSharedDeviceColors, ["dev-1": "coral"])
        resolvedA.set(ClientConfigKeys.notificationsSharedActivity, true)

        // Switch to Account B: disposing accountScopeA blocks any late writes from stale `resolvedA`!
        await accountScopeA.dispose()
        #expect(resolvedA.isDisposed == true)
        let accountScopeB = try boot1Scope.fork("account:B")
        rootConfig.bindAccountScope(accountID: "acct-B", accountScope: accountScopeB)
        let resolvedB = try accountScopeB.require(DomainKeys.localConfig)

        resolvedA.set(ClientConfigKeys.workspaceSharedDeviceColors, ["dev-1": "crimson"])
        resolvedA.set(ClientConfigKeys.chatDetail, "minimal")
        #expect(resolvedB.get(ClientConfigKeys.workspaceSharedDeviceColors) == [:])
        #expect(resolvedB.get(ClientConfigKeys.notificationsSharedActivity) == false)
        #expect(rootConfig.get(ClientConfigKeys.chatDetail) == "compact")

        // Nested entity-scoped views (`device.d1` vs `device.d2` + `conv.s1`)
        let dev1Scope = try accountScopeB.fork("device:d1")
        let dev2Scope = try accountScopeB.fork("device:d2")
        let dev1Cfg = resolvedB.scoped(prefix: "device.d1", scope: dev1Scope)
        let dev2Cfg = resolvedB.scoped(prefix: "device.d2", scope: dev2Scope)
        let convScope = try dev1Scope.fork("conv:s1")
        let convCfg = dev1Cfg.scoped(prefix: "conv.s1", scope: convScope)

        let expandedKey = ConfigKey<Bool>.scopedBoolean(id: "usage_expanded")
        let scopedDraftKey = ConfigKey<String>.scopedString(id: "draft")
        let d1Events = LockedArray<Bool>()
        let d2Events = LockedArray<Bool>()
        dev1Cfg.watch(expandedKey) { d1Events.append($0) }
        dev2Cfg.watch(expandedKey) { d2Events.append($0) }

        dev1Cfg.set(expandedKey, true)
        convCfg.set(scopedDraftKey, "scoped text")
        dev2Cfg.set(expandedKey, false)
        #expect(dev1Cfg.get(expandedKey) == true)
        #expect(dev2Cfg.get(expandedKey) == false)
        #expect(convCfg.get(scopedDraftKey) == "scoped text")
        #expect(d1Events.snapshot() == [true])
        #expect(d2Events.snapshot() == [false])

        // `clearScoped()` wipes only dev1 + nested conv1 without touching dev2 or globals.
        dev1Cfg.clearScoped()
        #expect(dev1Cfg.get(expandedKey) == false)
        #expect(convCfg.get(scopedDraftKey) == "")
        #expect(dev2Cfg.get(ClientConfigKeys.chatDetail) == "compact")

        // Disposing dev2Scope auto-unsubscribes its watcher.
        dev2Cfg.set(expandedKey, true)
        #expect(d2Events.snapshot() == [false, true])
        await dev2Scope.dispose()
        dev2Cfg.set(expandedKey, false)
        #expect(d2Events.snapshot() == [false, true])

        let flushesBefore = storage.flushCount
        await boot1Scope.dispose()
        #expect(storage.flushCount > flushesBefore)

        // ── Boot #2 (Cold Start): reconstruct fresh LocalConfigService over same InMemoryKvStorage ──
        let boot2Scope = Scope.root("app-boot2")
        let boot2Config = try LocalConfigService(
            storage: storage,
            appScope: boot2Scope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await boot2Config.hydrate()

        #expect(boot2Config.get(ClientConfigKeys.chatDetail) == "compact")
        #expect(boot2Config.get(ClientConfigKeys.chatSubagentDetail) == "minimal")
        #expect(boot2Config.get(ClientConfigKeys.chatSendWhileRunning) == "steer")
        #expect(boot2Config.get(ClientConfigKeys.composerPlacement) == "center")

        let restoredTelemetry = LocalConfigTelemetryPreferencesStore(config: boot2Config)
        #expect(restoredTelemetry.isEnabled() == false)
        #expect(restoredTelemetry.getOrRotateAnonID(now: marchDate) == anonID)

        let restoredUpdates = LocalConfigAppUpdatePreferencesStore(config: boot2Config)
        #expect(restoredUpdates.loadAllowPrerelease() == true)
        #expect(restoredUpdates.loadIgnoredVersions() == ["3.0.2", "3.0.9"])
        #expect(restoredUpdates.loadLastCheckedAt() == checkedAt)

        let restoredDrafts = ComposerDraftStore(config: boot2Config)
        #expect(restoredDrafts.load(for: sessionDraftKey) == "draft survives cold restart")

        let restoredAcctA = try boot2Scope.fork("account:A")
        let restoredCfgA = boot2Config.bindAccountScope(accountID: "acct-A", accountScope: restoredAcctA)
        #expect(restoredCfgA.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-1": "coral"])
        #expect(restoredCfgA.get(ClientConfigKeys.notificationsSharedActivity) == true)

        await boot2Scope.dispose()
    }

    @Test("Async-only KvStorage (loadAllSync == nil) defers device and account migrations until async hydrate")
    func asyncOnlyKvStorageDefersMigrationsUntilAsyncHydrate() async throws {
        let backing = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                "chat_detail": .string("compact"),
                "aa.v3.updates.lastCheckedAt": .double(1_735_200_000.0),
                "aa.v3.localSharedDeviceColors": .stringMap(["dev-1": "coral"]),
                "aa.v3.notifySharedActivity": .bool(true),
            ],
        ])
        let asyncOnly = AsyncOnlyKvStorage(backing: backing)
        let appScope = Scope.root("async-only")
        let config = try LocalConfigService(
            storage: asyncOnly,
            appScope: appScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )

        // First-frame sync hydrate & account bind must NOT prematurely advance schema_version or write empty state.
        config.hydrateSync()
        let scopeA = try appScope.fork("account:a")
        let viewA = config.bindAccountScope(accountID: "acct-a", accountScope: scopeA)
        let callsAfterBootSync = asyncOnly.syncLoadCalls
        #expect(config.get(ClientConfigKeys.chatDetail) == "normal")
        #expect(config.get(ClientConfigKeys.chatDetail) == "normal")
        #expect(asyncOnly.syncLoadCalls == callsAfterBootSync)
        #expect(config.schemaVersion(for: .device) == 0)
        #expect(viewA.schemaVersion(for: .account) == 0)
        #expect(backing.writeCount == 0)
        #expect(backing.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == nil)

        // Async hydrate loads real v0 data and runs both device & bound-account v0->v1 migrations cleanly.
        await config.hydrate()
        #expect(config.schemaVersion(for: .device) == 1)
        #expect(viewA.schemaVersion(for: .account) == 1)
        #expect(config.get(ClientConfigKeys.chatDetail) == "compact")
        #expect(config.get(ClientConfigKeys.updatesLastCheckedAtMs) == 1_735_200_000_000)
        #expect(viewA.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-1": "coral"])
        #expect(viewA.get(ClientConfigKeys.notificationsSharedActivity) == true)

        // Binding a second account after hydrate + async hydrateAccount migrates cleanly with zero cross-bleed.
        await scopeA.dispose()
        let scopeB = try appScope.fork("account:b")
        let viewB = config.bindAccountScope(accountID: "acct-b", accountScope: scopeB)
        #expect(viewB.schemaVersion(for: .account) == 0)
        await config.hydrateAccount("acct-b")
        #expect(viewB.schemaVersion(for: .account) == 1)
        #expect(viewB.get(ClientConfigKeys.workspaceSharedDeviceColors) == [:])
        #expect(viewB.get(ClientConfigKeys.notificationsSharedActivity) == false)

        await appScope.dispose()
    }

    @Test("Scoped prefix and assembled physicalKey sensitive/reserved guards match Kotlin 1:1")
    func scopedPrefixAndPhysicalKeyGuardsHold() async throws {
        let appScope = Scope.root("sec-scoped")
        let storage = InMemoryKvStorage()
        let errorCount = LockedCounter()
        let config = LocalConfigService(
            storage: storage,
            appScope: appScope,
            onError: { _, _ in errorCount.increment() }
        )
        await config.hydrate()

        // Throwing validated entrypoints reject sensitive & reserved-meta prefixes.
        #expect(throws: SensitiveConfigKeyError.self) {
            _ = try config.scopedValidated(prefix: "auth_token", scope: appScope)
        }
        #expect(throws: ReservedConfigMetaKeyError.self) {
            _ = try config.scopedValidated(prefix: "__config", scope: appScope)
        }
        #expect(throws: ReservedConfigMetaKeyError.self) {
            _ = try config.scopedValidated(prefix: "__config.meta", scope: appScope)
        }

        // Non-throwing `scoped(prefix:scope:)` reports error, marks view blocked, and persists 0 writes.
        let blocked = config.scoped(prefix: "auth_token", scope: appScope)
        #expect(blocked.isDisposed == true)
        let safeKey = ConfigKey<String>.scopedString(id: "value", defaultValue: "fallback")
        blocked.set(safeKey, "leaked")
        #expect(blocked.get(safeKey) == "fallback")

        let blockedMeta = config.scoped(prefix: "__config", scope: appScope)
        #expect(blockedMeta.isDisposed == true)
        blockedMeta.set(ConfigKey<String>.scopedString(id: "schema_version", defaultValue: ""), "99")
        #expect(config.schemaVersion(for: .device) == 0)

        let parent = config.scoped(prefix: "user.api", scope: appScope)
        let blockedChild = parent.scoped(prefix: "my_secret", scope: appScope)
        #expect(blockedChild.isDisposed == true)
        blockedChild.set(safeKey, "leaked2")
        #expect(blockedChild.get(safeKey) == "fallback")

        let safeView = config.scoped(prefix: "user.profile", scope: appScope)
        let sensitiveScopedKey = ConfigKey<String>.scopedString(id: "api_key_backup", defaultValue: "none")
        safeView.set(sensitiveScopedKey, "leaked3")
        #expect(safeView.get(sensitiveScopedKey) == "none")

        #expect(errorCount.value >= 3)
        #expect(storage.writeCount == 0)
        await appScope.dispose()
    }

    @Test("Stress 1: Partial mid-migration storage crash leaves schema_version uncommitted and recovers cleanly on reboot")
    func stressCrashRecoveryMidMigrationRecoversOnReboot() async throws {
        let backing = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                "aa.v3.appearance": .string("dark"),
                "aa.v3.chatDetail": .string("compact"),
                "aa.v3.pushEnabled": .bool(false),
            ],
        ])

        // Simulate OS kill / storage drop after persisting 1 migrated key, BEFORE `__config.schema_version`.
        let crashingStorage = CrashAfterNWritesKvStorage(backing: backing, maxWrites: 1)
        let boot1Scope = Scope.root("crash-boot1")
        let boot1Config = try LocalConfigService(
            storage: crashingStorage,
            appScope: boot1Scope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await boot1Config.hydrate()
        await boot1Scope.dispose()

        #expect(
            backing.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == nil,
            "Interrupted mid-migration crash must leave __config.schema_version uncommitted on disk"
        )

        // Cold reboot with healthy storage over same backing map -> idempotent v0->v1 finishes cleanly.
        let boot2Scope = Scope.root("crash-boot2")
        let boot2Config = try LocalConfigService(
            storage: backing,
            appScope: boot2Scope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await boot2Config.hydrate()

        #expect(boot2Config.schemaVersion(for: .device) == 1)
        #expect(
            backing.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == .int64(1)
        )
        #expect(boot2Config.get(ClientConfigKeys.uiAppearance) == "dark")
        #expect(boot2Config.get(ClientConfigKeys.chatDetail) == "compact")
        #expect(boot2Config.get(ClientConfigKeys.notificationsPushEnabled) == false)
        // Legacy keys remain intact for safe downgrade.
        #expect(backing.rawValue(namespace: LocalConfigService.deviceNamespace, key: "aa.v3.appearance") == .string("dark"))
        await boot2Scope.dispose()
    }

    @Test("Stress 2: Rapid account A/B switching concurrent with async hydrate has zero cross-account contamination")
    func stressRapidAccountSwitchingConcurrentWithAsyncHydrate() async throws {
        let backing = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                LocalConfigService.schemaVersionKey: .int64(1),
            ],
            LocalConfigService.accountNamespace("acct-a"): [
                LocalConfigService.schemaVersionKey: .int64(1),
                ClientConfigKeys.workspaceSharedDeviceColors.id: .stringMap(["dev-1": "coral"]),
                ClientConfigKeys.notificationsSharedActivity.id: .bool(true),
            ],
            LocalConfigService.accountNamespace("acct-b"): [
                LocalConfigService.schemaVersionKey: .int64(1),
                ClientConfigKeys.workspaceSharedDeviceColors.id: .stringMap(["dev-2": "teal"]),
                ClientConfigKeys.notificationsSharedActivity.id: .bool(false),
            ],
        ])

        let gateA = SimpleAsyncGate()
        let gatedStorage = GatedAsyncOnlyKvStorage(
            backing: backing,
            gatedNamespace: LocalConfigService.accountNamespace("acct-a"),
            gate: gateA
        )

        let appScope = Scope.root("rapid-switch")
        let config = try LocalConfigService(
            storage: gatedStorage,
            appScope: appScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await config.hydrate()

        let scopeA = try appScope.fork("account:a")
        let viewA = config.bindAccountScope(accountID: "acct-a", accountScope: scopeA)
        let hydrateATask = Task { await config.hydrateAccount("acct-a") }
        await gateA.waitUntilEntered()

        // Switch A -> B while A's async hydrate is suspended in flight.
        await scopeA.dispose()
        let scopeB = try appScope.fork("account:b")
        let viewB = config.bindAccountScope(accountID: "acct-b", accountScope: scopeB)
        await config.hydrateAccount("acct-b")

        // Release A's late load and attempt stale writes on disposed viewA.
        await gateA.release()
        await hydrateATask.value
        viewA.set(ClientConfigKeys.workspaceSharedDeviceColors, ["dev-evil": "crimson"])
        viewA.set(ClientConfigKeys.notificationsSharedActivity, true)

        #expect(config.currentAccountID == "acct-b")
        #expect(viewB.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-2": "teal"])
        #expect(viewB.get(ClientConfigKeys.notificationsSharedActivity) == false)
        #expect(config.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-2": "teal"])

        // Switch back to A -> retains A's true persisted state with zero stale writes.
        await scopeB.dispose()
        let scopeA2 = try appScope.fork("account:a2")
        let viewA2 = config.bindAccountScope(accountID: "acct-a", accountScope: scopeA2)
        #expect(viewA2.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-1": "coral"])
        #expect(viewA2.get(ClientConfigKeys.notificationsSharedActivity) == true)

        await appScope.dispose()
    }

    @Test("Stress 3: Higher-version downgrade (__config.schema_version = 99) + write-back preserves unknown future keys")
    func stressHigherVersionDowngradeAndWriteBackPreservesFutureKeys() async throws {
        let storage = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                LocalConfigService.schemaVersionKey: .int64(99),
                "future.v99_flag": .bool(true),
                "future.v99_blob": .string("keep-across-downgrade"),
                ClientConfigKeys.chatDetail.id: .string("compact"),
            ],
        ])

        let scope1 = Scope.root("downgrade-wb-1")
        let config1 = try LocalConfigService(
            storage: storage,
            appScope: scope1,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await config1.hydrate()
        #expect(config1.schemaVersion(for: .device) == 99)
        #expect(storage.writeCount == 0)

        config1.set(ClientConfigKeys.uiAppearance, "dark")
        config1.set(ClientConfigKeys.chatDetail, "verbose")
        await scope1.dispose()

        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == .int64(99))
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: "future.v99_flag") == .bool(true))
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: "future.v99_blob") == .string("keep-across-downgrade"))

        let scope2 = Scope.root("downgrade-wb-2")
        let config2 = try LocalConfigService(
            storage: storage,
            appScope: scope2,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await config2.hydrate()
        #expect(config2.schemaVersion(for: .device) == 99)
        #expect(config2.get(ClientConfigKeys.uiAppearance) == "dark")
        #expect(config2.get(ClientConfigKeys.chatDetail) == "verbose")
        await scope2.dispose()
    }

    @Test("Stress 4: Repeated hydrateSync() and async hydrate() calls are strictly idempotent")
    func stressRepeatedHydrateCallsAreIdempotent() async throws {
        let migrationRuns = LockedCounter()
        let watcherHits = LockedCounter()
        let customMigration = ConfigMigration(fromVersion: 0, toVersion: 1, scope: .device) { tx in
            migrationRuns.increment()
            try tx.setIfAbsent(ClientConfigKeys.chatDetail.id, .string("compact"))
        }
        let storage = InMemoryKvStorage()
        let appScope = Scope.root("idempotent-hydrate")
        let config = try LocalConfigService(
            storage: storage,
            appScope: appScope,
            migrations: [customMigration]
        )

        config.hydrateSync()
        _ = config.watch(ClientConfigKeys.chatDetail, scope: appScope) { _ in watcherHits.increment() }
        try await config.flush()
        let writesAfterInitial = storage.writeCount

        for _ in 0..<5 {
            config.hydrateSync()
            await config.hydrate()
        }
        try await config.flush()

        #expect(migrationRuns.value == 1)
        #expect(config.schemaVersion(for: .device) == 1)
        #expect(config.get(ClientConfigKeys.chatDetail) == "compact")
        #expect(watcherHits.value == 0)
        #expect(storage.writeCount == writesAfterInitial)
        await appScope.dispose()
    }

    @Test("Stress 5: Detached cold-process reader (extension parity) matches main-process canonical writes 100%")
    func stressColdProcessExtensionReaderParity() async throws {
        let sharedStorage = InMemoryKvStorage()

        // Process 1 (Main App): writes canonical device + account notification preferences.
        let mainScope = Scope.root("main-app")
        let mainConfig = try LocalConfigService(
            storage: sharedStorage,
            appScope: mainScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        await mainConfig.hydrate()
        let acctScope = try mainScope.fork("account:u-ext")
        let acctView = mainConfig.bindAccountScope(accountID: "https://cloud.example::u-ext", accountScope: acctScope)

        mainConfig.set(ClientConfigKeys.notificationsPushEnabled, false)
        mainConfig.set(ClientConfigKeys.notificationsOnApproval, false)
        mainConfig.set(ClientConfigKeys.notificationsOnQuestion, true)
        mainConfig.set(ClientConfigKeys.notificationsQuestionSound, false)
        mainConfig.set(ClientConfigKeys.notificationsOnComplete, false)
        mainConfig.set(ClientConfigKeys.notificationsOnError, true)
        mainConfig.set(ClientConfigKeys.notificationsSound, false)
        mainConfig.set(ClientConfigKeys.notificationsOnlyWhenBackground(platform: "ios"), true)
        acctView.set(ClientConfigKeys.notificationsSharedActivity, true)
        try await mainConfig.flush()

        // Process 2 (Detached cold extension reader without Scope.root): reads exact same SSOT.
        let coldReader = LocalConfigService(storage: sharedStorage, appScope: nil)
        coldReader.hydrateSync()
        #expect(coldReader.get(ClientConfigKeys.notificationsPushEnabled) == false)
        #expect(coldReader.get(ClientConfigKeys.notificationsOnApproval) == false)
        #expect(coldReader.get(ClientConfigKeys.notificationsOnQuestion) == true)
        #expect(coldReader.get(ClientConfigKeys.notificationsQuestionSound) == false)
        #expect(coldReader.get(ClientConfigKeys.notificationsOnComplete) == false)
        #expect(coldReader.get(ClientConfigKeys.notificationsOnError) == true)
        #expect(coldReader.get(ClientConfigKeys.notificationsSound) == false)
        #expect(coldReader.get(ClientConfigKeys.notificationsOnlyWhenBackground(platform: "ios")) == true)

        await mainScope.dispose()
    }

    @Test("Audit 1: Strict migration chain validation and throwing MigrationTx guards")
    func audit1StrictMigrationChainValidationAndThrowingMigrationTx() async throws {
        let storage = InMemoryKvStorage()

        #expect(throws: InvalidConfigMigrationChainError.self) {
            _ = try LocalConfigService(
                storage: storage,
                migrations: [
                    ConfigMigration(fromVersion: 0, toVersion: 1, scope: .device) { _ in },
                    ConfigMigration(fromVersion: 0, toVersion: 2, scope: .device) { _ in },
                ]
            )
        }
        #expect(throws: InvalidConfigMigrationChainError.self) {
            _ = try LocalConfigService(
                storage: storage,
                migrations: [
                    ConfigMigration(fromVersion: 0, toVersion: 2, scope: .device) { _ in },
                    ConfigMigration(fromVersion: 1, toVersion: 2, scope: .device) { _ in },
                ]
            )
        }
        #expect(throws: InvalidConfigMigrationChainError.self) {
            _ = try LocalConfigService(
                storage: storage,
                migrations: [
                    ConfigMigration(fromVersion: 0, toVersion: 1, scope: .device) { _ in },
                    ConfigMigration(fromVersion: 2, toVersion: 3, scope: .device) { _ in },
                ]
            )
        }

        // Valid contiguous [2->3] chain must NOT jump from storedVersion=0.
        let jumpRuns = LockedCounter()
        let chainErrors = LockedArray<String>()
        let jumpScope = Scope.root("jump-guard")
        let jumpConfig = try LocalConfigService(
            storage: InMemoryKvStorage(),
            appScope: jumpScope,
            migrations: [
                ConfigMigration(fromVersion: 2, toVersion: 3, scope: .device) { _ in jumpRuns.increment() },
            ],
            onError: { err, _ in chainErrors.append("\(type(of: err))") }
        )
        await jumpConfig.hydrate()
        #expect(jumpRuns.value == 0)
        #expect(jumpConfig.schemaVersion(for: .device) == 0)
        #expect(chainErrors.snapshot().contains("InvalidConfigMigrationChainError"))
        await jumpScope.dispose()

        // Throwing MigrationTx guards on blank, __config.*, and sensitive keys block version bump.
        let invalidTxCases: [(String, @Sendable (MigrationTx) throws -> Void)] = [
            ("blank_set", { try $0.set("  ", .string("x")) }),
            ("reserved_setIfAbsent", { try $0.setIfAbsent("__config.schema_version", .int64(9)) }),
            ("sensitive_remove", { try $0.remove("access_token") }),
            ("blank_claim", { try $0.claimDeviceLegacyKey("") }),
            ("sensitive_claim", { try $0.claimDeviceLegacyKey("refresh_token") }),
        ]
        for (label, action) in invalidTxCases {
            let txStorage = InMemoryKvStorage()
            let errCount = LockedCounter()
            let txScope = Scope.root("tx-\(label)")
            let txConfig = try LocalConfigService(
                storage: txStorage,
                appScope: txScope,
                migrations: [
                    ConfigMigration(fromVersion: 0, toVersion: 1, scope: .device, migrate: action),
                ],
                onError: { _, _ in errCount.increment() }
            )
            await txConfig.hydrate()
            #expect(errCount.value == 1, "Expected throwing MigrationTx for \(label)")
            #expect(txConfig.schemaVersion(for: .device) == 0, "Version must not advance on \(label)")
            await txScope.dispose()
        }
    }

    @Test("Audit 2: Transient flush() storage failure requeues ops and recovers cleanly in same process")
    func audit2TransientFlushFailureRequeuesAndRecoversInSameProcess() async throws {
        let storage = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                "aa.v3.appearance": .string("dark"),
                "aa.v3.chatDetail": .string("compact"),
            ],
        ])
        let failFlag = LockedFlag(true)
        storage.setFailureHooks(
            onSet: { _, key, _ in
                if failFlag.value && key == ClientConfigKeys.chatDetail.id {
                    throw SimulatedStorageIOError()
                }
            }
        )

        let flushErrors = LockedCounter()
        let appScope = Scope.root("flush-retry-same-proc")
        let config = try LocalConfigService(
            storage: storage,
            appScope: appScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios"),
            onError: { _, _ in flushErrors.increment() }
        )

        await config.hydrate()
        #expect(flushErrors.value == 1)
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == nil)
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == nil)

        // Newer write while retry is pending must not be clobbered by older failed ops.
        config.set(ClientConfigKeys.uiAppearance, "light")
        // Storage recovers in same process -> next flush commits retried ops, newer write, AND schema_version=1.
        failFlag.set(false)
        try await config.flush()

        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == .int64(1))
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == .string("compact"))
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.uiAppearance.id) == .string("light"))
        await appScope.dispose()
    }

    @Test("Audit 3: Split loaded vs migrated retries failed device and account migrations in same process")
    func audit3SplitLoadedAndMigratedRetriesInSameProcess() async throws {
        let storage = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                "aa.v3.appearance": .string("dark"),
                "aa.v3.notifySharedActivity": .bool(true),
            ],
        ])
        let failDevice = LockedFlag(true)
        let failAccount = LockedFlag(true)
        let migrations = ClientConfigMigrations.standardV0ToV1(
            platform: "ios",
            extraDeviceMigrator: { _ in
                if failDevice.compareAndSet(expected: true, new: false) {
                    throw SimulatedMigrationCrash()
                }
            },
            extraAccountMigrator: { _ in
                if failAccount.compareAndSet(expected: true, new: false) {
                    throw SimulatedMigrationCrash()
                }
            }
        )

        let errors = LockedCounter()
        let appScope = Scope.root("same-proc-mig-retry")
        let config = try LocalConfigService(
            storage: storage,
            appScope: appScope,
            migrations: migrations,
            onError: { _, _ in errors.increment() }
        )

        // First hydrateSync fails device migration -> loaded=true, migrated=false.
        config.hydrateSync()
        #expect(config.schemaVersion(for: .device) == 0)
        #expect(errors.value == 1)

        // Same-process retry via hydrateSync() succeeds without process restart.
        config.hydrateSync()
        try await config.flush()
        #expect(config.schemaVersion(for: .device) == 1)
        #expect(config.get(ClientConfigKeys.uiAppearance) == "dark")

        // First bindAccountScope fails account migration -> account stays unmigrated.
        let scopeA = try appScope.fork("account:a")
        let viewA = config.bindAccountScope(accountID: "acct-a", accountScope: scopeA)
        #expect(viewA.schemaVersion(for: .account) == 0)
        #expect(errors.value == 2)

        // Same-process retry via forAccount() completes account migration cleanly.
        let viewA2 = config.forAccount(accountID: "acct-a", accountScope: scopeA)
        try await config.flush()
        #expect(viewA2.schemaVersion(for: .account) == 1)
        #expect(viewA2.get(ClientConfigKeys.notificationsSharedActivity) == true)

        await appScope.dispose()
    }

    @Test("Audit 5: Dynamic and direct ConfigKeys with sensitive id cannot bypass guard")
    func audit5SensitiveIdsCannotBypassGuard() async {
        let appScope = Scope.root("sec-lockdown")
        let storage = InMemoryKvStorage()
        let config = LocalConfigService(storage: storage, appScope: appScope)
        await config.hydrate()

        let dynamicSensitive = ConfigKey<String>.dynamicString(prefix: "composer.draft.", suffix: "access_token")
        let dynamicBoolSensitive = ConfigKey<Bool>.dynamicBoolean(prefix: "ui.flag.", suffix: "private_key")
        let directSensitive = ConfigKey<String>.string(id: "access_token", defaultValue: "safe")

        #expect(throws: SensitiveConfigKeyError.self) {
            try config.setValidated(dynamicSensitive, "leaked")
        }
        #expect(throws: SensitiveConfigKeyError.self) {
            try config.setValidated(dynamicBoolSensitive, true)
        }
        #expect(throws: SensitiveConfigKeyError.self) {
            try config.setValidated(directSensitive, "leaked")
        }
        config.set(dynamicSensitive, "leaked")
        config.set(dynamicBoolSensitive, true)
        #expect(config.get(dynamicSensitive) == "")
        #expect(config.get(dynamicBoolSensitive) == false)
        #expect(storage.writeCount == 0)
        await appScope.dispose()
    }

    @Test("Audit 6: Colliding dynamicLegacyKeys claim once and late v0 async hydrate racing A->B never steals or pollutes")
    func audit6CollidingDynamicLegacyKeysAndLateV0AsyncHydrateRace() async throws {
        // Part A: Colliding dynamic legacy key (modeling JVM "Aa".hashCode() == "BB".hashCode() == 2112).
        let collidingLegacyKey = "shared_device_colors_2112"
        let collidingColorKey = ConfigKey<[String: String]>.stringMap(
            id: ClientConfigKeys.workspaceSharedDeviceColors.id,
            defaultValue: [:],
            scope: .account,
            legacyKeys: ["aa.v3.localSharedDeviceColors"],
            dynamicLegacyKeys: { accountID in
                if accountID == "Aa" || accountID == "BB" { return [collidingLegacyKey] }
                return []
            }
        )
        let collisionStorage = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                collidingLegacyKey: .string(#"{"dev-1":"coral"}"#),
            ],
        ])
        let appScope1 = Scope.root("hash-collision")
        let config1 = try LocalConfigService(
            storage: collisionStorage,
            appScope: appScope1,
            migrations: [
                ConfigMigration(fromVersion: 0, toVersion: 1, scope: .account) { tx in
                    try tx.migrateKeyIfAbsent(collidingColorKey)
                },
            ]
        )
        await config1.hydrate()

        let scopeAa = try appScope1.fork("acct:Aa")
        let viewAa = config1.bindAccountScope(accountID: "Aa", accountScope: scopeAa)
        try await config1.flush()
        #expect(viewAa.get(collidingColorKey) == ["dev-1": "coral"])
        #expect(
            collisionStorage.rawValue(
                namespace: LocalConfigService.deviceNamespace,
                key: "\(LocalConfigService.claimedLegacyPrefix)\(collidingLegacyKey)"
            ) == .bool(true)
        )

        // Account "BB" colliding on the same legacy key MUST NOT inherit "Aa"'s data!
        await scopeAa.dispose()
        let scopeBB = try appScope1.fork("acct:BB")
        let viewBB = config1.bindAccountScope(accountID: "BB", accountScope: scopeBB)
        try await config1.flush()
        #expect(viewBB.get(collidingColorKey) == [:])
        await appScope1.dispose()

        // Also verify read-time fallback (no migrations) claims once and blocks "BB".
        let fbStorage = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                collidingLegacyKey: .string(#"{"dev-2":"teal"}"#),
            ],
        ])
        let fbScope = Scope.root("hash-collision-fb")
        let fbConfig = LocalConfigService(storage: fbStorage, appScope: fbScope)
        await fbConfig.hydrate()
        let fbAa = fbConfig.bindAccountScope(accountID: "Aa", accountScope: try fbScope.fork("fb:Aa"))
        #expect(fbAa.get(collidingColorKey) == ["dev-2": "teal"])
        let fbBB = fbConfig.bindAccountScope(accountID: "BB", accountScope: try fbScope.fork("fb:BB"))
        #expect(fbBB.get(collidingColorKey) == [:])
        await fbScope.dispose()

        // Part B: Late v0 async hydrate racing with rapid A -> B switch on async-only storage.
        let v0Backing = InMemoryKvStorage(initialData: [
            LocalConfigService.deviceNamespace: [
                "aa.v3.localSharedDeviceColors": .stringMap(["dev-9": "amber"]),
                "aa.v3.notifySharedActivity": .bool(true),
            ],
        ])
        let deviceGate = SimpleAsyncGate()
        let gatedV0 = GatedAsyncOnlyKvStorage(
            backing: v0Backing,
            gatedNamespace: LocalConfigService.deviceNamespace,
            gate: deviceGate
        )
        let raceScope = Scope.root("v0-async-race")
        let raceConfig = try LocalConfigService(
            storage: gatedV0,
            appScope: raceScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
        )
        raceConfig.hydrateSync()

        let raceScopeA = try raceScope.fork("race:A")
        let raceViewA = raceConfig.bindAccountScope(accountID: "acct-a", accountScope: raceScopeA)
        let lateHydrateA = Task { await raceConfig.hydrateAccount("acct-a") }
        await deviceGate.waitUntilEntered()

        // Rapidly switch A -> B while v0 device loadAll is still suspended.
        await raceScopeA.dispose()
        let raceScopeB = try raceScope.fork("race:B")
        let raceViewB = raceConfig.bindAccountScope(accountID: "acct-b", accountScope: raceScopeB)

        await deviceGate.release()
        await lateHydrateA.value
        await raceConfig.hydrateAccount("acct-b")

        #expect(raceConfig.currentAccountID == "acct-b")
        #expect(raceViewB.schemaVersion(for: .account) == 1)
        #expect(raceViewB.get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-9": "amber"])
        #expect(raceViewB.get(ClientConfigKeys.notificationsSharedActivity) == true)
        #expect(raceViewA.isDisposed == true)
        #expect(raceViewA.get(ClientConfigKeys.workspaceSharedDeviceColors) == [:])

        // Re-signing A later sees B already claimed the legacy keys.
        await raceScopeB.dispose()
        let raceScopeA2 = try raceScope.fork("race:A2")
        let raceViewA2 = raceConfig.bindAccountScope(accountID: "acct-a", accountScope: raceScopeA2)
        await raceConfig.hydrateAccount("acct-a")
        #expect(raceViewA2.schemaVersion(for: .account) == 1)
        #expect(raceViewA2.get(ClientConfigKeys.workspaceSharedDeviceColors) == [:])
        #expect(raceViewA2.get(ClientConfigKeys.notificationsSharedActivity) == false)

        await raceScope.dispose()
    }

    @Test("Storage flush failure and cancellation requeue written ops and commit durably on next flush")
    func storageFlushFailureAndCancellationRequeueAndRecover() async throws {
        let durable = InMemoryKvStorage()
        let flaky = FlakyFlushKvStorage(durable: durable)
        let errors = LockedArray<String>()
        let appScope = Scope.root("ios-flush-failure-test")
        let config = try LocalConfigService(
            storage: flaky,
            appScope: appScope,
            migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios"),
            onError: { _, ctx in errors.append(ctx) }
        )

        // 1. Failing storage.flush(namespace: nil) requeues written ops and stops infinite retry loop.
        flaky.setMode(.throwIOError)
        await config.hydrate()
        config.set(ClientConfigKeys.uiAppearance, "dark")
        config.set(ClientConfigKeys.chatDetail, "compact")
        try await config.flush()

        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.uiAppearance.id) == nil)
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == nil)
        #expect(errors.snapshot().contains(where: { $0.contains("storage.flush") }))
        #expect(flaky.flushAttemptCount <= 3)

        // 2. Cancelled storage.flush(namespace: nil) requeues ops AND propagates CancellationError upward (1:1 with Android).
        flaky.setMode(.throwCancellation)
        config.set(ClientConfigKeys.uiAppearance, "light")
        var caughtStorageCancel = false
        do {
            try await config.flush()
        } catch is CancellationError {
            caughtStorageCancel = true
        }
        #expect(caughtStorageCancel, "flush() must propagate CancellationError after re-queueing ops")
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == nil)

        // 3. Cancelling caller Task before/during flush() also propagates CancellationError without losing ops.
        let cancelledTask = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await config.flush()
        }
        var caughtCallerCancel = false
        do {
            try await cancelledTask.value
        } catch is CancellationError {
            caughtCallerCancel = true
        }
        #expect(caughtCallerCancel, "Caller-cancelled flush() must propagate CancellationError")
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == nil)

        // 4. Subsequent healthy flush commits all requeued ops in order (data + schema_version) with newer value winning.
        flaky.setMode(.succeed)
        try await config.flush()
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.uiAppearance.id) == .string("light"))
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == .string("compact"))
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey) == .int64(1))

        // 5. Pending writes made right before appScope.dispose() still flush safely inside dispose cleanup.
        config.set(ClientConfigKeys.chatDetail, "verbose")
        await appScope.dispose()
        #expect(durable.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.chatDetail.id) == .string("verbose"))
    }
}

private final class FlakyFlushKvStorage: KvStorageService, @unchecked Sendable {
    enum FlushMode: Sendable {
        case succeed
        case throwIOError
        case throwCancellation
    }

    private let durable: InMemoryKvStorage
    private let lock = NSLock()
    private var staged: [String: [String: KvValue?]] = [:]
    private var mode: FlushMode = .succeed
    private var _flushAttempts: Int = 0

    init(durable: InMemoryKvStorage) {
        self.durable = durable
    }

    var flushAttemptCount: Int { lock.withLock { _flushAttempts } }

    func setMode(_ next: FlushMode) {
        lock.withLock { mode = next }
    }

    func loadAllSync(namespace: String) -> [String: KvValue]? {
        durable.loadAllSync(namespace: namespace)
    }

    func loadAll(namespace: String) async -> [String: KvValue] {
        await durable.loadAll(namespace: namespace)
    }

    func set(namespace: String, key: String, value: KvValue) async throws {
        lock.withLock {
            var ns = staged[namespace] ?? [:]
            ns[key] = value
            staged[namespace] = ns
        }
    }

    func remove(namespace: String, key: String) async throws {
        lock.withLock {
            var ns = staged[namespace] ?? [:]
            ns[key] = .some(nil)
            staged[namespace] = ns
        }
    }

    func flush(namespace: String?) async throws {
        let (currentMode, snapshot): (FlushMode, [String: [String: KvValue?]]) = lock.withLock {
            _flushAttempts += 1
            let s = staged
            staged.removeAll()
            return (mode, s)
        }
        switch currentMode {
        case .throwIOError:
            throw SimulatedStorageCrashError()
        case .throwCancellation:
            throw CancellationError()
        case .succeed:
            for (ns, entries) in snapshot {
                for (key, value) in entries {
                    if let value {
                        try await durable.set(namespace: ns, key: key, value: value)
                    } else {
                        try await durable.remove(namespace: ns, key: key)
                    }
                }
            }
            try await durable.flush(namespace: namespace)
        }
    }
}

private struct SimulatedStorageCrashError: Error {}

private final class CrashAfterNWritesKvStorage: KvStorageService, @unchecked Sendable {
    private let backing: InMemoryKvStorage
    private let maxWrites: Int
    private let lock = NSLock()
    private var writes = 0

    init(backing: InMemoryKvStorage, maxWrites: Int) {
        self.backing = backing
        self.maxWrites = maxWrites
    }

    func loadAllSync(namespace: String) -> [String: KvValue]? {
        backing.loadAllSync(namespace: namespace)
    }

    func loadAll(namespace: String) async -> [String: KvValue] {
        await backing.loadAll(namespace: namespace)
    }

    func set(namespace: String, key: String, value: KvValue) async throws {
        let allow: Bool = lock.withLock {
            if writes >= maxWrites { return false }
            writes += 1
            return true
        }
        guard allow else { throw SimulatedStorageCrashError() }
        try await backing.set(namespace: namespace, key: key, value: value)
    }

    func remove(namespace: String, key: String) async throws {
        let allow: Bool = lock.withLock { writes < maxWrites }
        guard allow else { throw SimulatedStorageCrashError() }
        try await backing.remove(namespace: namespace, key: key)
    }

    func flush(namespace: String?) async throws {}
}

private actor SimpleAsyncGate {
    private var entered = false
    private var enteredWaiters: [CheckedContinuation<Void, Never>] = []
    private var released = false
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func markEntered() {
        entered = true
        let w = enteredWaiters
        enteredWaiters.removeAll()
        w.forEach { $0.resume() }
    }

    func waitUntilEntered() async {
        if entered { return }
        await withCheckedContinuation { enteredWaiters.append($0) }
    }

    func waitForRelease() async {
        if released { return }
        await withCheckedContinuation { releaseWaiters.append($0) }
    }

    func release() {
        released = true
        let w = releaseWaiters
        releaseWaiters.removeAll()
        w.forEach { $0.resume() }
    }
}

private final class GatedAsyncOnlyKvStorage: KvStorageService, @unchecked Sendable {
    private let backing: InMemoryKvStorage
    private let gatedNamespace: String
    private let gate: SimpleAsyncGate

    init(backing: InMemoryKvStorage, gatedNamespace: String, gate: SimpleAsyncGate) {
        self.backing = backing
        self.gatedNamespace = gatedNamespace
        self.gate = gate
    }

    func loadAllSync(namespace: String) -> [String: KvValue]? { nil }

    func loadAll(namespace: String) async -> [String: KvValue] {
        if namespace == gatedNamespace {
            await gate.markEntered()
            await gate.waitForRelease()
        }
        return await backing.loadAll(namespace: namespace)
    }

    func set(namespace: String, key: String, value: KvValue) async throws {
        try await backing.set(namespace: namespace, key: key, value: value)
    }

    func remove(namespace: String, key: String) async throws {
        try await backing.remove(namespace: namespace, key: key)
    }

    func flush(namespace: String?) async throws {
        try await backing.flush(namespace: namespace)
    }
}

private final class AsyncOnlyKvStorage: KvStorageService, @unchecked Sendable {
    private let backing: InMemoryKvStorage
    private let lock = NSLock()
    private var _syncLoadCalls = 0

    init(backing: InMemoryKvStorage) {
        self.backing = backing
    }

    var syncLoadCalls: Int { lock.withLock { _syncLoadCalls } }

    func loadAllSync(namespace: String) -> [String: KvValue]? {
        lock.withLock { _syncLoadCalls += 1 }
        return nil
    }

    func loadAll(namespace: String) async -> [String: KvValue] {
        await backing.loadAll(namespace: namespace)
    }

    func set(namespace: String, key: String, value: KvValue) async throws {
        try await backing.set(namespace: namespace, key: key, value: value)
    }

    func remove(namespace: String, key: String) async throws {
        try await backing.remove(namespace: namespace, key: key)
    }

    func flush(namespace: String?) async throws {
        try await backing.flush(namespace: namespace)
    }
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Bool
    init(_ initial: Bool) { self._value = initial }
    var value: Bool { lock.withLock { _value } }
    func set(_ next: Bool) { lock.withLock { _value = next } }
    func compareAndSet(expected: Bool, new: Bool) -> Bool {
        lock.withLock {
            guard _value == expected else { return false }
            _value = new
            return true
        }
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func increment() { lock.withLock { count += 1 } }
}

private final class LockedArray<Element: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Element] = []
    func append(_ item: Element) { lock.withLock { items.append(item) } }
    func snapshot() -> [Element] { lock.withLock { items } }
}
