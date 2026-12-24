package dev.agentsanywhere.v3.state

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateController
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallSourceClassification
import dev.agentsanywhere.v3.platform.ApkVerificationResult
import dev.agentsanywhere.v3.platform.AppUpdateManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Owns in-app release checking, direct-APK download/checksum/signature verification,
 * unknown-sources install handoff, and periodic foreground check scheduling.
 */
@Stable
class AppUpdateCoordinator(
    private val app: Application,
    private val prefs: SharedPreferences,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val isAppForegrounded: Boolean
        fun showToast(
            message: String,
            tone: String = "default",
            actionLabel: String? = null,
            onAction: (() -> Unit)? = null,
        )
        fun copyToClipboard(text: String)
    }

    private val appStartedAtMs: Long = System.currentTimeMillis()
    private val installChannelClassification: InstallSourceClassification = AppUpdateManager.detectInstallChannel(app)
    private val appUpdateClient: AppUpdateClient = AppUpdateClient(alphaOnly = AppChannelConfig.current.isAlpha)

    private val initialAppUpdateState: AppUpdateState = AppUpdateState(
        currentVersion = BuildConfig.VERSION_NAME,
        channel = installChannelClassification.channel,
        installerPackage = installChannelClassification.installerPackage,
        storeDisplayName = installChannelClassification.storeDisplayName,
        storeWebUrlTemplate = installChannelClassification.storeWebUrlTemplate,
        allowPrerelease = if (AppChannelConfig.current.isAlpha) {
            true
        } else {
            prefs.getBoolean(
                PREF_UPDATE_ALLOW_PRERELEASE,
                AppUpdateVersion.defaultAllowPrerelease(BuildConfig.VERSION_NAME),
            )
        },
        autoDownload = prefs.getBoolean(PREF_UPDATE_AUTO_DOWNLOAD, true),
        ignoredVersion = prefs.getString(PREF_UPDATE_IGNORED_VERSION, null)?.trim()?.takeIf { it.isNotEmpty() },
        lastCheckedAtMs = prefs.getLong(PREF_UPDATE_LAST_CHECKED_MS, 0L).takeIf { it > 0L },
    )

    var appUpdateState by mutableStateOf(initialAppUpdateState)
        private set
    var updateSheetOpen by mutableStateOf(false)

    private val appUpdateController: AppUpdateController = AppUpdateController(
        scope = scope,
        initialState = initialAppUpdateState,
        checkForUpdate = { currentVersion, allowPrerelease, requireDirectApkAsset ->
            appUpdateClient.checkForUpdate(
                currentVersion = currentVersion,
                allowPrerelease = allowPrerelease,
                requireDirectApkAsset = requireDirectApkAsset,
            )
        },
        downloadAndVerifyApk = { downloadUrl, expectedSha256, targetFile, onProgress ->
            appUpdateClient.downloadAndVerifyApk(
                downloadUrl = downloadUrl,
                expectedSha256 = expectedSha256,
                targetFile = targetFile,
                onProgress = onProgress,
            )
        },
        apkFileForVersion = { version -> AppUpdateManager.apkFileForVersion(app, version) },
        verifyExistingCachedApk = ::verifyExistingCachedApk,
        verifyDownloadedApkSignature = { apkFile ->
            when (
                val verdict = withContext(Dispatchers.IO) {
                    AppUpdateManager.verifyApkPackageAndSignature(app, apkFile)
                }
            ) {
                ApkVerificationResult.Valid -> ApkSignatureVerdict.Valid
                is ApkVerificationResult.Invalid -> ApkSignatureVerdict.Invalid(verdict.message)
            }
        },
        onCleanupAfterReady = { currentVersion, downloadedFile ->
            withContext(Dispatchers.IO) {
                runCatching {
                    AppUpdateManager.cleanupStaleApks(
                        context = app,
                        currentVersion = currentVersion,
                        keepFile = downloadedFile,
                        deletePartFiles = false,
                    )
                }
            }
        },
        onStateChanged = { next -> appUpdateState = next },
        onPersistLastCheckedAtMs = { now -> prefs.edit().putLong(PREF_UPDATE_LAST_CHECKED_MS, now).apply() },
        onPersistAllowPrerelease = { allow -> prefs.edit().putBoolean(PREF_UPDATE_ALLOW_PRERELEASE, allow).apply() },
        onPersistAutoDownload = { enabled -> prefs.edit().putBoolean(PREF_UPDATE_AUTO_DOWNLOAD, enabled).apply() },
        onPersistIgnoredVersion = { version ->
            prefs.edit().apply {
                if (version.isNullOrBlank()) remove(PREF_UPDATE_IGNORED_VERSION)
                else putString(PREF_UPDATE_IGNORED_VERSION, version)
            }.apply()
        },
        onShowToast = { msg, tone, actionLabel, onAction ->
            host.showToast(message = msg, tone = tone, actionLabel = actionLabel, onAction = onAction)
        },
        onOpenUpdateSheet = { updateSheetOpen = true },
        onCloseUpdateSheet = { updateSheetOpen = false },
        isUpdateSheetOpen = { updateSheetOpen },
    )

    fun start() {
        scope.launch(Dispatchers.IO) {
            runCatching {
                AppUpdateManager.cleanupStaleApks(
                    context = app,
                    currentVersion = BuildConfig.VERSION_NAME,
                    deletePartFiles = !appUpdateController.isDownloadActive,
                )
            }
        }
        scope.launch {
            delay(UPDATE_INITIAL_CHECK_DELAY_MS)
            while (isActive) {
                if (!host.isDebugDemoActive && host.isAppForegrounded) {
                    checkForAppUpdates(manual = false)
                }
                val deadlineMs = System.currentTimeMillis() + UPDATE_PERIODIC_CHECK_INTERVAL_MS
                var remainingMs = UPDATE_PERIODIC_CHECK_INTERVAL_MS
                while (remainingMs > 0L && isActive) {
                    delay(remainingMs)
                    remainingMs = deadlineMs - System.currentTimeMillis()
                }
            }
        }
    }

    fun resumePendingApkInstallIfPermitted(context: Context) {
        if (appUpdateState.awaitingInstallPermission && AppUpdateManager.canRequestPackageInstalls(app)) {
            appUpdateController.updateState { it.copy(awaitingInstallPermission = false, errorMessage = null) }
            installAppUpdate(context)
        }
    }

    fun maybeRunPeriodicUpdateCheckOnForeground() {
        if (host.isDebugDemoActive) return
        val baselineMs = appUpdateState.lastCheckedAtMs ?: appStartedAtMs
        if (System.currentTimeMillis() - baselineMs >= UPDATE_PERIODIC_CHECK_INTERVAL_MS) {
            checkForAppUpdates(manual = false)
        }
    }

    fun checkForAppUpdates(manual: Boolean = true) {
        if (host.isDebugDemoActive && !manual) return
        appUpdateController.checkForUpdates(manual = manual)
    }

    private suspend fun verifyExistingCachedApk(version: String, expectedSha256: String): File? =
        withContext(Dispatchers.IO) {
            val candidateFile = AppUpdateManager.apkFileForVersion(app, version)
            if (!candidateFile.isFile || candidateFile.length() <= 0L) return@withContext null
            val hashMatches = runCatching {
                AppUpdateClient.computeFileSha256(candidateFile).equals(expectedSha256.trim(), ignoreCase = true)
            }.getOrDefault(false)
            if (!hashMatches) {
                runCatching { candidateFile.delete() }
                return@withContext null
            }
            when (AppUpdateManager.verifyApkPackageAndSignature(app, candidateFile)) {
                ApkVerificationResult.Valid -> candidateFile
                is ApkVerificationResult.Invalid -> {
                    runCatching { candidateFile.delete() }
                    null
                }
            }
        }

    fun downloadAppUpdate() {
        appUpdateController.downloadUpdate()
    }

    fun cancelAppUpdateDownload() {
        appUpdateController.cancelDownload()
    }

    fun installAppUpdate(activityContext: Context) {
        val cur = appUpdateState
        if (!cur.supportsInAppApkUpdate) {
            openStoreUpdatePage(activityContext)
            return
        }
        if (cur.status == AppUpdateStatus.INSTALLING) return

        if (!AppUpdateManager.canRequestPackageInstalls(app)) {
            appUpdateController.updateState { it.copy(awaitingInstallPermission = true, errorMessage = null) }
            val opened = AppUpdateManager.openUnknownSourcesSettings(activityContext)
            if (!opened) {
                appUpdateController.updateState {
                    it.copy(
                        awaitingInstallPermission = false,
                        errorMessage = "无法打开系统设置，请在系统设置中允许本应用安装未知应用。",
                    )
                }
            }
            return
        }

        val version = cur.latestVersion
        val targetFile = cur.downloadedApkPath?.let(::File)
            ?: version?.let { AppUpdateManager.apkFileForVersion(app, it) }
        if (targetFile == null) {
            appUpdateController.updateState {
                it.copy(
                    status = AppUpdateStatus.ERROR,
                    awaitingInstallPermission = false,
                    errorMessage = "找不到已下载的安装包，请重新下载。",
                )
            }
            return
        }

        appUpdateController.updateState {
            it.copy(
                status = AppUpdateStatus.INSTALLING,
                awaitingInstallPermission = false,
                errorMessage = null,
            )
        }

        scope.launch {
            val expectedSha = cur.expectedSha256
            val verification = withContext(Dispatchers.IO) {
                if (!targetFile.isFile || targetFile.length() <= 0L) {
                    return@withContext null
                }
                if (!expectedSha.isNullOrBlank()) {
                    val hashOk = runCatching {
                        AppUpdateClient.computeFileSha256(targetFile).equals(expectedSha.trim(), ignoreCase = true)
                    }.getOrDefault(false)
                    if (!hashOk) {
                        runCatching { targetFile.delete() }
                        return@withContext ApkVerificationResult.Invalid("安装包完整性校验失败，请重新下载。")
                    }
                }
                AppUpdateManager.verifyApkPackageAndSignature(app, targetFile)
            }

            when (verification) {
                null -> {
                    appUpdateController.updateState { s ->
                        s.copy(
                            status = if (!s.latestVersion.isNullOrBlank()) {
                                if (s.hasVerifiedDirectApk) AppUpdateStatus.AVAILABLE else AppUpdateStatus.PACKAGE_UNAVAILABLE
                            } else {
                                AppUpdateStatus.ERROR
                            },
                            downloadedApkPath = null,
                            downloadedBytes = 0L,
                            errorMessage = "安装包缓存已被系统清理，请重新下载。",
                        )
                    }
                }

                is ApkVerificationResult.Invalid -> {
                    withContext(Dispatchers.IO) {
                        runCatching { targetFile.delete() }
                    }
                    appUpdateController.updateState {
                        it.copy(
                            status = AppUpdateStatus.ERROR,
                            downloadedApkPath = null,
                            downloadedBytes = 0L,
                            errorMessage = verification.message,
                        )
                    }
                }

                ApkVerificationResult.Valid -> {
                    val launched = AppUpdateManager.launchApkInstaller(activityContext, targetFile)
                    if (launched) {
                        // Return to READY after handing off to the system package installer so if the user cancels
                        // the OS install dialog, they can tap "立即安装更新" again immediately.
                        delay(500L)
                        if (appUpdateState.status == AppUpdateStatus.INSTALLING) {
                            appUpdateController.updateState { it.copy(status = AppUpdateStatus.READY) }
                        }
                    } else {
                        appUpdateController.updateState {
                            it.copy(
                                status = AppUpdateStatus.ERROR,
                                errorMessage = "无法唤起系统安装程序，请稍后重试。",
                            )
                        }
                    }
                }
            }
        }
    }

    fun openStoreUpdatePage(activityContext: Context) {
        val cur = appUpdateState
        val classification = InstallSourceClassification(
            channel = cur.channel,
            installerPackage = cur.installerPackage,
            storeDisplayName = cur.storeDisplayName,
            storeWebUrlTemplate = cur.storeWebUrlTemplate,
        )
        val fallbackUrl = cur.releasePageUrl ?: GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL
        if (!AppUpdateManager.openStoreUpdatePage(activityContext, classification, fallbackUrl)) {
            host.copyToClipboard(fallbackUrl)
            host.showToast("未找到可用应用商店或浏览器，已复制更新页面链接")
        }
    }

    fun ignoreAppUpdate() {
        appUpdateController.ignoreUpdate()
    }

    fun updateAllowPrerelease(allow: Boolean) {
        appUpdateController.setAllowPrerelease(allow = allow, triggerRecheck = !host.isDebugDemoActive)
    }

    fun updateAutoDownload(enabled: Boolean) {
        appUpdateController.setAutoDownload(enabled = enabled, allowImmediateDownload = !host.isDebugDemoActive)
    }

    internal fun resetForDebugPreview(previewState: AppUpdateState, openSheet: Boolean) {
        appUpdateController.resetForDebugPreview(previewState)
        updateSheetOpen = openSheet
    }

    companion object {
        private const val PREF_UPDATE_ALLOW_PRERELEASE = "update_allow_prerelease"
        private const val PREF_UPDATE_AUTO_DOWNLOAD = "update_auto_download"
        private const val PREF_UPDATE_IGNORED_VERSION = "update_ignored_version"
        private const val PREF_UPDATE_LAST_CHECKED_MS = "update_last_checked_ms"
        private const val UPDATE_INITIAL_CHECK_DELAY_MS = 15_000L
        private const val UPDATE_PERIODIC_CHECK_INTERVAL_MS = 4L * 60L * 60L * 1000L
    }
}
