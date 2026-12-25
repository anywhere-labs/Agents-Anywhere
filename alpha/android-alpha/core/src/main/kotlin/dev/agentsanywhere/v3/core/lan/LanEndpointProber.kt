package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.security.Base64Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

data class LanProbeOptions(
    val lastGoodEndpoint: String? = null,
    val pinnedEndpoint: String? = null,
    val expectedDeviceId: String? = null,
    val expectedE2ePublicKey: String? = null,
    val timeoutMs: Long = LanConstants.DEFAULT_PROBE_TIMEOUT_MS,
    val staggerMs: Long = LanConstants.HAPPY_EYEBALLS_STAGGER_MS,
    val maxParallel: Int = LanConstants.MAX_PARALLEL_PROBES,
)

sealed interface LanProbeResult {
    data class Success(
        val endpoint: LanEndpoint,
        val endpointKey: String,
        val hello: LanHelloPayload,
        val latencyMs: Long,
    ) : LanProbeResult

    data class Failure(
        val error: String,
        val mismatchDetected: Boolean = false,
    ) : LanProbeResult
}

/**
 * Single-device multi-endpoint Happy Eyeballs prober (`docs/v3/lan-mode-spec.md` §4):
 *
 * 1. If `pinnedEndpoint` is set, probes ONLY that endpoint (never auto-switches).
 * 2. Otherwise builds deduplicated candidate list `[lastGoodEndpoint (if present), ...endpoints]`
 *    capped at `maxParallel` (8).
 * 3. Launches `candidates[0]` immediately; if it has not succeeded within `staggerMs` (250ms) OR
 *    fails early, launches all remaining candidates in parallel.
 * 4. Strictly validates `protocol_version == 1`, valid 32-byte `e2e_public_key`, and (when known)
 *    exact `device_id` and `e2e_public_key` match so roaming onto another Wi-Fi with a reused LAN IP
 *    NEVER connects to a stranger's computer.
 * 5. First verified endpoint wins immediately and cancels all remaining in-flight probes.
 */
class LanEndpointProber(
    private val probeSingle: suspend (endpoint: LanEndpoint, timeoutMs: Long) -> LanHelloResult,
) {
    constructor(httpClient: LanHttpClient) : this(
        probeSingle = { ep, timeout -> httpClient.hello(ep, timeout) },
    )

    fun buildCandidates(
        endpoints: List<LanEndpoint>,
        options: LanProbeOptions = LanProbeOptions(),
    ): List<LanEndpoint> {
        val pinned = options.pinnedEndpoint?.trim()?.takeIf { it.isNotEmpty() }
        if (pinned != null) {
            val found = endpoints.firstOrNull { it.key.equals(pinned, ignoreCase = true) }
            if (found != null) return listOf(found)
            val parsed = LanCrypto.parseEndpointString(pinned, LanConstants.DEFAULT_PORT, LanEndpointKind.CUSTOM)
            return if (parsed != null) listOf(parsed) else emptyList()
        }

        val ordered = ArrayList<LanEndpoint>(endpoints.size + 1)
        val lastGood = options.lastGoodEndpoint?.trim()?.takeIf { it.isNotEmpty() }
        if (lastGood != null) {
            val hit = endpoints.firstOrNull { it.key.equals(lastGood, ignoreCase = true) }
            if (hit != null) {
                ordered.add(hit)
            } else {
                LanCrypto.parseEndpointString(lastGood, LanConstants.DEFAULT_PORT, LanEndpointKind.LAN)?.let {
                    ordered.add(it)
                }
            }
        }
        ordered.addAll(endpoints)
        return LanCrypto.dedupeEndpoints(ordered).take(options.maxParallel.coerceAtLeast(1))
    }

    suspend fun probe(
        endpoints: List<LanEndpoint>,
        options: LanProbeOptions = LanProbeOptions(),
    ): LanProbeResult {
        val pinned = options.pinnedEndpoint?.trim()?.takeIf { it.isNotEmpty() }
        val candidates = buildCandidates(endpoints, options)
        if (candidates.isEmpty()) {
            return LanProbeResult.Failure(
                error = if (pinned != null) "invalid_pinned_endpoint" else "no_endpoints",
            )
        }

        return coroutineScope {
            val winner = CompletableDeferred<LanProbeResult>()
            val remaining = AtomicInteger(candidates.size)
            val restStarted = AtomicBoolean(candidates.size <= 1)
            val mismatchDetected = AtomicBoolean(false)
            val lastError = AtomicReference("unreachable")
            val jobs = ArrayList<Job>(candidates.size + 1)
            var staggerJob: Job? = null

            fun finish(result: LanProbeResult) {
                if (winner.complete(result)) {
                    staggerJob?.cancel()
                    synchronized(jobs) {
                        for (j in jobs) j.cancel()
                    }
                }
            }

            fun validate(hello: LanHelloPayload): Pair<String, Boolean>? {
                if (hello.protocolVersion != LanConstants.PROTOCOL_VERSION) {
                    return "unsupported_protocol_version" to false
                }
                if (hello.deviceId.isBlank() || !Base64Url.isValidKey32(hello.e2ePublicKey)) {
                    return "invalid_hello_payload" to false
                }
                val expId = options.expectedDeviceId?.trim()?.takeIf { it.isNotEmpty() }
                if (expId != null && hello.deviceId != expId) {
                    return "device_id_mismatch" to true
                }
                val expPub = options.expectedE2ePublicKey?.trim()?.takeIf { it.isNotEmpty() }
                if (expPub != null && hello.e2ePublicKey != expPub) {
                    return "e2e_public_key_mismatch" to true
                }
                return null
            }

            lateinit var launchCandidate: (LanEndpoint) -> Unit

            fun startRestIfNeeded() {
                if (!restStarted.compareAndSet(false, true)) return
                staggerJob?.cancel()
                if (winner.isCompleted) return
                for (i in 1 until candidates.size) {
                    launchCandidate(candidates[i])
                }
            }

            launchCandidate = { ep ->
                val job = launch {
                    try {
                        val res = probeSingle(ep, options.timeoutMs)
                        val problem = validate(res.hello)
                        if (problem == null) {
                            finish(
                                LanProbeResult.Success(
                                    endpoint = ep,
                                    endpointKey = ep.key,
                                    hello = res.hello,
                                    latencyMs = res.latencyMs,
                                ),
                            )
                            return@launch
                        }
                        if (problem.second) mismatchDetected.set(true)
                        lastError.set(problem.first)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Throwable) {
                        lastError.set(err.message?.takeIf { it.isNotBlank() } ?: err.javaClass.simpleName)
                    }

                    // If primary failed quickly before the stagger timer fired, start the rest right away.
                    if (!winner.isCompleted) {
                        startRestIfNeeded()
                        if (remaining.decrementAndGet() <= 0) {
                            finish(
                                LanProbeResult.Failure(
                                    error = lastError.get(),
                                    mismatchDetected = mismatchDetected.get(),
                                ),
                            )
                        }
                    }
                }
                synchronized(jobs) {
                    if (winner.isCompleted) job.cancel() else jobs.add(job)
                }
            }

            launchCandidate(candidates[0])
            if (candidates.size > 1) {
                staggerJob = launch {
                    delay(options.staggerMs.coerceAtLeast(0L))
                    startRestIfNeeded()
                }
            }

            winner.await()
        }
    }
}
