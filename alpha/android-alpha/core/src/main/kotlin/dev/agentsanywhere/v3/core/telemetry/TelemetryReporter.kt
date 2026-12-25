/*
 * Product Improvement Program (anonymous telemetry & diagnostics) reporter for Android `:core`.
 *
 * Implements the cross-stack SSOT contract (`contracts/aa-v3/telemetry.json`) 1:1 in pure JVM Kotlin:
 * - Strict allowlists for event names, built-in agent IDs, error codes, features, and dimensions.
 * - Privacy by construction: uses an isolated anonymous OkHttpClient (`CookieJar.NO_COOKIES`) that
 *   NEVER attaches `Authorization`, `Cookie`, `user_id`, `device_id`, `device_name`, `hostname`,
 *   prompts, paths, titles, or custom agent names.
 * - Monthly UTC rotating 32-hex `anon_id` via pluggable [TelemetryStore].
 * - In-memory aggregation capped at 50 entries/batch and 10,000 count/event, with completely silent
 *   error swallowing on 404/422/5xx/offline/timeout so telemetry never blocks or crashes the UI.
 */
package dev.agentsanywhere.v3.core.telemetry

import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.SocketTimeoutException
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

const val TELEMETRY_SCHEMA_VERSION: Int = 1
const val TELEMETRY_ENDPOINT_PATH: String = "/telemetry/batch"
const val TELEMETRY_MAX_EVENTS_PER_BATCH: Int = 50
const val TELEMETRY_MAX_COUNT_PER_EVENT: Int = 10_000
const val TELEMETRY_DEFAULT_FLUSH_INTERVAL_MS: Long = 5L * 60L * 1000L
const val TELEMETRY_ACTIVE_DEDUP_WINDOW_MS: Long = 60L * 60L * 1000L
const val TELEMETRY_DEFAULT_TIMEOUT_MS: Long = 8_000L

const val TELEMETRY_PREF_ENABLED: String = "aa_telemetry_enabled"
const val TELEMETRY_PREF_ANON_ID: String = "aa_telemetry_anon_id"
const val TELEMETRY_PREF_ANON_MONTH: String = "aa_telemetry_anon_month"

val TELEMETRY_ANON_ID_REGEX: Regex = Regex("^[0-9a-f]{32}$")
private val SAFE_SHORT_VERSION_REGEX: Regex = Regex("^[A-Za-z0-9._+\\- ]{1,32}$")
private val WEBVIEW_MAJOR_LEADING_REGEX: Regex = Regex("^[Mm]?(\\d{1,4})(?:\\D.*)?$")
private val UTC_MONTH_FORMATTER: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM").withZone(ZoneOffset.UTC)
private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

val TELEMETRY_CHANNELS: Set<String> = setOf("release", "beta", "alpha")

val TELEMETRY_PLATFORMS: Set<String> = setOf(
    "macos",
    "linux",
    "windows",
    "web",
    "desktop",
    "ios",
    "android",
)

val TELEMETRY_FORM_FACTORS: Set<String> = setOf(
    "desktop",
    "phone",
    "tablet",
    "foldable",
    "server",
    "unknown",
)

val BUILTIN_AGENT_IDS: Set<String> = setOf(
    "claude",
    "codex",
    "codex-native",
    "antigravity",
    "antigravity-acp",
    "pi",
    "dsh",
    "workbuddy",
    "opencode",
    "gemini",
    "aider",
    "cline",
    "goose",
    "qwen",
    "kiro",
    "cursor",
    "amp",
    "factory",
    "junie",
)

const val FALLBACK_AGENT_ID: String = "custom"

val TELEMETRY_ERROR_CODES: Set<String> = setOf(
    "timeout",
    "offline",
    "network",
    "auth_expired",
    "permission_denied",
    "not_found",
    "already_running",
    "brew_conflict",
    "npm_failed",
    "rate_limited",
    "steer_no_active_turn",
    "e2e_handshake_failed",
    "webview_crash",
    "unhandled_exception",
    "cancelled",
    "unknown",
)

const val FALLBACK_ERROR_CODE: String = "unknown"

val TELEMETRY_LATENCY_BUCKETS: Set<String> = setOf("<300ms", "300ms-1s", "1-3s", ">3s")
val TELEMETRY_TURN_BUCKETS: Set<String> = setOf("1", "2-5", "6-20", "21+")

