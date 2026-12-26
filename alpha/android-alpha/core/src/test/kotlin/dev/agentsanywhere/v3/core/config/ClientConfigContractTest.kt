@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.KvStorageService
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Deterministic golden contract & behavior verification for `LocalConfigService`,
 * `ClientConfigKeys`, `ConfigMigration`, and Cordis lexical Scope shadowing against
 * `alpha/contracts/aa-v3/client-config.json`.
 *
 * 1:1 mirror of iOS `AAClientCoreTests/ClientConfigContractTests.swift`.
 */
class ClientConfigContractTest {

    private fun loadContract(): JsonObject {
        var dir: File? = File(System.getProperty("user.dir")).canonicalFile
        repeat(6) {
            val cur = dir ?: return@repeat
            val alphaCandidate = File(cur, "alpha/contracts/aa-v3/client-config.json")
            if (alphaCandidate.isFile) {
                return AAJson.parseToJsonElement(alphaCandidate.readText()).jsonObject
            }
            val directCandidate = File(cur, "contracts/aa-v3/client-config.json")
            if (directCandidate.isFile && cur.name == "alpha") {
                return AAJson.parseToJsonElement(directCandidate.readText()).jsonObject
            }
            dir = cur.parentFile
        }
        error("Could not locate alpha/contracts/aa-v3/client-config.json from ${System.getProperty("user.dir")}")
    }

    private fun parseKvSeedEntry(obj: JsonObject): KvValue {
        val type = obj.getValue("type").jsonPrimitive.content
        val raw = obj.getValue("value")
        return when (type) {
            "string" -> KvValue.StringValue(raw.jsonPrimitive.content)
            "bool" -> KvValue.BoolValue(raw.jsonPrimitive.boolean)
            "int64" -> KvValue.Int64Value(raw.jsonPrimitive.long)
            "double" -> KvValue.DoubleValue(raw.jsonPrimitive.double)
            "string_list" -> KvValue.StringListValue(raw.jsonArray.map { it.jsonPrimitive.content })
            "string_map" -> KvValue.StringMapValue(raw.jsonObject.mapValues { it.value.jsonPrimitive.content })
            else -> error("Unsupported seed type: $type")
        }
    }

    private fun parseRawVector(rawType: String, raw: JsonElement): KvValue = when (rawType) {
        "string" -> KvValue.StringValue(raw.jsonPrimitive.content)
        "bool" -> KvValue.BoolValue(raw.jsonPrimitive.boolean)
        "int64" -> KvValue.Int64Value(raw.jsonPrimitive.long)
        "double" -> KvValue.DoubleValue(raw.jsonPrimitive.double)
        "string_list" -> KvValue.StringListValue(raw.jsonArray.map { it.jsonPrimitive.content })
        "string_map" -> KvValue.StringMapValue(raw.jsonObject.mapValues { it.value.jsonPrimitive.content })
        else -> error("Unsupported raw_type: $rawType")
    }

    private fun decodeForKeyId(config: LocalConfigService, keyId: String, platform: String = "android"): Any? =
        when (keyId) {
            "notifications.only_when_background" -> config.get(ClientConfigKeys.notificationsOnlyWhenBackground(platform))
            else -> {
                @Suppress("UNCHECKED_CAST")
                val key = ClientConfigKeys.keyById[keyId] as? ConfigKey<Any?>
                    ?: error("Unknown keyId in contract: $keyId")
                config.get(key)
            }
        }

    private fun assertMatchesExpected(actual: Any?, expectEl: JsonElement, context: String) {
        when (expectEl) {
            is JsonNull -> assertNull(actual, context)
            is JsonPrimitive -> when {
                expectEl.isString -> assertEquals(expectEl.content, actual, context)
                expectEl.booleanOrNull != null -> assertEquals(expectEl.boolean, actual, context)
                else -> assertEquals(expectEl.long, actual, context)
            }
            is JsonArray -> assertEquals(expectEl.map { it.jsonPrimitive.content }, actual, context)
            is JsonObject -> assertEquals(expectEl.mapValues { it.value.jsonPrimitive.content }, actual, context)
        }
    }

    @Test
    fun catalogMatchesContractKeysScopesChromeFlagsAndDenylist() {
        val contract = loadContract()
        val contractKeys = contract.getValue("keys").jsonArray
        assertEquals(contractKeys.size, ClientConfigKeys.allKeys.size, "Key count mismatch with client-config.json")

        val expectedChromeIds = mutableSetOf<String>()
        for (el in contractKeys) {
            val obj = el.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val scopeStr = obj.getValue("scope").jsonPrimitive.content
            val chromePref = obj.getValue("chrome_pref").jsonPrimitive.boolean
            val key = ClientConfigKeys.keyById[id]
            assertNotNull(key, "Missing key in ClientConfigKeys: $id")
            assertEquals(
                if (scopeStr == "account") ConfigScope.Account else ConfigScope.Device,
                key.scope,
                "Scope mismatch for $id",
            )
            assertEquals(chromePref, key.isChromePref, "chrome_pref mismatch for $id")
            if (chromePref) expectedChromeIds.add(id)
        }

        assertEquals(expectedChromeIds, ClientConfigKeys.chromePrefKeys.map { it.id }.toSet())

        val contractDenylist = contract.getValue("sensitive_key_denylist").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(contractDenylist, ConfigKeySecurity.DENYLIST)
    }

