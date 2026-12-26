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
            await config.flush()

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
                let config = LocalConfigService(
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
                let config = LocalConfigService(
                    storage: storage,
                    appScope: appScope,
                    migrations: ClientConfigMigrations.standardV0ToV1(platform: "ios")
                )
                await config.hydrate()

                let firstAcct = try #require(entry["first_account"] as? String)
                let secondAcct = try #require(entry["second_account"] as? String)
                let scopeA = try appScope.fork("account:a")
                let viewA = config.bindAccountScope(accountID: firstAcct, accountScope: scopeA)
                await config.flush()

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
                await config.flush()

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
                let config = LocalConfigService(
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
                    tx.migrateKeyIfAbsent(ClientConfigKeys.chatDetail)
                    throw SimulatedMigrationCrash()
                }
                let firstAttempt = LocalConfigService(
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
                let retryConfig = LocalConfigService(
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
        let rootConfig = LocalConfigService(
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
        let boot2Config = LocalConfigService(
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
        let config = LocalConfigService(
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

    func set(namespace: String, key: String, value: KvValue) async {
        await backing.set(namespace: namespace, key: key, value: value)
    }

    func remove(namespace: String, key: String) async {
        await backing.remove(namespace: namespace, key: key)
    }

    func flush(namespace: String?) async {
        await backing.flush(namespace: namespace)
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