val TELEMETRY_FEATURES: Set<String> = setOf(
    "terminal",
    "files",
    "git_diff",
    "side_browser",
    "port_preview",
    "rewind",
    "fork",
    "steer",
    "export_context",
    "mentions",
    "voice_input",
    "attachments",
    "orches_local",
    "orches_cloud",
    "push_notifications",
    "live_activity",
    "lan_pairing",
    "device_share",
)

val TELEMETRY_CONNECTIONS: Set<String> = setOf("cloud", "lan", "lan_relay", "local")
val TELEMETRY_OUTCOMES: Set<String> = setOf("ok", "error")
val TELEMETRY_TRANSPORTS: Set<String> = setOf("native", "acp", "unknown")
val TELEMETRY_CLIENT_ERROR_MODULES: Set<String> = setOf(
    "webview",
    "ui",
    "mesh",
    "terminal",
    "storage",
    "push",
    "updater",
    "other",
)

val TELEMETRY_FORBIDDEN_FIELDS: Set<String> = setOf(
    "user_id",
    "email",
    "device_id",
    "device_name",
    "hostname",
    "session_id",
    "prompt",
    "message",
    "content",
    "title",
    "cwd",
    "path",
    "repo",
    "command",
    "api_key",
    "token",
    "ip",
)

private val AA_TELEMETRY_OPT_OUT_VALUES: Set<String> = setOf("0", "false", "off", "no")
private val DO_NOT_TRACK_OPT_OUT_VALUES: Set<String> = setOf("1", "true")

/** Normalizes an agent ID strictly against [BUILTIN_AGENT_IDS]; unknown/custom IDs collapse to `"custom"`. */
fun normalizeAgentId(raw: String?): String {
    val cleaned = raw?.trim()?.lowercase().orEmpty()
    if (cleaned.isEmpty()) return FALLBACK_AGENT_ID
    return if (cleaned in BUILTIN_AGENT_IDS) cleaned else FALLBACK_AGENT_ID
}

/** Normalizes an error code strictly against [TELEMETRY_ERROR_CODES]; arbitrary strings/paths collapse to `"unknown"`. */
fun normalizeErrorCode(raw: String?): String {
    val cleaned = raw?.trim()?.lowercase().orEmpty()
    if (cleaned.isEmpty()) return FALLBACK_ERROR_CODE
    return if (cleaned in TELEMETRY_ERROR_CODES) cleaned else FALLBACK_ERROR_CODE
}

/** Buckets latency milliseconds into the SSOT coarse ranges. */
fun bucketLatencyMs(ms: Long): String = when {
    ms < 300L -> "<300ms"
    ms < 1000L -> "300ms-1s"
    ms < 3000L -> "1-3s"
    else -> ">3s"
}

/** Buckets latency milliseconds into the SSOT coarse ranges (floating-point overload). */
fun bucketLatencyMs(ms: Double): String = when {
    !ms.isFinite() || ms < 300.0 -> "<300ms"
    ms < 1000.0 -> "300ms-1s"
    ms < 3000.0 -> "1-3s"
    else -> ">3s"
}

/** Buckets session turn counts into the SSOT coarse ranges. */
fun bucketTurnCount(turns: Int): String = when {
    turns <= 1 -> "1"
    turns <= 5 -> "2-5"
    turns <= 20 -> "6-20"
    else -> "21+"
}

/**
 * Returns `true` when anonymous telemetry is unconditionally disabled by standard environment variables:
 * - `AA_TELEMETRY` in `0 | false | off | no` (case-insensitive)
 * - `DO_NOT_TRACK` in `1 | true` (case-insensitive)
 */
fun isTelemetryDisabledByEnv(env: Map<String, String> = System.getenv()): Boolean {
    val aaVal = env["AA_TELEMETRY"]?.trim()?.lowercase()
    if (aaVal != null && aaVal in AA_TELEMETRY_OPT_OUT_VALUES) return true
    val dntVal = env["DO_NOT_TRACK"]?.trim()?.lowercase()
    if (dntVal != null && dntVal in DO_NOT_TRACK_OPT_OUT_VALUES) return true
    return false
}

