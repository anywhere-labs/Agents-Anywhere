/*
 * Single-source-of-truth state controller for in-app update checking, direct-APK downloading,
 * prompt cancellation, attempt isolation, and prerelease channel switching.
 *
 * Invariants:
 * - `checkGeneration` is monotonically incremented on every new check and every `allowPrerelease`
 *   toggle; stale check completions or errors are discarded and candidate eligibility is always
 *   re-verified against the latest `state.allowPrerelease`.
 * - `downloadAttemptId` is monotonically incremented on every download start, cancel, ignore, or
 *   prerelease candidate drop; late progress/error/completion callbacks from older cancelled
 *   attempts can never mutate state for a newer attempt.
 * - Direct APK downloads NEVER bypass SHA-256 verification and NEVER start for `PACKAGE_UNAVAILABLE`.
 * - Cancelling a download NEVER deletes other active attempts' `.part` files; each attempt owns
 *   its unique staging artifact inside the injected [ApkPackageDownloader] driver.
 */
package dev.agentsanywhere.v3.core.update

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.services.ClockService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import java.util.concurrent.ConcurrentHashMap

sealed interface ApkSignatureVerdict {
    data object Valid : ApkSignatureVerdict
    data class Invalid(val message: String) : ApkSignatureVerdict
}

class AppUpdateController(
    private val ownerScope: Scope,
    initialState: AppUpdateState,
    private val checkForUpdate: suspend (
        currentVersion: String,
        allowPrerelease: Boolean,
        requireDirectApkAsset: Boolean,
    ) -> UpdateCheckResult,
    private val downloader: ApkPackageDownloader,
    private val onStateChanged: (AppUpdateState) -> Unit = {},
    private val onPersistLastCheckedAtMs: (Long) -> Unit = {},
    private val onPersistAllowPrerelease: (Boolean) -> Unit = {},
    private val onPersistAutoDownload: (Boolean) -> Unit = {},
    private val onPersistIgnoredVersion: (String?) -> Unit = {},
    private val onShowToast: (message: String, tone: String, actionLabel: String?, onAction: (() -> Unit)?) -> Unit = { _, _, _, _ -> },
    private val onOpenUpdateSheet: () -> Unit = {},
    private val onCloseUpdateSheet: () -> Unit = {},
    private val isUpdateSheetOpen: () -> Boolean = { false },
    private val clock: ClockService,
) {
    private fun nowMs(): Long = clock.nowMs()
    var state: AppUpdateState = initialState
        private set

    private var checkJob: Job? = null
    private var downloadJob: Job? = null
    private var downloadAttemptScope: Scope? = null
    private var checkGeneration: Long = 0L
    private var downloadAttemptId: Long = 0L

    @Volatile
    private var pendingManualFeedback: Boolean = false
    private val inFlightNewlyIgnoredVersions: MutableSet<String> = ConcurrentHashMap.newKeySet()

    val isCheckActive: Boolean get() = checkJob?.isActive == true
    val isDownloadActive: Boolean get() = downloadJob?.isActive == true

    private fun publishState(next: AppUpdateState) {
        state = next
        onStateChanged(next)
    }

    /** Allows Android-only install flow / debug demo hooks to update state without bypassing listeners. */
    fun updateState(transform: (AppUpdateState) -> AppUpdateState) {
        publishState(transform(state))
    }

    /** Cancels any active check/download and replaces state (used for debug preview fixtures). */
    fun resetForDebugPreview(next: AppUpdateState) {
        checkGeneration += 1L
        downloadAttemptId += 1L
        checkJob?.cancel()
        checkJob = null
        cancelActiveDownloadAttempt()
        pendingManualFeedback = false
        inFlightNewlyIgnoredVersions.clear()
        publishState(next)
    }

    private fun cancelActiveDownloadAttempt() {
        downloadAttemptScope?.disposeAsync()
        downloadAttemptScope = null
        downloadJob?.cancel()
        downloadJob = null
    }

    fun checkForUpdates(manual: Boolean = true, forceRestart: Boolean = false) {
        val cur = state
        if (
            downloadJob?.isActive == true ||
            cur.status == AppUpdateStatus.DOWNLOADING ||
            cur.status == AppUpdateStatus.VERIFYING ||
            cur.status == AppUpdateStatus.INSTALLING
        ) {
            if (manual) {
                onOpenUpdateSheet()
            }
            return
        }
        if (checkJob?.isActive == true) {
            if (!forceRestart) {
                if (manual) {
                    pendingManualFeedback = true
                    // A newer explicit manual check supersedes earlier ignores for this flight.
                    inFlightNewlyIgnoredVersions.clear()
                }
                return
            }
            checkGeneration += 1L
            checkJob?.cancel()
            checkJob = null
        }

        if (ownerScope.isDisposed) return
        val previousState = cur
        if (
            manual || (
                cur.status != AppUpdateStatus.READY &&
                    cur.status != AppUpdateStatus.AVAILABLE &&
                    cur.status != AppUpdateStatus.PACKAGE_UNAVAILABLE
            )
        ) {
            publishState(cur.copy(status = AppUpdateStatus.CHECKING, errorMessage = null))
        }

        val myCheckGen = ++checkGeneration
        inFlightNewlyIgnoredVersions.clear()
        val requestedAllowPre = state.allowPrerelease
        val directApk = state.supportsInAppApkUpdate
        val currentVersion = state.currentVersion

        checkJob = try {
            ownerScope.launch {
            try {
                val result = checkForUpdate(currentVersion, requestedAllowPre, directApk)
                if (!isCheckStillValid(myCheckGen, requestedAllowPre)) return@launch

                val now = nowMs()
                onPersistLastCheckedAtMs(now)
                val notifyManual = manual || consumePendingManualFeedback()

                when (result) {
                    UpdateCheckResult.UpToDate -> {
                        publishState(
                            state.copy(
                                status = AppUpdateStatus.UP_TO_DATE,
                                latestVersion = null,
                                latestTag = null,
                                releaseDate = null,
                                releaseNotes = null,
                                releasePageUrl = null,
                                apkUrl = null,
                                expectedSha256 = null,
                                downloadedApkPath = null,
                                downloadedBytes = 0L,
                                totalBytes = null,
                                bytesPerSecond = null,
                                awaitingInstallPermission = false,
                                lastCheckedAtMs = now,
                                errorMessage = null,
                            ),
                        )
                        if (notifyManual) {
                            onShowToast(l10n("当前已是最新版本"), "success", null, null)
                        }
                    }

                    is UpdateCheckResult.PackageUnavailable -> {
                        val entry = result.candidate.entry
                        if (!isCandidateEligible(entry.version, state.allowPrerelease)) return@launch
                        val ignoredMidFlight =
                            AppUpdateState.normalizedVersionKey(entry.version) in inFlightNewlyIgnoredVersions
                        publishState(
                            state.copy(
                                status = AppUpdateStatus.PACKAGE_UNAVAILABLE,
                                latestVersion = entry.version,
                                latestTag = entry.tag,
                                releaseDate = entry.releaseDate,
                                releaseNotes = entry.releaseNotes,
                                releasePageUrl = entry.htmlUrl,
                                apkUrl = null,
                                expectedSha256 = null,
                                downloadedApkPath = null,
                                downloadedBytes = 0L,
                                totalBytes = null,
                                bytesPerSecond = null,
                                awaitingInstallPermission = false,
                                lastCheckedAtMs = now,
                                errorMessage = null,
                            ),
                        )
                        if (notifyManual && !ignoredMidFlight) {
                            onOpenUpdateSheet()
                        }
                    }

                    is UpdateCheckResult.UpdateAvailable -> {
                        val cand = result.candidate
                        val entry = cand.entry
                        if (!isCandidateEligible(entry.version, state.allowPrerelease)) return@launch

                        val candSha256 = cand.expectedSha256
                        val cachedReady = if (directApk && !candSha256.isNullOrBlank()) {
                            downloader.verifyExistingCached(entry.version, candSha256)
                        } else {
                            null
                        }
                        if (!isCheckStillValid(myCheckGen, requestedAllowPre)) return@launch
                        if (!isCandidateEligible(entry.version, state.allowPrerelease)) return@launch
                        val ignoredMidFlight =
                            AppUpdateState.normalizedVersionKey(entry.version) in inFlightNewlyIgnoredVersions

                        if (cachedReady != null) {
                            val fileSize = cachedReady.byteSize
                            publishState(
                                state.copy(
                                    status = AppUpdateStatus.READY,
                                    latestVersion = entry.version,
                                    latestTag = entry.tag,
                                    releaseDate = entry.releaseDate,
                                    releaseNotes = entry.releaseNotes,
                                    releasePageUrl = entry.htmlUrl,
                                    apkUrl = cand.apkUrl,
                                    expectedSha256 = cand.expectedSha256,
                                    downloadedApkPath = cachedReady.localPath,
                                    downloadedBytes = fileSize,
                                    totalBytes = fileSize,
                                    bytesPerSecond = null,
                                    lastCheckedAtMs = now,
                                    errorMessage = null,
                                ),
                            )
                            if (notifyManual && !ignoredMidFlight) {
                                onOpenUpdateSheet()
                            }
                        } else {
                            val nextState = state.copy(
                                status = AppUpdateStatus.AVAILABLE,
                                latestVersion = entry.version,
                                latestTag = entry.tag,
                                releaseDate = entry.releaseDate,
                                releaseNotes = entry.releaseNotes,
                                releasePageUrl = entry.htmlUrl,
                                apkUrl = cand.apkUrl,
                                expectedSha256 = cand.expectedSha256,
                                downloadedApkPath = null,
                                downloadedBytes = 0L,
                                totalBytes = null,
                                bytesPerSecond = null,
                                awaitingInstallPermission = false,
                                lastCheckedAtMs = now,
                                errorMessage = null,
                            )
                            publishState(nextState)
                            if (notifyManual && !ignoredMidFlight) {
                                onOpenUpdateSheet()
                            }
                            if (directApk && nextState.hasVerifiedDirectApk && nextState.autoDownload && !nextState.isIgnored) {
                                downloadUpdate()
                            }
                        }
                    }
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (!isCheckStillValid(myCheckGen, requestedAllowPre)) return@launch
                val notifyManual = manual || consumePendingManualFeedback()
                val msg = err.message?.takeIf { it.isNotBlank() } ?: l10n("无法检查更新，请确认网络连接后重试。")
                // Always reconcile error recovery against LIVE user preferences (`allowPrerelease`,
                // `autoDownload`, and `ignoredVersion`) so ignoring a version or toggling preferences
                // while a check is in flight is NEVER undone on failure (1:1 with iOS P2-12).
                val liveAllowPrerelease = state.allowPrerelease
                val liveAutoDownload = state.autoDownload
                val liveIgnoredVersion = state.ignoredVersion
                val liveLastCheckedAtMs = state.lastCheckedAtMs
                val prevLatest = previousState.latestVersion?.trim()?.takeIf { it.isNotEmpty() }
                val prevCandidateEligible = prevLatest != null && isCandidateEligible(prevLatest, liveAllowPrerelease)
                val canPreservePrevious = !notifyManual &&
                    prevCandidateEligible &&
                    (
                        previousState.status == AppUpdateStatus.READY ||
                            previousState.status == AppUpdateStatus.AVAILABLE ||
                            previousState.status == AppUpdateStatus.PACKAGE_UNAVAILABLE
                    )
                if (canPreservePrevious) {
                    publishState(
                        previousState.copy(
                            allowPrerelease = liveAllowPrerelease,
                            autoDownload = liveAutoDownload,
                            ignoredVersion = liveIgnoredVersion,
                            lastCheckedAtMs = liveLastCheckedAtMs,
                        ),
                    )
                } else {
                    val base = if (prevCandidateEligible) {
                        previousState
                    } else {
                        previousState.copy(
                            latestVersion = null,
                            latestTag = null,
                            releaseDate = null,
                            releaseNotes = null,
                            releasePageUrl = null,
                            apkUrl = null,
                            expectedSha256 = null,
                            downloadedApkPath = null,
                            downloadedBytes = 0L,
                            totalBytes = null,
                            bytesPerSecond = null,
                            awaitingInstallPermission = false,
                        )
                    }
                    publishState(
                        base.copy(
                            allowPrerelease = liveAllowPrerelease,
                            autoDownload = liveAutoDownload,
                            ignoredVersion = liveIgnoredVersion,
                            lastCheckedAtMs = liveLastCheckedAtMs,
                            status = AppUpdateStatus.ERROR,
                            errorMessage = msg,
                        ),
                    )
                    if (notifyManual) {
                        onShowToast(msg, "danger", null, null)
                    }
                }
            } finally {
                if (myCheckGen == checkGeneration) {
                    inFlightNewlyIgnoredVersions.clear()
                }
            }
        }
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    fun downloadUpdate() {
        val cur = state
        if (!cur.supportsInAppApkUpdate) return
        if (
            downloadJob?.isActive == true ||
            cur.status == AppUpdateStatus.VERIFYING ||
            cur.status == AppUpdateStatus.INSTALLING ||
            cur.status == AppUpdateStatus.PACKAGE_UNAVAILABLE
        ) {
            return
        }
        val version = cur.latestVersion
        val url = cur.apkUrl
        val expectedSha = cur.expectedSha256
        if (version.isNullOrBlank() || url.isNullOrBlank() || expectedSha.isNullOrBlank()) {
            publishState(
                cur.copy(
                    status = AppUpdateStatus.ERROR,
                    errorMessage = l10n("当前版本暂未提供直装安装包。"),
                ),
            )
            return
        }
        if (!isCandidateEligible(version, cur.allowPrerelease)) {
            return
        }

        val versionKey = AppUpdateState.normalizedVersionKey(version)
        val clearingIgnored = AppUpdateState.normalizedVersionKey(cur.ignoredVersion) == versionKey &&
            versionKey.isNotEmpty()
        if (clearingIgnored) {
            onPersistIgnoredVersion(null)
            inFlightNewlyIgnoredVersions.remove(versionKey)
        }

        val myAttemptId = ++downloadAttemptId
        publishState(
            cur.copy(
                status = AppUpdateStatus.DOWNLOADING,
                ignoredVersion = if (clearingIgnored) null else cur.ignoredVersion,
                downloadedApkPath = null,
                downloadedBytes = 0L,
                totalBytes = null,
                bytesPerSecond = null,
                awaitingInstallPermission = false,
                errorMessage = null,
            ),
        )

        if (ownerScope.isDisposed) return
        val attemptScope = try {
            ownerScope.fork("apk-download-$myAttemptId")
        } catch (_: ScopeDisposedException) {
            return
        }
        downloadAttemptScope = attemptScope
        downloadJob = try {
            ownerScope.launch {
                fun finishAttempt() {
                    attemptScope.disposeAsync()
                    if (downloadAttemptScope === attemptScope) {
                        downloadAttemptScope = null
                        downloadJob = null
                    }
                }
                try {
                    val downloaded = downloader.downloadAndVerify(
                        version = version,
                        downloadUrl = url,
                        expectedSha256 = expectedSha,
                        scope = attemptScope,
                    ) { downloadedBytes, total, bps ->
                        if (ownerScope.isDisposed || attemptScope.isDisposed) return@downloadAndVerify
                        runCatching {
                            ownerScope.launch {
                                if (
                                    myAttemptId == downloadAttemptId &&
                                    state.status == AppUpdateStatus.DOWNLOADING &&
                                    state.latestVersion == version
                                ) {
                                    publishState(
                                        state.copy(
                                            downloadedBytes = downloadedBytes,
                                            totalBytes = total,
                                            bytesPerSecond = bps,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                    if (myAttemptId != downloadAttemptId) return@launch

                    val finalBytes = downloaded.byteSize
                    publishState(
                        state.copy(
                            status = AppUpdateStatus.VERIFYING,
                            downloadedBytes = finalBytes,
                            totalBytes = finalBytes,
                            bytesPerSecond = null,
                            errorMessage = null,
                        ),
                    )

                    val signatureCheck = downloader.verifySignature(downloaded.localPath)
                    if (myAttemptId != downloadAttemptId) return@launch

                    when (signatureCheck) {
                        ApkSignatureVerdict.Valid -> {
                            runCatching { downloader.cleanupAfterReady(state.currentVersion, downloaded.localPath) }
                            if (myAttemptId != downloadAttemptId) return@launch
                            finishAttempt()
                            publishState(
                                state.copy(
                                    status = AppUpdateStatus.READY,
                                    downloadedApkPath = downloaded.localPath,
                                    downloadedBytes = finalBytes,
                                    totalBytes = finalBytes,
                                    bytesPerSecond = null,
                                    errorMessage = null,
                                ),
                            )
                            if (!isUpdateSheetOpen()) {
                                onShowToast(
                                    l10n("新版本 v{0} 已准备就绪", version),
                                    "success",
                                    l10n("安装"),
                                    { onOpenUpdateSheet() },
                                )
                            }
                        }

                        is ApkSignatureVerdict.Invalid -> {
                            runCatching { downloader.deletePackage(downloaded.localPath) }
                            if (myAttemptId != downloadAttemptId) return@launch
                            finishAttempt()
                            publishState(
                                state.copy(
                                    status = AppUpdateStatus.ERROR,
                                    downloadedApkPath = null,
                                    bytesPerSecond = null,
                                    errorMessage = signatureCheck.message,
                                ),
                            )
                        }
                    }
                } catch (_: CancellationException) {
                    // Download cancelled by user or superseded by channel change; attempt cleanup handled inside driver.
                } catch (err: Throwable) {
                    if (myAttemptId != downloadAttemptId) return@launch
                    val msg = err.message?.takeIf { it.isNotBlank() } ?: l10n("下载安装包失败，请检查网络后重试。")
                    finishAttempt()
                    publishState(
                        state.copy(
                            status = AppUpdateStatus.ERROR,
                            downloadedApkPath = null,
                            bytesPerSecond = null,
                            errorMessage = msg,
                        ),
                    )
                } finally {
                    finishAttempt()
                }
            }
        } catch (_: ScopeDisposedException) {
            attemptScope.disposeAsync()
            if (downloadAttemptScope === attemptScope) {
                downloadAttemptScope = null
            }
            null
        }
    }

    /**
     * Cancels the active download immediately, invalidating its attempt token so late callbacks
     * cannot pollute a restarted download. Never deletes other attempts' `.part` files.
     */
    fun cancelDownload() {
        downloadAttemptId += 1L
        cancelActiveDownloadAttempt()
        val cur = state
        val resetStatus = when {
            cur.latestVersion.isNullOrBlank() -> AppUpdateStatus.IDLE
            cur.supportsInAppApkUpdate && !cur.hasVerifiedDirectApk -> AppUpdateStatus.PACKAGE_UNAVAILABLE
            else -> AppUpdateStatus.AVAILABLE
        }
        publishState(
            cur.copy(
                status = resetStatus,
                downloadedApkPath = null,
                downloadedBytes = 0L,
                totalBytes = null,
                bytesPerSecond = null,
                awaitingInstallPermission = false,
                errorMessage = null,
            ),
        )
    }

    fun ignoreUpdate() {
        val version = state.latestVersion?.trim()?.removePrefix("v")?.removePrefix("V")?.takeIf { it.isNotEmpty() }
            ?: return
        val normalizedKey = AppUpdateState.normalizedVersionKey(version)
        if (downloadJob?.isActive == true) {
            downloadAttemptId += 1L
            cancelActiveDownloadAttempt()
        }
        if (checkJob?.isActive == true && normalizedKey.isNotEmpty()) {
            inFlightNewlyIgnoredVersions.add(normalizedKey)
        }
        onPersistIgnoredVersion(version)
        val nextStatus = if (state.status == AppUpdateStatus.DOWNLOADING) {
            if (state.supportsInAppApkUpdate && !state.hasVerifiedDirectApk) {
                AppUpdateStatus.PACKAGE_UNAVAILABLE
            } else {
                AppUpdateStatus.AVAILABLE
            }
        } else {
            state.status
        }
        publishState(
            state.copy(
                ignoredVersion = version,
                status = nextStatus,
                bytesPerSecond = null,
                errorMessage = null,
            ),
        )
        onCloseUpdateSheet()
        onShowToast(l10n("已忽略 v{0} 更新提醒", version), "default", null, null)
    }

    fun setAllowPrerelease(allow: Boolean, triggerRecheck: Boolean = true) {
        if (state.allowPrerelease == allow) return
        onPersistAllowPrerelease(allow)
        // Invalidate & cancel any in-flight check so a stale beta result can never commit after toggling off.
        checkGeneration += 1L
        checkJob?.cancel()
        checkJob = null

        val cur = state
        val curLatest = cur.latestVersion
        val droppingPrereleaseCandidate = !allow && !curLatest.isNullOrBlank() && AppUpdateVersion.isPrerelease(curLatest)
        if (droppingPrereleaseCandidate) {
            downloadAttemptId += 1L
            cancelActiveDownloadAttempt()
            publishState(
                cur.copy(
                    allowPrerelease = allow,
                    status = AppUpdateStatus.IDLE,
                    latestVersion = null,
                    latestTag = null,
                    releaseDate = null,
                    releaseNotes = null,
                    releasePageUrl = null,
                    apkUrl = null,
                    expectedSha256 = null,
                    downloadedApkPath = null,
                    downloadedBytes = 0L,
                    totalBytes = null,
                    bytesPerSecond = null,
                    awaitingInstallPermission = false,
                    errorMessage = null,
                ),
            )
        } else if (cur.status == AppUpdateStatus.CHECKING) {
            publishState(
                cur.copy(
                    allowPrerelease = allow,
                    status = AppUpdateStatus.IDLE,
                    errorMessage = null,
                ),
            )
        } else {
            publishState(cur.copy(allowPrerelease = allow))
        }

        if (triggerRecheck) {
            checkForUpdates(manual = false, forceRestart = true)
        }
    }

    fun setAutoDownload(enabled: Boolean, allowImmediateDownload: Boolean = true) {
        if (state.autoDownload == enabled) return
        onPersistAutoDownload(enabled)
        publishState(state.copy(autoDownload = enabled))
        if (
            allowImmediateDownload &&
            enabled &&
            state.hasVerifiedDirectApk &&
            state.status == AppUpdateStatus.AVAILABLE &&
            !state.isIgnored
        ) {
            downloadUpdate()
        }
    }

    private fun isCheckStillValid(myCheckGen: Long, requestedAllowPre: Boolean): Boolean {
        if (myCheckGen != checkGeneration) return false
        if (state.allowPrerelease != requestedAllowPre) return false
        if (
            downloadJob?.isActive == true ||
            state.status == AppUpdateStatus.DOWNLOADING ||
            state.status == AppUpdateStatus.VERIFYING ||
            state.status == AppUpdateStatus.INSTALLING
        ) {
            return false
        }
        return true
    }

    private fun consumePendingManualFeedback(): Boolean {
        val pending = pendingManualFeedback
        pendingManualFeedback = false
        return pending
    }

    companion object {
        fun isCandidateEligible(version: String, allowPrerelease: Boolean): Boolean =
            allowPrerelease || !AppUpdateVersion.isPrerelease(version)
    }
}