    @Test
    fun goldenDefaultsAndNormalizationVectorsHold() {
        val contract = loadContract()
        val vectors = contract.getValue("vectors").jsonObject

        // 1. Defaults (including platform-specific overrides)
        for (el in vectors.getValue("defaults").jsonArray) {
            val obj = el.jsonObject
            val keyId = obj.getValue("key").jsonPrimitive.content
            val platform = obj.getValue("platform").jsonPrimitive.content
            val expect = obj.getValue("expect")
            val config = LocalConfigService(storage = InMemoryKvStorage())
            config.hydrateSync()
            val actual = decodeForKeyId(config, keyId, platform = if (platform == "default") "ios" else platform)
            assertMatchesExpected(actual, expect, "default for $keyId ($platform)")
        }

        // 2. Normalization (enum aliases, invalid enum fallback, list sort/dedup, timestamp s->ms)
        for (el in vectors.getValue("normalization").jsonArray) {
            val obj = el.jsonObject
            val keyId = obj.getValue("key").jsonPrimitive.content
            val rawType = obj.getValue("raw_type").jsonPrimitive.content
            val rawVal = parseRawVector(rawType, obj.getValue("raw"))
            val expect = obj.getValue("expect")
            val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to mapOf(keyId to rawVal)))
            val config = LocalConfigService(storage = storage)
            config.hydrateSync()
            val actual = decodeForKeyId(config, keyId)
            assertMatchesExpected(actual, expect, "normalization for $keyId raw=$rawVal")
        }
    }

    @Test
    fun goldenLegacyMigrationVectorsBackfillCanonicalAndPreserveLegacy() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val contract = loadContract()
        val vectors = contract.getValue("vectors").jsonObject.getValue("legacy_migration").jsonArray

        for (el in vectors) {
            val obj = el.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val keyId = obj.getValue("key").jsonPrimitive.content
            val seed = obj.getValue("seed").jsonObject.mapValues { parseKvSeedEntry(it.value.jsonObject) }
            val expect = obj.getValue("expect")
            val expectCanonical = obj.getValue("expect_canonical_persisted").jsonPrimitive.boolean
            val expectLegacy = obj.getValue("expect_legacy_preserved").jsonPrimitive.content

            val appScope = Scope.root("test-$name", dispatcher = dispatcher)
            val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to seed))
            val config = LocalConfigService(storage = storage, appScope = appScope, ioDispatcher = dispatcher)
            config.hydrateSync()

            val actual = decodeForKeyId(config, keyId)
            assertMatchesExpected(actual, expect, "legacy_migration[$name]")
            config.flush()

            if (expectCanonical) {
                assertNotNull(
                    storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, keyId),
                    "legacy_migration[$name]: canonical key $keyId must be persisted",
                )
            }
            assertNotNull(
                storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, expectLegacy),
                "legacy_migration[$name]: legacy key $expectLegacy must be preserved",
            )
            appScope.disposeAsync()
        }
    }

    @Test
    fun goldenAccountIsolationVectorsHold() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val contract = loadContract()
        val suites = contract.getValue("vectors").jsonObject.getValue("account_isolation").jsonArray

        for (suiteEl in suites) {
            val suiteObj = suiteEl.jsonObject
            val appScope = Scope.root("acct-iso", dispatcher = dispatcher)
            val storage = InMemoryKvStorage()
            val config = LocalConfigService(storage = storage, appScope = appScope, ioDispatcher = dispatcher)
            config.hydrateSync()
            var activeAcctScope: Scope? = null

            for (stepEl in suiteObj.getValue("steps").jsonArray) {
                val step = stepEl.jsonObject
                when (val op = step.getValue("op").jsonPrimitive.content) {
                    "bind_account" -> {
                        activeAcctScope?.disposeAsync()
                        val accountId = step.getValue("account_id").jsonPrimitive.content
                        activeAcctScope = appScope.fork("account:$accountId", dispatcher = dispatcher)
                        config.bindAccountScope(accountId, activeAcctScope)
                    }
                    "unbind_account" -> {
                        activeAcctScope?.disposeAsync()
                        activeAcctScope = null
                        config.unbindAccountScope()
                    }
                    "get_bool", "get_string", "get_string_map" -> {
                        val keyId = step.getValue("key").jsonPrimitive.content
                        val expect = step.getValue("expect")
                        assertMatchesExpected(decodeForKeyId(config, keyId), expect, "step $op($keyId)")
                    }
                    "set_string" -> {
                        val keyId = step.getValue("key").jsonPrimitive.content
                        @Suppress("UNCHECKED_CAST")
                        val key = ClientConfigKeys.keyById.getValue(keyId) as ConfigKey<String>
                        config.set(key, step.getValue("value").jsonPrimitive.content)
                    }
                    "set_bool" -> {
                        val keyId = step.getValue("key").jsonPrimitive.content
                        @Suppress("UNCHECKED_CAST")
                        val key = ClientConfigKeys.keyById.getValue(keyId) as ConfigKey<Boolean>
                        config.set(key, step.getValue("value").jsonPrimitive.boolean)
                    }
                    "set_string_map" -> {
                        val keyId = step.getValue("key").jsonPrimitive.content
                        @Suppress("UNCHECKED_CAST")
                        val key = ClientConfigKeys.keyById.getValue(keyId) as ConfigKey<Map<String, String>>
                        val map = step.getValue("value").jsonObject.mapValues { it.value.jsonPrimitive.content }
                        config.set(key, map)
                    }
                    else -> error("Unknown op: $op")
                }
            }
            appScope.disposeAsync()
        }
    }

    @Test
    fun goldenSensitiveAndReservedMetaKeysAreRejected() {
        val contract = loadContract()
        val sec = contract.getValue("vectors").jsonObject.getValue("sensitive_keys").jsonObject

        for (el in sec.getValue("rejected").jsonArray) {
            val badId = el.jsonPrimitive.content
            assertTrue(ConfigKeySecurity.isSensitiveKeyId(badId), "Expected $badId to be sensitive")
            assertFailsWith<SensitiveConfigKeyException>("Expected $badId to throw") {
                ConfigKey.string(id = badId, defaultValue = "")
            }
        }
        for (el in sec.getValue("allowed").jsonArray) {
            val goodId = el.jsonPrimitive.content
            assertFalse(ConfigKeySecurity.isSensitiveKeyId(goodId), "Expected $goodId to be allowed")
            ConfigKeySecurity.assertSafeKeyId(goodId)
        }

        // Reserved `__config.*` meta keys must never be directly readable/writable by callers.
        assertFailsWith<ReservedConfigMetaKeyException> {
            ConfigKey.string(id = LocalConfigService.SCHEMA_VERSION_KEY, defaultValue = "")
        }
        assertFailsWith<ReservedConfigMetaKeyException> {
            ConfigKey.boolean(id = "${LocalConfigService.CLAIMED_LEGACY_PREFIX}aa.v3.localSharedDeviceColors", defaultValue = false)
        }
    }

    @Test
    fun goldenVersionedMigrationVectorsHold() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val contract = loadContract()
        val vectors = contract.getValue("vectors").jsonObject.getValue("migration_vectors").jsonArray
        assertEquals(6, vectors.size, "Expected all 6 migration vectors in client-config.json")

        for (el in vectors) {
            val obj = el.jsonObject
            val name = obj.getValue("name").jsonPrimitive.content
            val kind = obj.getValue("kind").jsonPrimitive.content
            val deviceSeed = obj.getValue("device_seed").jsonObject.mapValues { parseKvSeedEntry(it.value.jsonObject) }

            when (kind) {
                "initial_v0_to_v1", "idempotent_v1", "set_if_absent" -> {
                    val appScope = Scope.root("mig-$name", dispatcher = dispatcher)
                    val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to deviceSeed))
                    val config = LocalConfigService(
                        storage = storage,
                        appScope = appScope,
                        migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
                        ioDispatcher = dispatcher,
                    )
                    config.hydrate()

                    assertEquals(obj.getValue("expect_device_version").jsonPrimitive.int, config.schemaVersion(ConfigScope.Device), name)
                    assertEquals(
                        KvValue.Int64Value(obj.getValue("expect_device_version").jsonPrimitive.long),
                        storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
                        name,
                    )
                    for ((k, expectValObj) in obj.getValue("expect_values").jsonObject) {
                        val expectedKv = parseKvSeedEntry(expectValObj.jsonObject)
                        assertEquals(expectedKv, storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, k), "$name/$k")
                    }
                    obj["expect_legacy_preserved"]?.jsonArray?.forEach { leg ->
                        val legKey = leg.jsonPrimitive.content
                        assertNotNull(storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, legKey), "$name legacy $legKey")
                    }
                    appScope.disposeAsync()
                }

                "device_to_account_single_claim" -> {
                    val appScope = Scope.root("mig-$name", dispatcher = dispatcher)
                    val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to deviceSeed))
                    val config = LocalConfigService(
                        storage = storage,
                        appScope = appScope,
                        migrations = ClientConfigMigrations.standardV0ToV1(platform = "ios"),
                        ioDispatcher = dispatcher,
                    )
                    config.hydrate()

                    val firstAcct = obj.getValue("first_account").jsonPrimitive.content
                    val secondAcct = obj.getValue("second_account").jsonPrimitive.content
                    val scopeA = appScope.fork("account:a", dispatcher = dispatcher)
                    val viewA = config.bindAccountScope(firstAcct, scopeA)
                    config.flush()

                    assertEquals(1, viewA.schemaVersion(ConfigScope.Account))
                    assertMatchesExpected(viewA.get(ClientConfigKeys.workspaceSharedDeviceColors), obj.getValue("expect_first_account_colors"), name)
                    assertEquals(obj.getValue("expect_first_account_shared_activity").jsonPrimitive.boolean, viewA.get(ClientConfigKeys.notificationsSharedActivity), name)

                    for (claimEl in obj.getValue("expect_claimed_keys").jsonArray) {
                        assertEquals(
                            KvValue.BoolValue(true),
                            storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, claimEl.jsonPrimitive.content),
                            "$name claim marker",
                        )
                    }
                    for (legEl in obj.getValue("expect_legacy_preserved").jsonArray) {
                        assertNotNull(storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, legEl.jsonPrimitive.content), "$name legacy preserved")
                    }

                    // Switch to Account B -> must NOT inherit Account A's old global legacy values.
                    scopeA.disposeAsync()
                    val scopeB = appScope.fork("account:b", dispatcher = dispatcher)
                    val viewB = config.bindAccountScope(secondAcct, scopeB)
                    config.flush()

                    assertEquals(1, viewB.schemaVersion(ConfigScope.Account))
                    assertMatchesExpected(viewB.get(ClientConfigKeys.workspaceSharedDeviceColors), obj.getValue("expect_second_account_colors"), name)
                    assertEquals(obj.getValue("expect_second_account_shared_activity").jsonPrimitive.boolean, viewB.get(ClientConfigKeys.notificationsSharedActivity), name)

                    // Re-bind Account A -> still retains its migrated values.
                    scopeB.disposeAsync()
                    val scopeA2 = appScope.fork("account:a2", dispatcher = dispatcher)
                    val viewA2 = config.bindAccountScope(firstAcct, scopeA2)
                    assertMatchesExpected(viewA2.get(ClientConfigKeys.workspaceSharedDeviceColors), obj.getValue("expect_first_account_colors"), name)
                    appScope.disposeAsync()
                }

                "downgrade_safety" -> {
                    val appScope = Scope.root("mig-$name", dispatcher = dispatcher)
                    val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to deviceSeed))
                    val config = LocalConfigService(
                        storage = storage,
                        appScope = appScope,
                        migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
                        ioDispatcher = dispatcher,
                    )
                    config.hydrate()

                    assertEquals(obj.getValue("expect_device_version").jsonPrimitive.int, config.schemaVersion(ConfigScope.Device))
                    assertEquals(0, storage.writeCount, "Downgrade must perform 0 writes")
                    for ((k, expectValObj) in obj.getValue("expect_values").jsonObject) {
                        val expectedKv = parseKvSeedEntry(expectValObj.jsonObject)
                        assertEquals(expectedKv, storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, k))
                    }
                    for ((k, expectRawObj) in obj.getValue("expect_raw_preserved").jsonObject) {
                        val expectedKv = parseKvSeedEntry(expectRawObj.jsonObject)
                        assertEquals(expectedKv, storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, k))
                    }
                    appScope.disposeAsync()
                }

                "failed_migration_retry" -> {
                    val storage = InMemoryKvStorage(mapOf(LocalConfigService.DEVICE_NAMESPACE to deviceSeed))
                    val recordedErrors = mutableListOf<Throwable>()
                    val failingScope = Scope.root("mig-fail", dispatcher = dispatcher)
                    val failingMigration = ConfigMigration(0, 1, ConfigScope.Device) { tx ->
                        tx.migrateKeyIfAbsent(ClientConfigKeys.chatDetail)
                        error("simulated crash mid-migration")
                    }
                    val firstAttempt = LocalConfigService(
                        storage = storage,
                        appScope = failingScope,
                        migrations = listOf(failingMigration),
                        ioDispatcher = dispatcher,
                        onError = { err, _ -> recordedErrors.add(err) },
                    )
                    firstAttempt.hydrate()

                    assertEquals(1, recordedErrors.size)
                    assertEquals(obj.getValue("expect_version_after_failure").jsonPrimitive.int, firstAttempt.schemaVersion(ConfigScope.Device))
                    assertNull(storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.chatDetail.id), "Partial writes must not commit on throw")
                    assertNull(storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY))
                    failingScope.disposeAsync()

                    // Retry with healthy migration on next boot -> idempotent success.
                    val retryScope = Scope.root("mig-retry", dispatcher = dispatcher)
                    val retryService = LocalConfigService(
                        storage = storage,
                        appScope = retryScope,
                        migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
                        ioDispatcher = dispatcher,
                    )
                    retryService.hydrate()

                    assertEquals(obj.getValue("expect_version_after_retry").jsonPrimitive.int, retryService.schemaVersion(ConfigScope.Device))
                    for ((k, expectValObj) in obj.getValue("expect_values_after_retry").jsonObject) {
                        val expectedKv = parseKvSeedEntry(expectValObj.jsonObject)
                        assertEquals(expectedKv, storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, k))
                    }
                    retryScope.disposeAsync()
                }

                else -> error("Unhandled migration vector kind: $kind")
            }
        }
    }

    @Test
    fun cordisLexicalScopeShadowingPreventsStaleAccountWritesAndIsolatesScopedViews() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("app", dispatcher = dispatcher)
        val storage = InMemoryKvStorage()
        mountPeripheralServices(
            scope = appScope,
            http = MockHttpService(),
            secretStore = InMemorySecretStoreService(),
            clock = FakeClockService(),
            kvStorage = storage,
        )
        assertSame(storage, appScope.require(PeripheralKeys.kvStorage))

        val rootConfig = LocalConfigService(
            storage = storage,
            appScope = appScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        appScope.provide(DomainKeys.localConfig, rootConfig)
        rootConfig.hydrate()

        // 1. Account A lexical override on accountScopeA (no manual accountId needed by downstream consumers)
        val accountScopeA = appScope.fork("account:A", dispatcher = dispatcher)
        rootConfig.bindAccountScope("acct-A", accountScopeA)
        val resolvedA = accountScopeA.require(DomainKeys.localConfig)
        assertEquals("acct-A", resolvedA.currentAccountId)
        resolvedA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "coral"))
        resolvedA.set(ClientConfigKeys.chatDetail, "compact") // device key transparently delegates to root
        assertEquals(mapOf("dev-1" to "coral"), resolvedA.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals("compact", rootConfig.get(ClientConfigKeys.chatDetail))

        // 2. Switch to Account B: disposing accountScopeA invalidates old view -> late async writes are dropped!
        accountScopeA.disposeAsync()
        assertTrue(resolvedA.isDisposed)

        val accountScopeB = appScope.fork("account:B", dispatcher = dispatcher)
        rootConfig.bindAccountScope("acct-B", accountScopeB)
        val resolvedB = accountScopeB.require(DomainKeys.localConfig)
        assertEquals(emptyMap(), resolvedB.get(ClientConfigKeys.workspaceSharedDeviceColors))

        // Simulate late async callback holding old `resolvedA`: MUST NOT pollute Account B or Account A!
        resolvedA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "crimson"))
        resolvedA.set(ClientConfigKeys.chatDetail, "minimal")
        assertEquals(emptyMap(), resolvedB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals("compact", rootConfig.get(ClientConfigKeys.chatDetail))

        // 3. Entity-scoped hierarchical views (`device.d1` vs `device.d2` + nested `conv.s1`)
        val dev1Scope = accountScopeB.fork("device:d1", dispatcher = dispatcher)
        val dev2Scope = accountScopeB.fork("device:d2", dispatcher = dispatcher)
        val dev1Config = resolvedB.scoped("device.d1", dev1Scope)
        val dev2Config = resolvedB.scoped("device.d2", dev2Scope)
        val conv1Scope = dev1Scope.fork("conv:s1", dispatcher = dispatcher)
        val conv1Config = dev1Config.scoped("conv.s1", conv1Scope)

        val expandedKey = ConfigKey.scopedBoolean("usage_expanded")
        val draftKey = ConfigKey.scopedString("draft")
        val dev1Events = mutableListOf<Boolean>()
        val dev2Events = mutableListOf<Boolean>()
        // Default watch binds to the view's own Scope without passing a scope parameter!
        dev1Config.watch(expandedKey) { dev1Events.add(it) }
        dev2Config.watch(expandedKey) { dev2Events.add(it) }

        dev1Config.set(expandedKey, true)
        conv1Config.set(draftKey, "hello dev1 conv1")
        dev2Config.set(expandedKey, false)

        assertEquals(true, dev1Config.get(expandedKey))
        assertEquals(false, dev2Config.get(expandedKey))
        assertEquals("hello dev1 conv1", conv1Config.get(draftKey))
        assertEquals(listOf(true), dev1Events, "dev1 watcher must only see dev1 changes")
        assertEquals(listOf(false), dev2Events, "dev2 watcher must only see dev2 changes")

        // `clearScoped()` on dev1 removes dev1 & nested conv1 keys without touching dev2 or globals!
        dev1Config.clearScoped()
        assertEquals(false, dev1Config.get(expandedKey))
        assertEquals("", conv1Config.get(draftKey))
        assertEquals("compact", dev2Config.get(ClientConfigKeys.chatDetail))

        // Disposing dev2Scope auto-unsubscribes its watcher and blocks late writes.
        dev2Config.set(expandedKey, true)
        assertEquals(listOf(false, true), dev2Events)
        dev2Scope.disposeAsync()
        dev2Config.set(expandedKey, false)
        assertEquals(listOf(false, true), dev2Events)

        // Disposing appScope flushes pending writes durably.
        val flushesBefore = storage.flushCount
        appScope.dispose()
        assertTrue(storage.flushCount > flushesBefore, "appScope dispose must flush pending writes")
    }

    @Test
    fun asyncOnlyKvStorageDefersDeviceAndAccountMigrationsUntilAsyncHydrate() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val backing = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    "chat_detail" to KvValue.StringValue("compact"),
                    "aa.v3.updates.lastCheckedAt" to KvValue.DoubleValue(1735200000.0),
                    "aa.v3.localSharedDeviceColors" to KvValue.StringMapValue(mapOf("dev-1" to "coral")),
                    "aa.v3.notifySharedActivity" to KvValue.BoolValue(true),
                ),
            ),
        )
        var syncLoadCalls = 0
        val asyncOnlyStorage = object : dev.agentsanywhere.v3.core.services.KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue>? {
                syncLoadCalls += 1
                return null
            }
            override suspend fun loadAll(namespace: String): Map<String, KvValue> = backing.loadAll(namespace)
            override suspend fun set(namespace: String, key: String, value: KvValue) = backing.set(namespace, key, value)
            override suspend fun remove(namespace: String, key: String) = backing.remove(namespace, key)
            override suspend fun flush(namespace: String?) = backing.flush(namespace)
        }

        val appScope = Scope.root("async-only", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = asyncOnlyStorage,
            appScope = appScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "ios"),
            ioDispatcher = dispatcher,
        )

        // First-frame sync hydrate & account bind must NOT prematurely advance schema_version or write empty state.
        config.hydrateSync()
        val scopeA = appScope.fork("account:a", dispatcher = dispatcher)
        val viewA = config.bindAccountScope("acct-a", scopeA)
        val callsAfterBootSync = syncLoadCalls
        assertEquals("normal", config.get(ClientConfigKeys.chatDetail))
        assertEquals("normal", config.get(ClientConfigKeys.chatDetail))
        assertEquals(callsAfterBootSync, syncLoadCalls, "syncHydrateUnsupported must prevent spin-calling loadAllSync")
        assertEquals(0, config.schemaVersion(ConfigScope.Device))
        assertEquals(0, viewA.schemaVersion(ConfigScope.Account))
        assertEquals(0, backing.writeCount)
        assertNull(backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY))

        // Async hydrate loads real v0 data and runs both device & bound-account v0->v1 migrations cleanly.
        config.hydrate()
        assertEquals(1, config.schemaVersion(ConfigScope.Device))
        assertEquals(1, viewA.schemaVersion(ConfigScope.Account))
        assertEquals("compact", config.get(ClientConfigKeys.chatDetail))
        assertEquals(1735200000000L, config.get(ClientConfigKeys.updatesLastCheckedAtMs))
        assertEquals(mapOf("dev-1" to "coral"), viewA.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(true, viewA.get(ClientConfigKeys.notificationsSharedActivity))

        // Binding a second account after hydrate + async hydrateAccount("acct-b") migrates cleanly with zero cross-bleed.
        scopeA.dispose()
        val scopeB = appScope.fork("account:b", dispatcher = dispatcher)
        val viewB = config.bindAccountScope("acct-b", scopeB)
        assertEquals(0, viewB.schemaVersion(ConfigScope.Account))
        config.hydrateAccount("acct-b")
        assertEquals(1, viewB.schemaVersion(ConfigScope.Account))
        assertEquals(emptyMap(), viewB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(false, viewB.get(ClientConfigKeys.notificationsSharedActivity))

        appScope.dispose()
    }

    @Test
    fun scopedPrefixAndPhysicalKeySensitiveGuardsHold() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("sec-scoped", dispatcher = dispatcher)
        val storage = InMemoryKvStorage()
        val config = LocalConfigService(storage = storage, appScope = appScope, ioDispatcher = dispatcher)
        config.hydrate()

        assertFailsWith<SensitiveConfigKeyException> {
            config.scoped("auth_token", appScope)
        }
        assertFailsWith<ReservedConfigMetaKeyException> {
            config.scoped("__config", appScope)
        }
        assertFailsWith<ReservedConfigMetaKeyException> {
            config.scoped("__config.meta", appScope)
        }
        // Split prefix segments that form a sensitive physical key when combined must also be rejected.
        val parent = config.scoped("user.api", appScope)
        assertFailsWith<SensitiveConfigKeyException> {
            parent.scoped("my_secret", appScope)
        }
        val safeView = config.scoped("user.profile", appScope)
        assertFailsWith<SensitiveConfigKeyException> {
            safeView.set(ConfigKey.scopedString("api_key_backup"), "leaked")
        }
        assertEquals(0, storage.writeCount)
        appScope.dispose()
    }

    @Test
    fun stressCrashRecoveryWhenStorageWriteFailsMidMigrationRecoversCleanlyOnReboot() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val backing = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    "appearance" to KvValue.StringValue("dark"),
                    "chat_font_size" to KvValue.StringValue("large"),
                    "push_enabled" to KvValue.BoolValue(false),
                ),
            ),
        )

        // Simulate persistent I/O outage starting on the 2nd write during migration flush (until reboot).
        val writeAttempts = AtomicInteger(0)
        val flakyStorage = object : KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue> = backing.loadAllSync(namespace)
            override suspend fun loadAll(namespace: String): Map<String, KvValue> = backing.loadAll(namespace)
            override suspend fun set(namespace: String, key: String, value: KvValue) {
                if (writeAttempts.incrementAndGet() >= 2) {
                    throw IOException("simulated disk full mid-migration")
                }
                backing.set(namespace, key, value)
            }
            override suspend fun remove(namespace: String, key: String) = backing.remove(namespace, key)
            override suspend fun flush(namespace: String?) = backing.flush(namespace)
        }

        val flushErrors = mutableListOf<Throwable>()
        val boot1Scope = Scope.root("crash-boot1", dispatcher = dispatcher)
        val boot1Config = LocalConfigService(
            storage = flakyStorage,
            appScope = boot1Scope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
            onError = { err, _ -> flushErrors.add(err) },
        )
        boot1Config.hydrate()
        boot1Scope.dispose()

        assertTrue(flushErrors.isNotEmpty(), "Expected IOException callback during failed migration flush")
        assertNull(
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
            "Failed migration flush MUST NOT persist __config.schema_version = 1",
        )

        // Cold reboot over same durable storage (now healthy) -> migration re-runs idempotently with 0 data loss.
        val boot2Scope = Scope.root("crash-boot2", dispatcher = dispatcher)
        val boot2Config = LocalConfigService(
            storage = backing,
            appScope = boot2Scope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        boot2Config.hydrate()

        assertEquals(1, boot2Config.schemaVersion(ConfigScope.Device))
        assertEquals(
            KvValue.Int64Value(1L),
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
        )
        assertEquals("dark", boot2Config.get(ClientConfigKeys.uiAppearance))
        assertEquals("large", boot2Config.get(ClientConfigKeys.uiChatFontSize))
        assertEquals(false, boot2Config.get(ClientConfigKeys.notificationsPushEnabled))
        // Legacy keys preserved for safe downgrade.
        assertEquals(KvValue.StringValue("dark"), backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, "appearance"))
        boot2Scope.dispose()
    }

    @Test
    fun stressRapidAccountSwitchingConcurrentWithAsyncHydrateHasZeroCrossContamination() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val backing = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    LocalConfigService.SCHEMA_VERSION_KEY to KvValue.Int64Value(1L),
                ),
                LocalConfigService.accountNamespace("acct-a") to mapOf(
                    LocalConfigService.SCHEMA_VERSION_KEY to KvValue.Int64Value(1L),
                    ClientConfigKeys.workspaceSharedDeviceColors.id to KvValue.StringMapValue(mapOf("dev-1" to "coral")),
                    ClientConfigKeys.notificationsSharedActivity.id to KvValue.BoolValue(true),
                ),
                LocalConfigService.accountNamespace("acct-b") to mapOf(
                    LocalConfigService.SCHEMA_VERSION_KEY to KvValue.Int64Value(1L),
                    ClientConfigKeys.workspaceSharedDeviceColors.id to KvValue.StringMapValue(mapOf("dev-2" to "teal")),
                    ClientConfigKeys.notificationsSharedActivity.id to KvValue.BoolValue(false),
                ),
            ),
        )
        val gateAEntered = CompletableDeferred<Unit>()
        val releaseGateA = CompletableDeferred<Unit>()
        val asyncStorage = object : KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue>? = null
            override suspend fun loadAll(namespace: String): Map<String, KvValue> {
                if (namespace == LocalConfigService.accountNamespace("acct-a")) {
                    gateAEntered.complete(Unit)
                    releaseGateA.await()
                }
                return backing.loadAll(namespace)
            }
            override suspend fun set(namespace: String, key: String, value: KvValue) = backing.set(namespace, key, value)
            override suspend fun remove(namespace: String, key: String) = backing.remove(namespace, key)
            override suspend fun flush(namespace: String?) = backing.flush(namespace)
        }

        val appScope = Scope.root("rapid-switch", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = asyncStorage,
            appScope = appScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        config.hydrate()

        // Bind A and launch suspended hydrateAccount("acct-a").
        val scopeA = appScope.fork("account:a", dispatcher = dispatcher)
        val viewA = config.bindAccountScope("acct-a", scopeA)
        val hydrateA = async(dispatcher) { config.hydrateAccount("acct-a") }
        advanceUntilIdle()
        gateAEntered.await()

        // Rapidly switch A -> B while A's async hydrate is still in flight.
        scopeA.dispose()
        val scopeB = appScope.fork("account:b", dispatcher = dispatcher)
        val viewB = config.bindAccountScope("acct-b", scopeB)
        config.hydrateAccount("acct-b")

        // Release A's late hydrate and attempt a stale write on disposed viewA.
        releaseGateA.complete(Unit)
        hydrateA.await()
        viewA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-evil" to "crimson"))
        viewA.set(ClientConfigKeys.notificationsSharedActivity, true)

        // Active account B must remain completely clean.
        assertEquals("acct-b", config.currentAccountId)
        assertEquals(mapOf("dev-2" to "teal"), viewB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(false, viewB.get(ClientConfigKeys.notificationsSharedActivity))
        assertEquals(mapOf("dev-2" to "teal"), config.get(ClientConfigKeys.workspaceSharedDeviceColors))

        // Switch back to A -> retains A's true persisted state without stale crimson write or B's data.
        scopeB.dispose()
        val scopeA2 = appScope.fork("account:a2", dispatcher = dispatcher)
        val viewA2 = config.bindAccountScope("acct-a", scopeA2)
        assertEquals(mapOf("dev-1" to "coral"), viewA2.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(true, viewA2.get(ClientConfigKeys.notificationsSharedActivity))

        appScope.dispose()
    }

    @Test
    fun stressHigherVersionDowngradeAndWriteBackPreservesUnknownFutureKeys() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val storage = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    LocalConfigService.SCHEMA_VERSION_KEY to KvValue.Int64Value(99L),
                    "future.v99_flag" to KvValue.BoolValue(true),
                    "future.v99_blob" to KvValue.StringValue("keep-across-downgrade"),
                    ClientConfigKeys.chatDetail.id to KvValue.StringValue("compact"),
                ),
            ),
        )

        val scope1 = Scope.root("downgrade-wb-1", dispatcher = dispatcher)
        val config1 = LocalConfigService(
            storage = storage,
            appScope = scope1,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        config1.hydrate()
        assertEquals(99, config1.schemaVersion(ConfigScope.Device))
        assertEquals(0, storage.writeCount)

        // Perform normal writes on older app version -> must NOT downgrade schema_version or delete v99 keys.
        config1.set(ClientConfigKeys.uiAppearance, "dark")
        config1.set(ClientConfigKeys.chatDetail, "verbose")
        scope1.dispose()

        assertEquals(
            KvValue.Int64Value(99L),
            storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
        )
        assertEquals(
            KvValue.BoolValue(true),
            storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, "future.v99_flag"),
        )
        assertEquals(
            KvValue.StringValue("keep-across-downgrade"),
            storage.rawValue(LocalConfigService.DEVICE_NAMESPACE, "future.v99_blob"),
        )

        // Cold restart still sees version 99, future keys intact, and user writes persisted.
        val scope2 = Scope.root("downgrade-wb-2", dispatcher = dispatcher)
        val config2 = LocalConfigService(
            storage = storage,
            appScope = scope2,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        config2.hydrate()
        assertEquals(99, config2.schemaVersion(ConfigScope.Device))
        assertEquals("dark", config2.get(ClientConfigKeys.uiAppearance))
        assertEquals("verbose", config2.get(ClientConfigKeys.chatDetail))
        scope2.dispose()
    }

    @Test
    fun stressRepeatedHydrateSyncAndAsyncCallsAreStrictlyIdempotent() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val migrationRuns = AtomicInteger(0)
        val watcherHits = AtomicInteger(0)
        val customMigration = ConfigMigration(0, 1, ConfigScope.Device) { tx ->
            migrationRuns.incrementAndGet()
            tx.setIfAbsent(ClientConfigKeys.chatDetail.id, KvValue.StringValue("compact"))
        }
        val storage = InMemoryKvStorage()
        val appScope = Scope.root("idempotent-hydrate", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = storage,
            appScope = appScope,
            migrations = listOf(customMigration),
            ioDispatcher = dispatcher,
        )

        config.hydrateSync()
        config.watch(ClientConfigKeys.chatDetail, appScope) { watcherHits.incrementAndGet() }
        config.flush()
        val writesAfterInitial = storage.writeCount

        repeat(5) {
            config.hydrateSync()
            config.hydrate()
        }
        config.flush()

        assertEquals(1, migrationRuns.get(), "Migration must run strictly once across repeated hydrations")
        assertEquals(1, config.schemaVersion(ConfigScope.Device))
        assertEquals("compact", config.get(ClientConfigKeys.chatDetail))
        assertEquals(0, watcherHits.get(), "Idempotent re-hydration must not emit spurious watcher updates")
        assertEquals(writesAfterInitial, storage.writeCount, "Idempotent re-hydration must perform 0 extra writes")
        appScope.dispose()
    }

    @Test
    fun audit1StrictMigrationChainValidationAndSensitiveMigrationTxRejection() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val storage = InMemoryKvStorage()

        // Duplicate fromVersion rejected on construction.
        assertFailsWith<InvalidConfigMigrationChainException> {
            LocalConfigService(
                storage = storage,
                migrations = listOf(
                    ConfigMigration(0, 1, ConfigScope.Device) {},
                    ConfigMigration(0, 2, ConfigScope.Device) {},
                ),
            )
        }
        // Duplicate toVersion rejected on construction.
        assertFailsWith<InvalidConfigMigrationChainException> {
            LocalConfigService(
                storage = storage,
                migrations = listOf(
                    ConfigMigration(0, 2, ConfigScope.Device) {},
                    ConfigMigration(1, 2, ConfigScope.Device) {},
                ),
            )
        }
        // Discontiguous gap (0->1 and 2->3 missing 1->2) rejected on construction.
        assertFailsWith<InvalidConfigMigrationChainException> {
            LocalConfigService(
                storage = storage,
                migrations = listOf(
                    ConfigMigration(0, 1, ConfigScope.Device) {},
                    ConfigMigration(2, 3, ConfigScope.Device) {},
                ),
            )
        }

        // Valid contiguous chain [2->3] MUST NOT run from storedVersion=0 (must abort without advancing schema_version).
        val jumpAttemptRan = AtomicInteger(0)
        val chainErrors = mutableListOf<Throwable>()
        val scopeJump = Scope.root("jump-guard", dispatcher = dispatcher)
        val jumpConfig = LocalConfigService(
            storage = InMemoryKvStorage(),
            appScope = scopeJump,
            migrations = listOf(
                ConfigMigration(2, 3, ConfigScope.Device) { jumpAttemptRan.incrementAndGet() },
            ),
            ioDispatcher = dispatcher,
            onError = { err, _ -> chainErrors.add(err) },
        )
        jumpConfig.hydrate()
        assertEquals(0, jumpAttemptRan.get(), "Migration 2->3 must never execute from storedVersion=0")
        assertEquals(0, jumpConfig.schemaVersion(ConfigScope.Device))
        assertTrue(chainErrors.any { it is InvalidConfigMigrationChainException })
        scopeJump.dispose()

        // MigrationTx must throw on blank, reserved __config.*, and sensitive keys, blocking version bump.
        val txErrors = mutableListOf<Throwable>()
        val txStorage = InMemoryKvStorage()
        val txScope = Scope.root("tx-guard", dispatcher = dispatcher)
        val badTxConfig = LocalConfigService(
            storage = txStorage,
            appScope = txScope,
            migrations = listOf(
                ConfigMigration(0, 1, ConfigScope.Device) { tx ->
                    tx.set("access_token", KvValue.StringValue("secret"))
                },
            ),
            ioDispatcher = dispatcher,
            onError = { err, _ -> txErrors.add(err) },
        )
        badTxConfig.hydrate()
        assertEquals(0, badTxConfig.schemaVersion(ConfigScope.Device))
        assertNull(txStorage.rawValue(LocalConfigService.DEVICE_NAMESPACE, "access_token"))
        assertTrue(txErrors.any { it is SensitiveConfigKeyException })
        txScope.dispose()
    }

    @Test
    fun audit2FlushRequeuesFailedOpsAndRecoversInSameProcessWithoutClobberingNewerWrites() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val backing = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    "appearance" to KvValue.StringValue("dark"),
                    "chat_font_size" to KvValue.StringValue("large"),
                ),
            ),
        )
        var failWrites = true
        val flaky = object : KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue> = backing.loadAllSync(namespace)
            override suspend fun loadAll(namespace: String): Map<String, KvValue> = backing.loadAll(namespace)
            override suspend fun set(namespace: String, key: String, value: KvValue) {
                if (failWrites && key == ClientConfigKeys.uiChatFontSize.id) {
                    throw IOException("transient write failure")
                }
                backing.set(namespace, key, value)
            }
            override suspend fun remove(namespace: String, key: String) = backing.remove(namespace, key)
            override suspend fun flush(namespace: String?) = backing.flush(namespace)
        }

        val errors = mutableListOf<Throwable>()
        val appScope = Scope.root("same-proc-flush-retry", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = flaky,
            appScope = appScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
            onError = { err, _ -> errors.add(err) },
        )

        // First flush hits transient I/O error on ui.chat_font_size -> schema_version skipped & failed ops requeued.
        config.hydrate()
        assertEquals(1, errors.size)
        assertNull(
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
            "__config.schema_version must NOT be committed while ui.chat_font_size failed",
        )
        assertNull(backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiChatFontSize.id))

        // While ui.chat_font_size is pending retry, a newer write supersedes it -> requeue must preserve newer value.
        config.set(ClientConfigKeys.uiAppearance, "light")
        // Storage recovers in the SAME process -> next flush commits both retried ops, newer write, AND schema_version=1!
        failWrites = false
        config.flush()

        assertEquals(
            KvValue.Int64Value(1L),
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY),
        )
        assertEquals(
            KvValue.StringValue("large"),
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiChatFontSize.id),
        )
        assertEquals(
            KvValue.StringValue("light"),
            backing.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiAppearance.id),
        )
        appScope.dispose()
    }

    @Test
    fun audit3SplitLoadedAndMigratedAllowsSameProcessMigrationRetryAcrossAllEntrypoints() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val storage = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    "appearance" to KvValue.StringValue("dark"),
                    "aa.v3.notifySharedActivity" to KvValue.BoolValue(true),
                ),
            ),
        )
        var failDeviceOnce = true
        var failAccountOnce = true
        val migrations = ClientConfigMigrations.standardV0ToV1(
            platform = "android",
            extraDeviceMigrator = {
                if (failDeviceOnce) {
                    failDeviceOnce = false
                    throw IllegalStateException("transient device migration error")
                }
            },
            extraAccountMigrator = {
                if (failAccountOnce) {
                    failAccountOnce = false
                    throw IllegalStateException("transient account migration error")
                }
            },
        )

        val errors = mutableListOf<String>()
        val appScope = Scope.root("same-proc-mig-retry", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = storage,
            appScope = appScope,
            migrations = migrations,
            ioDispatcher = dispatcher,
            onError = { err, _ -> errors.add(err.message ?: "") },
        )

        // 1) Initial hydrateSync fails device migration -> loaded=true, migrated=false, schemaVersion=0.
        config.hydrateSync()
        assertEquals(0, config.schemaVersion(ConfigScope.Device))
        assertEquals(1, errors.size)

        // 2) Same-process retry via hydrateSync() succeeds without restarting process!
        config.hydrateSync()
        config.flush()
        assertEquals(1, config.schemaVersion(ConfigScope.Device))
        assertEquals("dark", config.get(ClientConfigKeys.uiAppearance))

        // 3) First bindAccountScope fails account migration -> account stays loaded=true, migrated=false.
        val scopeA = appScope.fork("account:a", dispatcher = dispatcher)
        val viewA = config.bindAccountScope("acct-a", scopeA)
        assertEquals(0, viewA.schemaVersion(ConfigScope.Account))
        assertEquals(2, errors.size)

        // 4) Same-process retry via forAccount() (or hydrateAccount) retries and completes account migration!
        val viewA2 = config.forAccount("acct-a", scopeA)
        config.flush()
        assertEquals(1, viewA2.schemaVersion(ConfigScope.Account))
        assertEquals(true, viewA2.get(ClientConfigKeys.notificationsSharedActivity))

        appScope.dispose()
    }

    @Test
    fun audit5SecurityCheckIdCannotBeBypassedEvenViaDynamicOrScopedKeys() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("sec-lockdown", dispatcher = dispatcher)
        val storage = InMemoryKvStorage()
        val config = LocalConfigService(storage = storage, appScope = appScope, ioDispatcher = dispatcher)
        config.hydrate()

        assertFailsWith<SensitiveConfigKeyException> {
            ConfigKey.string(id = "access_token", defaultValue = "")
        }
        assertFailsWith<SensitiveConfigKeyException> {
            ConfigKey.dynamicString(prefix = "composer.draft.", suffix = "access_token")
        }
        assertFailsWith<SensitiveConfigKeyException> {
            ConfigKey.dynamicBoolean(prefix = "ui.flag.", suffix = "private_key")
        }
        assertFailsWith<ReservedConfigMetaKeyException> {
            ConfigKey.dynamicString(prefix = "__config.", suffix = "schema_version")
        }
        assertEquals(0, storage.writeCount)
        appScope.dispose()
    }

    @Test
    fun audit6HashCodeCollidingDynamicLegacyKeysClaimedOnceAndLateV0AsyncHydrateNeverStealsOrPollutes() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)

        // Part A: "Aa" and "BB" collide in String.hashCode() == 2112 on JVM/Kotlin!
        assertEquals("Aa".hashCode(), "BB".hashCode())
        val collidingKey = "shared_device_colors_${"Aa".hashCode()}"
        val collisionStorage = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    collidingKey to KvValue.StringValue("""{"dev-1":"coral"}"""),
                ),
            ),
        )
        val appScope1 = Scope.root("hash-collision", dispatcher = dispatcher)
        val config1 = LocalConfigService(
            storage = collisionStorage,
            appScope = appScope1,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        config1.hydrate()

        val scopeAa = appScope1.fork("acct:Aa", dispatcher = dispatcher)
        val viewAa = config1.bindAccountScope("Aa", scopeAa)
        config1.flush()
        assertEquals(mapOf("dev-1" to "coral"), viewAa.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(
            KvValue.BoolValue(true),
            collisionStorage.rawValue(LocalConfigService.DEVICE_NAMESPACE, "${LocalConfigService.CLAIMED_LEGACY_PREFIX}$collidingKey"),
        )

        // Account "BB" has the EXACT same hashCode -> MUST NOT cross-read "Aa"'s old shared_device_colors!
        scopeAa.dispose()
        val scopeBB = appScope1.fork("acct:BB", dispatcher = dispatcher)
        val viewBB = config1.bindAccountScope("BB", scopeBB)
        config1.flush()
        assertEquals(emptyMap(), viewBB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        appScope1.dispose()

        // Also verify direct read-time fallback (without running v0->v1 migration) claims once and blocks "BB".
        val fallbackStorage = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    collidingKey to KvValue.StringValue("""{"dev-2":"teal"}"""),
                ),
            ),
        )
        val fbScope = Scope.root("hash-collision-fallback", dispatcher = dispatcher)
        val fbConfig = LocalConfigService(storage = fallbackStorage, appScope = fbScope, ioDispatcher = dispatcher)
        fbConfig.hydrate()
        val fbAa = fbConfig.bindAccountScope("Aa", fbScope.fork("fb:Aa", dispatcher = dispatcher))
        assertEquals(mapOf("dev-2" to "teal"), fbAa.get(ClientConfigKeys.workspaceSharedDeviceColors))
        val fbBB = fbConfig.bindAccountScope("BB", fbScope.fork("fb:BB", dispatcher = dispatcher))
        assertEquals(emptyMap(), fbBB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        fbScope.dispose()

        // Part B: Late v0 async hydrate racing with rapid A -> B switch on async-only storage.
        val v0Backing = InMemoryKvStorage(
            mapOf(
                LocalConfigService.DEVICE_NAMESPACE to mapOf(
                    "aa.v3.localSharedDeviceColors" to KvValue.StringMapValue(mapOf("dev-9" to "amber")),
                    "aa.v3.notifySharedActivity" to KvValue.BoolValue(true),
                ),
            ),
        )
        val deviceGateEntered = CompletableDeferred<Unit>()
        val releaseDeviceGate = CompletableDeferred<Unit>()
        val gatedV0Storage = object : KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue>? = null
            override suspend fun loadAll(namespace: String): Map<String, KvValue> {
                if (namespace == LocalConfigService.DEVICE_NAMESPACE) {
                    deviceGateEntered.complete(Unit)
                    releaseDeviceGate.await()
                }
                return v0Backing.loadAll(namespace)
            }
            override suspend fun set(namespace: String, key: String, value: KvValue) = v0Backing.set(namespace, key, value)
            override suspend fun remove(namespace: String, key: String) = v0Backing.remove(namespace, key)
            override suspend fun flush(namespace: String?) = v0Backing.flush(namespace)
        }

        val raceScope = Scope.root("v0-async-race", dispatcher = dispatcher)
        val raceConfig = LocalConfigService(
            storage = gatedV0Storage,
            appScope = raceScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
        )
        raceConfig.hydrateSync() // marks syncHydrateUnsupported without migrating

        // Bind A and start suspended v0 hydrateAccount("acct-a") (blocked on device loadAll).
        val raceScopeA = raceScope.fork("race:A", dispatcher = dispatcher)
        val raceViewA = raceConfig.bindAccountScope("acct-a", raceScopeA)
        val lateHydrateA = async(dispatcher) { raceConfig.hydrateAccount("acct-a") }
        advanceUntilIdle()
        deviceGateEntered.await()

        // Rapidly dispose A and switch to active account B BEFORE v0 device load completes!
        raceScopeA.dispose()
        val raceScopeB = raceScope.fork("race:B", dispatcher = dispatcher)
        val raceViewB = raceConfig.bindAccountScope("acct-b", raceScopeB)

        // Release v0 load -> valid active account B claims the device legacy keys; evicted A does NOT steal or pollute B!
        releaseDeviceGate.complete(Unit)
        lateHydrateA.await()
        raceConfig.hydrateAccount("acct-b")

        assertEquals("acct-b", raceConfig.currentAccountId)
        assertEquals(1, raceViewB.schemaVersion(ConfigScope.Account))
        assertEquals(mapOf("dev-9" to "amber"), raceViewB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(true, raceViewB.get(ClientConfigKeys.notificationsSharedActivity))
        assertTrue(raceViewA.isDisposed)
        assertEquals(emptyMap(), raceViewA.get(ClientConfigKeys.workspaceSharedDeviceColors))

        // If A signs back in later, A sees B already claimed the legacy keys (zero double-claim).
        raceScopeB.dispose()
        val raceScopeA2 = raceScope.fork("race:A2", dispatcher = dispatcher)
        val raceViewA2 = raceConfig.bindAccountScope("acct-a", raceScopeA2)
        raceConfig.hydrateAccount("acct-a")
        assertEquals(1, raceViewA2.schemaVersion(ConfigScope.Account))
        assertEquals(emptyMap(), raceViewA2.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(false, raceViewA2.get(ClientConfigKeys.notificationsSharedActivity))

        raceScope.dispose()
    }

    @Test
    fun storageFlushFailureAndCancellationRequeueWrittenOpsAndPersistOnNextFlush() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val durable = InMemoryKvStorage()
        val staged = LinkedHashMap<Pair<String, String>, KvValue?>()
        var failFlushWithError = true
        var cancelNextFlush = false
        var flushAttempts = 0
        val errors = mutableListOf<String>()

        val flakyFlushStorage = object : KvStorageService {
            override fun loadAllSync(namespace: String): Map<String, KvValue> = durable.loadAllSync(namespace)
            override suspend fun loadAll(namespace: String): Map<String, KvValue> = durable.loadAll(namespace)
            override suspend fun set(namespace: String, key: String, value: KvValue) {
                staged[namespace to key] = value
            }
            override suspend fun remove(namespace: String, key: String) {
                staged[namespace to key] = null
            }
            override suspend fun flush(namespace: String?) {
                flushAttempts += 1
                if (failFlushWithError) {
                    // Simulate failed durable commit: staged buffer is lost on failure!
                    staged.clear()
                    throw java.io.IOException("simulated disk flush failure")
                }
                if (cancelNextFlush) {
                    staged.clear()
                    throw kotlinx.coroutines.CancellationException("simulated flush cancel")
                }
                for ((pair, v) in staged) {
                    if (v == null) durable.remove(pair.first, pair.second)
                    else durable.set(pair.first, pair.second, v)
                }
                staged.clear()
                durable.flush(namespace)
            }
        }

        val appScope = Scope.root("flush-failure-test", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = flakyFlushStorage,
            appScope = appScope,
            migrations = ClientConfigMigrations.standardV0ToV1(platform = "android"),
            ioDispatcher = dispatcher,
            onError = { _, ctx -> errors.add(ctx) },
        )
        config.hydrate()
        config.set(ClientConfigKeys.uiAppearance, "dark")
        config.set(ClientConfigKeys.chatDetail, "compact")
        config.flush()
        advanceUntilIdle()

        // First flush failed -> nothing committed durably yet, and drain loop did NOT spin infinitely!
        assertEquals(null, durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiAppearance.id))
        assertEquals(null, durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY))
        assertTrue(errors.any { it.contains("storage.flush") })
        val attemptsAfterError = flushAttempts
        assertTrue(attemptsAfterError <= 3, "hadFailures must stop infinite drain loop, saw $attemptsAfterError attempts")
        advanceUntilIdle()
        assertEquals(attemptsAfterError, flushAttempts, "hadFailures must prevent background drain from re-scheduling")

        // Overwrite uiAppearance with newer value before retry -> newer value must win on re-queue dedup.
        failFlushWithError = false
        cancelNextFlush = true
        config.set(ClientConfigKeys.uiAppearance, "light")
        var caughtCancel = false
        try {
            config.flush()
        } catch (_: kotlinx.coroutines.CancellationException) {
            caughtCancel = true
        }
        assertTrue(caughtCancel, "flush() cancellation must propagate after re-queueing ops")
        assertEquals(null, durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.chatDetail.id))

        // Next healthy flush persists BOTH the re-queued ops (keeping newer 'light') AND schema_version!
        cancelNextFlush = false
        config.flush()
        assertEquals(KvValue.StringValue("light"), durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.uiAppearance.id))
        assertEquals(KvValue.StringValue("compact"), durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, ClientConfigKeys.chatDetail.id))
        assertEquals(KvValue.Int64Value(1L), durable.rawValue(LocalConfigService.DEVICE_NAMESPACE, LocalConfigService.SCHEMA_VERSION_KEY))

        appScope.dispose()
    }
}