/**
 * Parses the major Chromium milestone integer from an Android System WebView version string,
 * e.g. `"133.0.6943.137" -> 133`, `"144.0.7559.109" -> 144`, `"M139" -> 139`.
 * Returns `null` when unavailable or outside `1..9999`.
 */
fun parseWebViewMajorVersion(versionName: String?): Int? {
    val trimmed = versionName?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val match = WEBVIEW_MAJOR_LEADING_REGEX.matchEntire(trimmed) ?: return null
    val parsed = match.groupValues.getOrNull(1)?.toIntOrNull() ?: return null
    return parsed.takeIf { it in 1..9999 }
}

/** Sanitizes `app_version` / `os_version` to a short safe string (<= 32 chars) or `"unknown"`. */
fun sanitizeShortVersion(raw: String?): String {
    val cleaned = raw?.trim().orEmpty()
    if (cleaned.isEmpty() || cleaned.length > 32) return "unknown"
    return if (SAFE_SHORT_VERSION_REGEX.matches(cleaned)) cleaned else "unknown"
}

/** Formats an Android `Build.VERSION.RELEASE` string into coarse `"Android <major>"` without build fingerprints. */
fun formatAndroidOsVersion(release: String?): String {
    val cleaned = release?.trim().orEmpty()
    if (cleaned.isEmpty()) return "Android"
    val major = cleaned.substringBefore('.').trim()
    val candidate = if (major.isNotEmpty() && major.all { it.isDigit() }) "Android $major" else "Android $cleaned"
    return sanitizeShortVersion(candidate)
}

/** Normalizes a form factor string against [TELEMETRY_FORM_FACTORS], falling back to `"unknown"`. */
fun sanitizeFormFactor(raw: String?): String {
    val cleaned = raw?.trim()?.lowercase().orEmpty()
    return if (cleaned in TELEMETRY_FORM_FACTORS) cleaned else "unknown"
}

/**
 * Resolves the wire telemetry channel (`release` / `beta` / `alpha`) from [AppChannelConfig]
 * without hardcoding channel literals in caller code.
 */
fun resolveTelemetryChannel(
    channel: String? = AppChannelConfig.current.channel,
    appVersion: String? = null,
): String {
    val cleaned = channel?.trim()?.lowercase().orEmpty()
    if (cleaned == "alpha") return "alpha"
    if (cleaned == "beta") return "beta"
    if (cleaned == "release" || cleaned == "stable") {
        val ver = appVersion?.trim()?.lowercase().orEmpty()
        if (ver.contains("-beta")) return "beta"
        return "release"
    }
    return "release"
}

/**
 * Classifies an arbitrary caught runtime exception into one of [TELEMETRY_ERROR_CODES].
 * Never passes raw exception messages, file paths, or hostnames through to telemetry.
 */
fun classifyThrowableErrorCode(error: Throwable?): String {
    if (error == null) return FALLBACK_ERROR_CODE
    when (error) {
        is CancellationException -> return "cancelled"
        is PairingException -> return when (error.code) {
            PairingErrorCode.E2E_HANDSHAKE_FAILED,
            PairingErrorCode.E2E_NOT_PAIRED,
            PairingErrorCode.E2E_REQUIRED_LOCALLY,
            PairingErrorCode.DEVICE_PUB_MISMATCH,
            PairingErrorCode.PAIRING_REJECTED,
            PairingErrorCode.PAIRING_EXPIRED,
            PairingErrorCode.PAIRING_INVALIDATED,
            -> "e2e_handshake_failed"
            PairingErrorCode.TUNNEL_REVOKED -> "auth_expired"
            PairingErrorCode.PAIRING_RATE_LIMITED -> "rate_limited"
            PairingErrorCode.DEVICE_OFFLINE -> "offline"
            PairingErrorCode.PAIRING_IN_PROGRESS -> "already_running"
            PairingErrorCode.INVALID_PAIRING_CODE -> "unknown"
        }
        is ControlHttpException -> return when (error.statusCode) {
            401 -> "auth_expired"
            403 -> "permission_denied"
            404 -> "not_found"
            408, 504 -> "timeout"
            429 -> "rate_limited"
            else -> if (error.statusCode in 500..599) "network" else normalizeErrorCode(error.errorCode)
        }
        is DeadlineExceededException, is SocketTimeoutException -> return "timeout"
        is UnauthenticatedException -> return "auth_expired"
        is PermissionDeniedException -> return "permission_denied"
        is MethodNotFoundException -> return "not_found"
        is UnavailableException, is IOException -> return "network"
    }
    val msg = error.message?.lowercase().orEmpty()
    return when {
        msg.contains("e2e handshake") || msg.contains("noise") -> "e2e_handshake_failed"
        msg.contains("timed out") || msg.contains("timeout") -> "timeout"
        msg.contains("offline") -> "offline"
        msg.contains("rate limit") || msg.contains("429") -> "rate_limited"
        msg.contains("cancel") || msg.contains("abort") -> "cancelled"
        msg.contains("unauthenticated") || msg.contains("401") -> "auth_expired"
        msg.contains("permission denied") || msg.contains("403") -> "permission_denied"
        msg.contains("not found") || msg.contains("404") -> "not_found"
        msg.contains("network") || msg.contains("connect") || msg.contains("socket") -> "network"
        else -> FALLBACK_ERROR_CODE
    }
}

