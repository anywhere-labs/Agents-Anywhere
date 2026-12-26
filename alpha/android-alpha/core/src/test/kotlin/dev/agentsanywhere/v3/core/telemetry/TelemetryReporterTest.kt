package dev.agentsanywhere.v3.core.telemetry

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfoDeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceSettings
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.MockHttpService
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import java.io.File
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TelemetryReporterTest {

    @AfterTest
    fun tearDown() {
        AppChannelConfig.resetToStable()
    }

    @Serializable
    private data class TelemetryContractFile(
        val version: Int,
        @SerialName("endpoint_path") val endpointPath: String,
        @SerialName("batch_request_fields") val batchRequestFields: List<String>,
        @SerialName("event_item_fields") val eventItemFields: List<String>,
        @SerialName("default_enabled") val defaultEnabled: Boolean,
        @SerialName("max_events_per_batch") val maxEventsPerBatch: Int,
        @SerialName("max_count_per_event") val maxCountPerEvent: Int,
        @SerialName("anon_id_rotation") val anonIdRotation: String,
        @SerialName("anon_id_pattern") val anonIdPattern: String,
        val channels: List<String>,
        val platforms: List<String>,
        @SerialName("form_factors") val formFactors: List<String>,
        @SerialName("builtin_agent_ids") val builtinAgentIds: List<String>,
        @SerialName("fallback_agent_id") val fallbackAgentId: String,
        @SerialName("error_codes") val errorCodes: List<String>,
        @SerialName("fallback_error_code") val fallbackErrorCode: String,
        @SerialName("latency_buckets") val latencyBuckets: List<String>,
        @SerialName("turn_buckets") val turnBuckets: List<String>,
        @SerialName("forbidden_fields") val forbiddenFields: List<String>,
        val vectors: TelemetryVectors,
    )

    @Serializable
    private data class TelemetryVectors(
        @SerialName("agent_id_normalization") val agentIdNormalization: List<StringVector>,
        @SerialName("error_code_normalization") val errorCodeNormalization: List<StringVector>,
        @SerialName("latency_buckets") val latencyBuckets: List<LatencyVector>,
        @SerialName("turn_buckets") val turnBuckets: List<TurnVector>,
        @SerialName("env_opt_out") val envOptOut: List<EnvOptOutVector>,
    )

    @Serializable
    private data class StringVector(val input: String, val expected: String)

    @Serializable
    private data class LatencyVector(val ms: Long, val expected: String)

    @Serializable
    private data class TurnVector(val turns: Int, val expected: String)

    @Serializable
    private data class EnvOptOutVector(
        val env: Map<String, String>,
        @SerialName("expected_disabled") val expectedDisabled: Boolean,
    )

    private fun loadContract(): TelemetryContractFile {
        val contractsDir = File(System.getProperty("aa.contracts"))
        val file = File(contractsDir, "telemetry.json")
        assertTrue(file.exists(), "Expected SSOT telemetry contract at ${file.absolutePath}")
        return AAJson.decodeFromString<TelemetryContractFile>(file.readText())
    }

    @Test
    fun ssotAllowlistsAndDeterministicVectorsMatchTelemetryJson1To1() {
        val contract = loadContract()
        assertEquals(TELEMETRY_SCHEMA_VERSION, contract.version)
        assertEquals(TELEMETRY_ENDPOINT_PATH, contract.endpointPath)
        assertEquals(TELEMETRY_MAX_EVENTS_PER_BATCH, contract.maxEventsPerBatch)
        assertEquals(TELEMETRY_MAX_COUNT_PER_EVENT, contract.maxCountPerEvent)
        assertEquals("monthly_utc", contract.anonIdRotation)
        assertEquals(contract.channels.toSet(), TELEMETRY_CHANNELS)
        assertEquals(contract.platforms.toSet(), TELEMETRY_PLATFORMS)
        assertEquals(contract.formFactors.toSet(), TELEMETRY_FORM_FACTORS)
        assertEquals(contract.builtinAgentIds.toSet(), BUILTIN_AGENT_IDS)
        assertEquals(contract.fallbackAgentId, FALLBACK_AGENT_ID)
        assertEquals(contract.errorCodes.toSet(), TELEMETRY_ERROR_CODES)
        assertEquals(contract.fallbackErrorCode, FALLBACK_ERROR_CODE)
        assertEquals(contract.latencyBuckets.toSet(), TELEMETRY_LATENCY_BUCKETS)
        assertEquals(contract.turnBuckets.toSet(), TELEMETRY_TURN_BUCKETS)
        assertEquals(contract.forbiddenFields.toSet(), TELEMETRY_FORBIDDEN_FIELDS)

        for (v in contract.vectors.agentIdNormalization) {
            assertEquals(v.expected, normalizeAgentId(v.input), "agent_id vector '${v.input}'")
        }
        assertEquals("custom", normalizeAgentId(null))

        for (v in contract.vectors.errorCodeNormalization) {
            assertEquals(v.expected, normalizeErrorCode(v.input), "error_code vector '${v.input}'")
        }
        assertEquals("unknown", normalizeErrorCode(null))

        for (v in contract.vectors.latencyBuckets) {
            assertEquals(v.expected, bucketLatencyMs(v.ms), "latency vector ${v.ms}ms")
        }

        for (v in contract.vectors.turnBuckets) {
            assertEquals(v.expected, bucketTurnCount(v.turns), "turn bucket vector ${v.turns}")
        }

        for (v in contract.vectors.envOptOut) {
            assertEquals(v.expectedDisabled, isTelemetryDisabledByEnv(v.env), "env vector ${v.env}")
        }
    }

    @Test
    fun webViewMajorVersionAndAndroidOsVersionParsing() {
        assertEquals(133, parseWebViewMajorVersion("133.0.6943.137"))
        assertEquals(144, parseWebViewMajorVersion("144.0.7559.109"))
        assertEquals(139, parseWebViewMajorVersion("M139"))
        assertEquals(145, parseWebViewMajorVersion("  m145  "))
        assertNull(parseWebViewMajorVersion(null))
        assertNull(parseWebViewMajorVersion(""))
        assertNull(parseWebViewMajorVersion("   "))
        assertNull(parseWebViewMajorVersion("0.1.2"))
        assertNull(parseWebViewMajorVersion("-10.0"))
        assertNull(parseWebViewMajorVersion("not-a-version"))
        assertNull(parseWebViewMajorVersion("10000.0.0"))

        assertEquals("Android 15", formatAndroidOsVersion("15"))
        assertEquals("Android 14", formatAndroidOsVersion("14.0.1"))
        assertEquals("Android", formatAndroidOsVersion(null))
        assertEquals("Android", formatAndroidOsVersion("   "))
    }

    @Test
    fun monthlyUtcAnonIdRotatesAcrossMonthBoundaryAndRecoversFromCorruption() {
        val store = InMemoryTelemetryStore()
        val provider = RotatingAnonIdProvider(store)

        val decStart = Instant.parse("2026-12-01T00:00:00Z").toEpochMilli()
        val decEnd = Instant.parse("2026-12-31T23:59:59Z").toEpochMilli()
        val janStart = Instant.parse("2027-01-01T00:00:00Z").toEpochMilli()

        val id1 = provider.getOrRotate(decStart)
        val id2 = provider.getOrRotate(decEnd)
        assertTrue(TELEMETRY_ANON_ID_REGEX.matches(id1), "anon_id must match 32 lowercase hex")
        assertEquals(id1, id2, "anon_id must stay stable within the same UTC month")

        val id3 = provider.getOrRotate(janStart)
        assertTrue(TELEMETRY_ANON_ID_REGEX.matches(id3))
        assertNotEquals(id1, id3, "anon_id must rotate when UTC month advances")

        // Corrupted stored value must regenerate safely
        store.putString(TELEMETRY_PREF_ANON_ID, "INVALID-NOT-HEX")
        val id4 = provider.getOrRotate(janStart)
        assertTrue(TELEMETRY_ANON_ID_REGEX.matches(id4))
        assertNotEquals("INVALID-NOT-HEX", id4)
    }

    @Test
    fun flushesCanonicalWirePayloadWithoutAuthHeadersOrForbiddenFields() = runTest {
        val contract = loadContract()
        val mockHttp = MockHttpService()
        mockHttp.enqueueJson(
            status = 200,
            json = """{"ok":true,"accepted":4,"dropped":0,"bucket_date":"2026-12-19"}""",
        )
        AppChannelConfig.configure(channel = "release")
        val store = InMemoryTelemetryStore()
        val anonIds = RotatingAnonIdProvider(store)
        val baseUrl = "https://telemetry.example.test/api/control"
        val fakeClock = FakeClockService(initialNowMs = Instant.parse("2026-12-19T12:00:00Z").toEpochMilli())

        val reporter = TelemetryReporter(
            isEnabledProvider = { true },
            serverUrlProvider = { baseUrl },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("telemetry-test"),
            channelProvider = { resolveTelemetryChannel(AppChannelConfig.current.channel, "3.0.0") },
            platform = "android",
            appVersionProvider = { "3.0.0" },
            osVersionProvider = { "Android 15" },
            webviewMajorProvider = { parseWebViewMajorVersion("144.0.7559.109") },
            formFactorProvider = { "phone" },
            envProvider = { emptyMap() },
            flushIntervalMs = 0L,
        )

        // Deduped client.active: second call within dedup window must not increment
        reporter.recordClientActive()
        reporter.recordClientActive()
        // Aggregated feature.used
        reporter.recordFeatureUsed("terminal")
        reporter.recordFeatureUsed("terminal")
        reporter.recordFeatureUsed("not_in_allowlist") // dropped
        // Connection result with latency bucket + error_code
        reporter.recordConnectionResult(
            connection = "lan",
            outcome = "ok",
            latencyMs = 120L,
        )
        // Client error with arbitrary path collapsed to unknown
        reporter.recordClientError(
            module = "webview",
            errorCode = "webview_crash",
        )
        reporter.recordClientError(
            module = "unknown_mod",
            errorCode = "/Users/alice/secret/repo failed",
        )

        assertEquals(5, reporter.bufferedCount)
        val ok = reporter.flushNow()
        assertTrue(ok)
        assertEquals(0, reporter.bufferedCount)

        assertEquals(1, mockHttp.recordedRequests.size)
        val recorded = mockHttp.recordedRequests.first()
        assertEquals("POST", recorded.method)
        assertEquals("$baseUrl/telemetry/batch", recorded.url)
        assertNull(recorded.header("Authorization"), "Telemetry MUST NEVER send Authorization header")
        assertNull(recorded.header("Cookie"), "Telemetry MUST NEVER send Cookie header")

        val rawBody = recorded.body?.toString(Charsets.UTF_8).orEmpty()
        val json = AAJson.parseToJsonElement(rawBody).jsonObject

        // Exact top-level wire keys matching SSOT contract
        assertEquals(contract.batchRequestFields.toSet(), json.keys)
        assertEquals(1, json["schema_version"]?.jsonPrimitive?.int)
        val anonId = json["anon_id"]?.jsonPrimitive?.content.orEmpty()
        assertTrue(TELEMETRY_ANON_ID_REGEX.matches(anonId))
        assertEquals("release", json["channel"]?.jsonPrimitive?.content)
        assertEquals("android", json["platform"]?.jsonPrimitive?.content)
        assertEquals("3.0.0", json["app_version"]?.jsonPrimitive?.content)
        assertEquals("Android 15", json["os_version"]?.jsonPrimitive?.content)
        assertEquals(144, json["webview_major"]?.jsonPrimitive?.int)
        assertEquals("phone", json["form_factor"]?.jsonPrimitive?.content)

        // Recursive check: ZERO forbidden fields anywhere in payload
        assertNoForbiddenKeys(json, contract.forbiddenFields.toSet())

        val events = json["events"]!!.jsonArray
        assertEquals(5, events.size)
        for (el in events) {
            assertEquals(contract.eventItemFields.toSet(), el.jsonObject.keys)
        }

        val byNameAndDims = events.associate { el ->
            val obj = el.jsonObject
            val name = obj["name"]!!.jsonPrimitive.content
            val dims = obj["dims"]!!.jsonObject.mapValues { (_, v) -> v.jsonPrimitive.content }
            (name to dims) to obj["count"]!!.jsonPrimitive.int
        }
        assertEquals(1, byNameAndDims["client.active" to emptyMap()])
        assertEquals(2, byNameAndDims["feature.used" to mapOf("feature" to "terminal")])
        assertEquals(
            1,
            byNameAndDims["connection.result" to mapOf("connection" to "lan", "latency_bucket" to "<300ms", "outcome" to "ok")],
        )
        assertEquals(
            1,
            byNameAndDims["client.error" to mapOf("error_code" to "webview_crash", "module" to "webview")],
        )
        assertEquals(
            1,
            byNameAndDims["client.error" to mapOf("error_code" to "unknown", "module" to "other")],
        )

        // Advancing clock past dedup window records a fresh client.active
        fakeClock.advanceBy(TELEMETRY_ACTIVE_DEDUP_WINDOW_MS + 1_000L)
        reporter.recordClientActive()
        assertEquals(1, reporter.bufferedCount)
    }

    @Test
    fun channelResolutionFollowsAppChannelConfigAndWebViewNullEmitsExplicitNull() = runTest {
        val mockHttp = MockHttpService()
        mockHttp.enqueueJson(status = 200, json = """{"ok":true,"accepted":1,"dropped":0,"bucket_date":"2026-12-19"}""")
        AppChannelConfig.configure(channel = AppChannelConfig.ALPHA_CHANNEL)
        val store = InMemoryTelemetryStore()
        val anonIds = RotatingAnonIdProvider(store)
        val baseUrl = "https://alpha.example.test/api/control"
        val fakeClock = FakeClockService(initialNowMs = Instant.parse("2026-12-19T12:00:00Z").toEpochMilli())

        val reporter = TelemetryReporter(
            isEnabledProvider = { true },
            serverUrlProvider = { baseUrl },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = dev.agentsanywhere.v3.core.scope.Scope.root("telemetry-channel-test"),
            channelProvider = { resolveTelemetryChannel(AppChannelConfig.current.channel, "3.0.0-beta.11") },
            appVersionProvider = { "3.0.0-beta.11" },
            osVersionProvider = { "Android 16" },
            webviewMajorProvider = { null },
            formFactorProvider = { "foldable" },
            envProvider = { emptyMap() },
            flushIntervalMs = 0L,
        )
        reporter.recordClientActive()
        assertTrue(reporter.flushNow())

        val body = assertNotNull(mockHttp.recordedRequests.firstOrNull()?.body?.toString(Charsets.UTF_8))
        val obj = AAJson.parseToJsonElement(body).jsonObject
        assertEquals(AppChannelConfig.ALPHA_CHANNEL, obj["channel"]?.jsonPrimitive?.content)
        assertEquals("foldable", obj["form_factor"]?.jsonPrimitive?.content)
        assertTrue(obj["webview_major"] is JsonNull, "webview_major should be emitted as explicit JSON null")
    }

    @Test
    fun respectsOptOutBatchCapAndSwallowsServerErrorsSilently() = runTest {
        val mockHttp = MockHttpService()
        mockHttp.enqueue(HttpResponse(status = 404, body = "not found".toByteArray()))
        mockHttp.enqueue(HttpResponse(status = 422, body = "unprocessable".toByteArray()))
        mockHttp.enqueue(HttpResponse(status = 500, body = "internal error".toByteArray()))
        val baseUrl = "https://telemetry.example.test/api/control"
        val store = InMemoryTelemetryStore()
        val anonIds = RotatingAnonIdProvider(store)
        val fakeClock = FakeClockService(initialNowMs = Instant.parse("2026-12-19T12:00:00Z").toEpochMilli())

        val telemetryScope = dev.agentsanywhere.v3.core.scope.Scope.root("telemetry-optout-test")
        // 1. User opt-out sends ZERO requests
        var enabled = false
        val optedOut = TelemetryReporter(
            isEnabledProvider = { enabled },
            serverUrlProvider = { baseUrl },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = telemetryScope,
            envProvider = { emptyMap() },
            flushIntervalMs = 0L,
        )
        optedOut.recordFeatureUsed("terminal")
        assertEquals(0, optedOut.bufferedCount)
        assertFalse(optedOut.flushNow())
        assertEquals(0, mockHttp.recordedRequests.size)

        // 2. Env opt-out sends ZERO requests even when user toggle is enabled
        val envOptedOut = TelemetryReporter(
            isEnabledProvider = { true },
            serverUrlProvider = { baseUrl },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = telemetryScope,
            envProvider = { mapOf("DO_NOT_TRACK" to "1") },
            flushIntervalMs = 0L,
        )
        envOptedOut.recordFeatureUsed("files")
        assertEquals(0, envOptedOut.bufferedCount)
        assertFalse(envOptedOut.flushNow())
        assertEquals(0, mockHttp.recordedRequests.size)

        // 3. Batch cap at 50 distinct buckets
        enabled = true
        val capped = TelemetryReporter(
            isEnabledProvider = { enabled },
            serverUrlProvider = { baseUrl },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = telemetryScope,
            envProvider = { emptyMap() },
            flushIntervalMs = 0L,
        )
        for (mod in TELEMETRY_CLIENT_ERROR_MODULES) {
            for (code in TELEMETRY_ERROR_CODES) {
                capped.recordClientError(mod, code)
            }
        }
        assertEquals(TELEMETRY_MAX_EVENTS_PER_BATCH, capped.bufferedCount)

        // 4. Silent error swallowing on 404, 422, 500
        assertFalse(capped.flushNow()) // 404
        capped.recordFeatureUsed("files")
        assertFalse(capped.flushNow()) // 422
        capped.recordFeatureUsed("terminal")
        assertFalse(capped.flushNow()) // 500
        assertEquals(3, mockHttp.recordedRequests.size)

        // 5. Network failure is swallowed silently without throwing
        val offlineHttp = MockHttpService { throw java.io.IOException("network unreachable") }
        val offlineReporter = TelemetryReporter(
            isEnabledProvider = { true },
            serverUrlProvider = { "https://offline.example.test/api/control" },
            anonIdProvider = { "a".repeat(32) },
            httpService = offlineHttp,
            clock = fakeClock,
            ownerScope = telemetryScope,
            envProvider = { emptyMap() },
            flushIntervalMs = 0L,
        )
        offlineReporter.recordFeatureUsed("terminal")
        assertFalse(offlineReporter.flushNow())
        assertEquals(0, offlineReporter.bufferedCount)
    }

    @Test
    fun legacyDeviceSettingsJsonWithoutTelemetryFieldsDecodesCleanly() {
        val legacySettingsJson = """
            {
              "idle_sleep_seconds": 1800,
              "sort_mode": "recent",
              "default_cwd": "/workspace",
              "device_name": "Mac Studio",
              "device_color": "blue",
              "future_unknown_field": "ignored"
            }
        """.trimIndent()
        val decodedSettings = AAJson.decodeFromString<DeviceSettings>(legacySettingsJson)
        assertEquals("Mac Studio", decodedSettings.deviceName)
        assertNull(decodedSettings.telemetryEnabled)
        assertNull(decodedSettings.telemetryEnvDisabled)

        val legacyInfoJson = """
            {
              "device_id": "dev-legacy",
              "device_name": "Mac Studio",
              "device_color": "blue",
              "platform": "darwin",
              "arch": "arm64",
              "hostname": "mac-studio.local",
              "os_release": "24.3.0",
              "node_version": "v22.12.0",
              "uptime_seconds": 420,
              "max_rpc_file_bytes": 10485760,
              "connector_version": "3.0.0-beta.10",
              "mode": "normal",
              "allow_mcp": true,
              "scratch_root": "/tmp/aa",
              "settings": {
                "idle_sleep_seconds": 1800,
                "sort_mode": "recent",
                "default_cwd": "/workspace",
                "device_name": "Mac Studio",
                "device_color": "blue"
              }
            }
        """.trimIndent()
        val decodedInfo = AAJson.decodeFromString<DeviceInfo>(legacyInfoJson)
        assertNull(decodedInfo.settings.telemetryEnabled)
        assertNull(decodedInfo.settings.telemetryEnvDisabled)

        val cached = CachedDeviceInfoState().patchFromDeviceInfo(decodedInfo)
        assertNull(cached.settings?.telemetryEnabled)
        assertNull(cached.settings?.telemetryEnvDisabled)

        // New payload with telemetry fields also decodes and patches cleanly
        val modernSettings = AAJson.decodeFromString<DeviceInfoDeviceSettings>(
            """
            {
              "idle_sleep_seconds": null,
              "sort_mode": "recent",
              "default_cwd": null,
              "device_name": "Workstation",
              "device_color": null,
              "telemetry_enabled": false,
              "telemetry_env_disabled": true
            }
            """.trimIndent(),
        )
        assertEquals(false, modernSettings.telemetryEnabled)
        assertEquals(true, modernSettings.telemetryEnvDisabled)

        val patched = cached.patchTelemetry(telemetryEnabled = false, telemetryEnvDisabled = true)
        assertEquals(false, patched.settings?.telemetryEnabled)
        assertEquals(true, patched.settings?.telemetryEnvDisabled)
    }

    private fun assertNoForbiddenKeys(element: JsonElement, forbidden: Set<String>) {
        when (element) {
            is JsonObject -> {
                for ((key, value) in element) {
                    assertFalse(key in forbidden, "Forbidden telemetry field leaked into payload: '$key'")
                    assertNoForbiddenKeys(value, forbidden)
                }
            }
            is JsonArray -> {
                for (item in element) {
                    assertNoForbiddenKeys(item, forbidden)
                }
            }
            else -> Unit
        }
    }
}