/** Minimal key-value persistence abstraction for telemetry opt-in state and monthly rotating `anon_id`. */
interface TelemetryStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun getBoolean(key: String, defaultValue: Boolean): Boolean
    fun putBoolean(key: String, value: Boolean)
}

/** Thread-safe in-memory [TelemetryStore] for pure JVM unit tests. */
class InMemoryTelemetryStore : TelemetryStore {
    private val strings = ConcurrentHashMap<String, String>()
    private val booleans = ConcurrentHashMap<String, Boolean>()

    override fun getString(key: String): String? = strings[key]

    override fun putString(key: String, value: String) {
        strings[key] = value
    }

    override fun getBoolean(key: String, defaultValue: Boolean): Boolean = booleans[key] ?: defaultValue

    override fun putBoolean(key: String, value: Boolean) {
        booleans[key] = value
    }
}

/**
 * Generates and persists a monthly UTC rotating 32-hex anonymous identifier (`^[0-9a-f]{32}$`).
 * Whenever the UTC `YYYY-MM` changes (or stored value is missing/corrupt), a fresh random ID is minted.
 */
class RotatingAnonIdProvider(
    private val store: TelemetryStore,
    private val random: SecureRandom = SecureRandom(),
) {
    @Synchronized
    fun getOrRotate(nowMs: Long = System.currentTimeMillis()): String {
        val currentMonth = utcMonthKey(nowMs)
        val storedMonth = store.getString(TELEMETRY_PREF_ANON_MONTH)
        val storedId = store.getString(TELEMETRY_PREF_ANON_ID)
        if (storedMonth == currentMonth && storedId != null && TELEMETRY_ANON_ID_REGEX.matches(storedId)) {
            return storedId
        }
        val fresh = generateHex32(random)
        store.putString(TELEMETRY_PREF_ANON_MONTH, currentMonth)
        store.putString(TELEMETRY_PREF_ANON_ID, fresh)
        return fresh
    }

    companion object {
        fun utcMonthKey(nowMs: Long): String =
            UTC_MONTH_FORMATTER.format(Instant.ofEpochMilli(nowMs))

        fun generateHex32(random: SecureRandom = SecureRandom()): String {
            val bytes = ByteArray(16)
            random.nextBytes(bytes)
            val chars = CharArray(32)
            val hex = "0123456789abcdef"
            for (i in bytes.indices) {
                val b = bytes[i].toInt() and 0xFF
                chars[i * 2] = hex[b ushr 4]
                chars[i * 2 + 1] = hex[b and 0x0F]
            }
            return String(chars)
        }
    }
}

@Serializable
data class TelemetryEventWire(
    val name: String,
    val count: Int,
    val dims: Map<String, String> = emptyMap(),
)

@Serializable
data class TelemetryBatchPayload(
    @SerialName("schema_version") val schemaVersion: Int = TELEMETRY_SCHEMA_VERSION,
    @SerialName("anon_id") val anonId: String,
    val channel: String,
    val platform: String = "android",
    @SerialName("app_version") val appVersion: String,
    @SerialName("os_version") val osVersion: String,
    @SerialName("webview_major") val webviewMajor: Int? = null,
    @SerialName("form_factor") val formFactor: String = "unknown",
    val events: List<TelemetryEventWire>,
)

/**
 * Anonymous, privacy-preserving batching telemetry reporter.
 *
 * All public recording methods are lock-light, non-blocking, and safe to call from any thread.
 * Network flushes run strictly on [ioDispatcher] with an isolated [OkHttpClient] carrying zero
 * authentication or cookies, and silently swallow every failure.
 */
class TelemetryReporter(
    private val isEnabledProvider: () -> Boolean,
    private val serverUrlProvider: () -> String?,
    private val anonIdProvider: (Long) -> String,
    private val channelProvider: () -> String = { resolveTelemetryChannel(AppChannelConfig.current.channel) },
    private val platform: String = "android",
    private val appVersionProvider: () -> String = { "unknown" },
    private val osVersionProvider: () -> String = { "unknown" },
    private val webviewMajorProvider: () -> Int? = { null },
    private val formFactorProvider: () -> String = { "unknown" },
    private val envProvider: () -> Map<String, String> = { System.getenv() },
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val flushIntervalMs: Long = TELEMETRY_DEFAULT_FLUSH_INTERVAL_MS,
    private val activeDedupWindowMs: Long = TELEMETRY_ACTIVE_DEDUP_WINDOW_MS,
    private val httpClient: OkHttpClient = createAnonymousOkHttpClient(),
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val onDrop: ((String) -> Unit)? = null,
) {
    private data class MutableBucket(
        val name: String,
        val dims: Map<String, String>,
        var count: Int,
    )

    private val bufferLock = Any()
    private val buffer = LinkedHashMap<String, MutableBucket>()
    private val flushMutex = Mutex()
    private val lastActiveRecordedAtMs = AtomicLong(Long.MIN_VALUE)
    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)

    @Volatile private var periodicJob: Job? = null
    @Volatile private var stopped: Boolean = false

    /** Returns `true` only when neither environment opt-out nor user preference disables telemetry. */
    fun isEffectivelyEnabled(): Boolean {
        if (isTelemetryDisabledByEnv(runCatching { envProvider() }.getOrElse { emptyMap() })) {
            return false
        }
        return runCatching { isEnabledProvider() }.getOrDefault(false)
    }

    /** Current number of distinct aggregated event buckets queued in memory. */
    val bufferedCount: Int
        get() = synchronized(bufferLock) { buffer.size }

    /** Clears all queued in-memory telemetry buckets (e.g. immediately when user disables telemetry). */
    fun clearBuffer() {
        synchronized(bufferLock) {
            buffer.clear()
        }
    }

    /** Starts periodic background flushing if [flushIntervalMs] > 0. Safe to call multiple times. */
    fun start() {
        if (stopped || flushIntervalMs <= 0L) return
        if (periodicJob?.isActive == true) return
        periodicJob = scope.launch {
            while (isActive && !stopped) {
                delay(flushIntervalMs)
                if (stopped) break
                flushNow()
            }
        }
    }

    /** Stops periodic flushing. */
    fun stop() {
        stopped = true
        periodicJob?.cancel()
        periodicJob = null
    }

    /** Records a deduped `client.active` heartbeat (at most once per [activeDedupWindowMs] unless [force]). */
    fun recordClientActive(force: Boolean = false) {
        if (!isEffectivelyEnabled()) {
            clearBuffer()
            return
        }
        val now = nowMs()
        if (!force && activeDedupWindowMs > 0L) {
            val prev = lastActiveRecordedAtMs.get()
            if (prev != Long.MIN_VALUE && (now - prev) in 0 until activeDedupWindowMs) {
                return
            }
        }
        lastActiveRecordedAtMs.set(now)
        enqueue("client.active", emptyMap(), 1)
    }

    /** Records an allowlisted `feature.used` event; unknown feature strings are silently dropped. */
    fun recordFeatureUsed(feature: String) {
        val cleaned = feature.trim().lowercase()
        if (cleaned !in TELEMETRY_FEATURES) return
        enqueue("feature.used", mapOf("feature" to cleaned), 1)
    }

    /** Records a `connection.result` event (`cloud` / `lan` / `lan_relay` / `local`) with coarse latency bucket. */
    fun recordConnectionResult(
        connection: String,
        outcome: String,
        latencyMs: Long? = null,
        errorCode: String? = null,
    ) {
        val cleanConn = connection.trim().lowercase()
        val cleanOutcome = outcome.trim().lowercase()
        if (cleanConn !in TELEMETRY_CONNECTIONS || cleanOutcome !in TELEMETRY_OUTCOMES) return
        val dims = linkedMapOf(
            "connection" to cleanConn,
            "outcome" to cleanOutcome,
        )
        if (latencyMs != null && latencyMs >= 0L) {
            dims["latency_bucket"] = bucketLatencyMs(latencyMs)
        }
        if (cleanOutcome == "error") {
            dims["error_code"] = normalizeErrorCode(errorCode)
        }
        enqueue("connection.result", dims, 1)
    }

    /** Records a categorized `client.error` event; unknown module maps to `"other"` and unknown code to `"unknown"`. */
    fun recordClientError(module: String, errorCode: String? = null) {
        val cleanModule = module.trim().lowercase().let {
            if (it in TELEMETRY_CLIENT_ERROR_MODULES) it else "other"
        }
        enqueue(
            "client.error",
            mapOf(
                "module" to cleanModule,
                "error_code" to normalizeErrorCode(errorCode),
            ),
            1,
        )
    }

    /** Records an `agent.session_created` event with built-in/custom agent normalization. */
    fun recordSessionCreated(
        agentId: String?,
        transport: String? = null,
        connection: String? = null,
    ) {
        val dims = linkedMapOf("agent_id" to normalizeAgentId(agentId))
        val cleanTransport = transport?.trim()?.lowercase()
        if (cleanTransport != null) {
            dims["transport"] = if (cleanTransport in TELEMETRY_TRANSPORTS) cleanTransport else "unknown"
        }
        val cleanConn = connection?.trim()?.lowercase()
        if (cleanConn != null && cleanConn in TELEMETRY_CONNECTIONS) {
            dims["connection"] = cleanConn
        }
        enqueue("agent.session_created", dims, 1)
    }

    /** Records an `agent.turn_sent` event with built-in/custom agent normalization and turn bucket. */
    fun recordTurnSent(
        agentId: String?,
        connection: String? = null,
        turnCount: Int,
    ) {
        val dims = linkedMapOf(
            "agent_id" to normalizeAgentId(agentId),
            "turn_bucket" to bucketTurnCount(turnCount),
        )
        val cleanConn = connection?.trim()?.lowercase()
        if (cleanConn != null && cleanConn in TELEMETRY_CONNECTIONS) {
            dims["connection"] = cleanConn
        }
        enqueue("agent.turn_sent", dims, 1)
    }

    /** Triggers a non-blocking flush on the internal IO scope. */
    fun flushAsync() {
        scope.launch {
            flushNow()
        }
    }

    /**
     * Flushes all buffered events in a single anonymous POST to `${serverUrl}/telemetry/batch`.
     * Never throws; silently returns `false` on opt-out, unconfigured server URL, 404/422/5xx, or offline.
     */
    suspend fun flushNow(): Boolean = flushMutex.withLock {
        if (!isEffectivelyEnabled()) {
            clearBuffer()
            return@withLock false
        }

        val endpoint = normalizeEndpointUrl(runCatching { serverUrlProvider() }.getOrNull())
        if (endpoint == null) {
            clearBuffer()
            onDrop?.invoke("no_server_url")
            return@withLock false
        }

        val snapshot: List<TelemetryEventWire> = synchronized(bufferLock) {
            if (buffer.isEmpty()) return@withLock false
            val items = buffer.values
                .take(TELEMETRY_MAX_EVENTS_PER_BATCH)
                .map { bucket ->
                    TelemetryEventWire(
                        name = bucket.name,
                        count = bucket.count.coerceIn(1, TELEMETRY_MAX_COUNT_PER_EVENT),
                        dims = bucket.dims,
                    )
                }
            buffer.clear()
            items
        }
        if (snapshot.isEmpty()) return@withLock false

        val anonId = runCatching { anonIdProvider(nowMs()) }.getOrNull()
        if (anonId == null || !TELEMETRY_ANON_ID_REGEX.matches(anonId)) {
            onDrop?.invoke("invalid_anon_id")
            return@withLock false
        }

        val resolvedAppVersion = sanitizeShortVersion(runCatching { appVersionProvider() }.getOrNull())
        val resolvedChannel = runCatching { channelProvider() }.getOrNull()
            ?.trim()?.lowercase()?.takeIf { it in TELEMETRY_CHANNELS }
            ?: resolveTelemetryChannel(AppChannelConfig.current.channel, resolvedAppVersion)
        val resolvedPlatform = platform.trim().lowercase().takeIf { it in TELEMETRY_PLATFORMS } ?: "android"
        val resolvedOsVersion = sanitizeShortVersion(runCatching { osVersionProvider() }.getOrNull())
        val resolvedWebViewMajor = runCatching { webviewMajorProvider() }.getOrNull()?.takeIf { it in 1..9999 }
        val resolvedFormFactor = sanitizeFormFactor(runCatching { formFactorProvider() }.getOrNull())

        val payload = TelemetryBatchPayload(
            schemaVersion = TELEMETRY_SCHEMA_VERSION,
            anonId = anonId,
            channel = resolvedChannel,
            platform = resolvedPlatform,
            appVersion = resolvedAppVersion,
            osVersion = resolvedOsVersion,
            webviewMajor = resolvedWebViewMajor,
            formFactor = resolvedFormFactor,
            events = snapshot,
        )

        val bodyJson = runCatching {
            AAJsonExplicitNulls.encodeToString(TelemetryBatchPayload.serializer(), payload)
        }.getOrNull() ?: run {
            onDrop?.invoke("encode_failed")
            return@withLock false
        }

        return@withLock try {
            withContext(ioDispatcher) {
                val request = Request.Builder()
                    .url(endpoint)
                    .header("Accept", "application/json")
                    .post(bodyJson.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
                httpClient.newCall(request).execute().use { response ->
                    val ok = response.isSuccessful
                    if (!ok) {
                        onDrop?.invoke("http_${response.code}")
                    }
                    ok
                }
            }
        } catch (err: CancellationException) {
            throw err
        } catch (_: Throwable) {
            onDrop?.invoke("network_error")
            false
        }
    }

    private fun enqueue(name: String, rawDims: Map<String, String>, delta: Int) {
        if (!isEffectivelyEnabled()) {
            clearBuffer()
            return
        }
        val safeDelta = delta.coerceAtLeast(1)
        val sortedDims = LinkedHashMap<String, String>(rawDims.size)
        for (key in rawDims.keys.sorted()) {
            if (key in TELEMETRY_FORBIDDEN_FIELDS) continue
            rawDims[key]?.let { sortedDims[key] = it }
        }
        val dimKey = sortedDims.entries.joinToString("&") { (k, v) -> "$k=$v" }
        val mapKey = "$name\u0000$dimKey"
        synchronized(bufferLock) {
            val existing = buffer[mapKey]
            if (existing != null) {
                existing.count = (existing.count + safeDelta).coerceAtMost(TELEMETRY_MAX_COUNT_PER_EVENT)
                return
            }
            if (buffer.size >= TELEMETRY_MAX_EVENTS_PER_BATCH) {
                onDrop?.invoke("batch_cap_reached")
                return
            }
            buffer[mapKey] = MutableBucket(
                name = name,
                dims = sortedDims,
                count = safeDelta.coerceAtMost(TELEMETRY_MAX_COUNT_PER_EVENT),
            )
        }
    }

    companion object {
        fun normalizeEndpointUrl(serverUrl: String?): String? {
            val trimmed = serverUrl?.trim()?.trimEnd('/') ?: return null
            if (trimmed.isEmpty()) return null
            val lower = trimmed.lowercase()
            if (!lower.startsWith("https://") && !lower.startsWith("http://")) return null
            return "$trimmed$TELEMETRY_ENDPOINT_PATH"
        }

        /** Dedicated anonymous OkHttpClient: zero cookies, zero auth interceptors, short timeouts. */
        fun createAnonymousOkHttpClient(timeoutMs: Long = TELEMETRY_DEFAULT_TIMEOUT_MS): OkHttpClient {
            val safeTimeout = timeoutMs.coerceAtLeast(500L)
            return OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .connectTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .readTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .writeTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .callTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .retryOnConnectionFailure(false)
                .build()
        }
    }
}
