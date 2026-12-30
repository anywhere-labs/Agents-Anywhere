package dev.agentsanywhere.v3.platform

import dev.agentsanywhere.v3.i18n.l10n

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallChannelClassifier
import dev.agentsanywhere.v3.core.update.InstallSourceClassification
import java.io.File
import java.security.MessageDigest

sealed interface ApkVerificationResult {
    data object Valid : ApkVerificationResult
    data class Invalid(val message: String) : ApkVerificationResult
}

/**
 * Android platform glue for:
 * - detecting app store vs direct APK install channel (`getInstallSourceInfo`),
 * - managing the least-privilege `cacheDir/updates/` directory,
 * - verifying downloaded APK package name & signing certificate before install,
 * - requesting `REQUEST_INSTALL_PACKAGES` permission & launching the system package installer,
 * - opening app store pages when installed from a store.
 */
object AppUpdateManager {
    private const val TAG = "AAv3Update"
    private const val UPDATES_SUBDIR = "updates"
    private const val STALE_APK_AGE_MS = 7L * 24L * 60L * 60L * 1000L
    private val APK_VERSION_REGEX = Regex("""^AgentsAnywhere(?:Alpha)?-(.+)-android\.apk$""", RegexOption.IGNORE_CASE)

    fun detectInstallChannel(context: Context): InstallSourceClassification {
        return try {
            val pm = context.packageManager
            val pkg = context.packageName
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val source = pm.getInstallSourceInfo(pkg)
                InstallChannelClassifier.classify(
                    installingPackageName = source.installingPackageName,
                    initiatingPackageName = source.initiatingPackageName,
                )
            } else {
                @Suppress("DEPRECATION")
                val installer = pm.getInstallerPackageName(pkg)
                InstallChannelClassifier.classify(installingPackageName = installer)
            }
        } catch (err: Throwable) {
            Log.w(TAG, "Failed detecting install channel: ${err.message}")
            InstallChannelClassifier.classify(installingPackageName = null)
        }
    }

    fun updatesCacheDir(context: Context): File =
        File(context.cacheDir, UPDATES_SUBDIR).apply { mkdirs() }

    fun apkFileForVersion(context: Context, version: String): File =
        File(updatesCacheDir(context), GitHubReleaseFeed.apkAssetName(version))

    /**
     * Deletes abandoned `.part` downloads (only when [deletePartFiles] is true or older than 1 hour)
     * and obsolete `.apk` files whose version is `<= currentVersion` or older than 7 days.
     */
    fun cleanupStaleApks(
        context: Context,
        currentVersion: String,
        keepFile: File? = null,
        deletePartFiles: Boolean = false,
    ) {
        val dir = File(context.cacheDir, UPDATES_SUBDIR)
        if (!dir.isDirectory) return
        val now = System.currentTimeMillis()
        val keepPath = keepFile?.canonicalPath
        dir.listFiles()?.forEach { file ->
            if (!file.isFile) return@forEach
            val path = runCatching { file.canonicalPath }.getOrNull()
            if (keepPath != null && path == keepPath) return@forEach
            val name = file.name
            val shouldDelete = when {
                name.endsWith(".part") -> deletePartFiles || (now - file.lastModified() > 60L * 60L * 1000L)
                name.endsWith(".apk", ignoreCase = true) -> {
                    val parsedVersion = APK_VERSION_REGEX.matchEntire(name)?.groupValues?.getOrNull(1)
                    val cmp = parsedVersion?.let { AppUpdateVersion.compare(it, currentVersion) }
                    (cmp != null && cmp <= 0) || (now - file.lastModified() > STALE_APK_AGE_MS)
                }
                else -> now - file.lastModified() > STALE_APK_AGE_MS
            }
            if (shouldDelete) {
                runCatching { file.delete() }
            }
        }
    }

    /**
     * Verifies that [apkFile] is a valid APK matching this app's exact `packageName` and signing
     * certificate chain (supporting both unchanged signing keys and APK Signature Scheme v3 key
     * rotation).
     */
    fun verifyApkPackageAndSignature(context: Context, apkFile: File): ApkVerificationResult {
        if (!apkFile.isFile || apkFile.length() <= 0L) {
            return ApkVerificationResult.Invalid(l10n("找不到已下载的安装包，请重新下载。"))
        }
        val pm = context.packageManager
        val installedInfo = getInstalledPackageInfo(pm, context.packageName)
            ?: return ApkVerificationResult.Invalid(l10n("无法读取当前应用签名信息。"))
        val archiveInfo = getArchivePackageInfo(pm, apkFile.absolutePath)
            ?: return ApkVerificationResult.Invalid(l10n("安装包已损坏或无法解析，请重新下载。"))

        if (archiveInfo.packageName != context.packageName) {
            Log.w(TAG, "APK packageName mismatch: expected=${context.packageName} actual=${archiveInfo.packageName}")
            return ApkVerificationResult.Invalid(l10n("安装包标识与当前应用不一致，已拒绝安装。"))
        }

        val installedSigners = extractCurrentSignerDigests(installedInfo)
        val archiveSigners = extractCurrentSignerDigests(archiveInfo)
        val archiveHistory = extractSigningHistoryDigests(archiveInfo)
        if (installedSigners.isEmpty() || archiveSigners.isEmpty()) {
            return ApkVerificationResult.Invalid(l10n("无法验证安装包签名，请重新下载。"))
        }
        val signatureMatches = installedSigners == archiveSigners ||
            archiveHistory.any { it in installedSigners }
        if (!signatureMatches) {
            Log.w(TAG, "APK signing certificate mismatch; refusing to launch installer")
            return ApkVerificationResult.Invalid(l10n("安装包签名与当前应用不一致，无法覆盖安装。"))
        }
        return ApkVerificationResult.Valid
    }

    fun canRequestPackageInstalls(context: Context): Boolean =
        runCatching { context.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

    fun openUnknownSourcesSettings(context: Context): Boolean {
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}"),
        ).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            true
        } catch (err: Throwable) {
            Log.w(TAG, "Failed opening unknown app sources settings: ${err.message}")
            false
        }
    }

    fun launchApkInstaller(context: Context, apkFile: File): Boolean {
        val updatesRoot = updatesCacheDir(context).canonicalPath
        val targetPath = runCatching { apkFile.canonicalPath }.getOrNull() ?: return false
        if (!targetPath.startsWith("$updatesRoot${File.separator}")) {
            Log.w(TAG, "Refused launching APK outside updates cache dir: $targetPath")
            return false
        }
        val authority = "${context.packageName}.fileprovider"
        val contentUri = runCatching {
            FileProvider.getUriForFile(context, authority, apkFile)
        }.getOrElse { err ->
            Log.w(TAG, "FileProvider URI failed: ${err.message}")
            return false
        }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            true
        } catch (err: Throwable) {
            Log.w(TAG, "Failed launching system package installer: ${err.message}")
            false
        }
    }

    fun openStoreUpdatePage(
        context: Context,
        classification: InstallSourceClassification,
        fallbackReleaseUrl: String?,
    ): Boolean {
        val pkg = context.packageName
        val marketUri = Uri.parse("market://details?id=$pkg")

        // 1. Target the exact store that installed the app.
        if (!classification.installerPackage.isNullOrBlank()) {
            val targeted = Intent(Intent.ACTION_VIEW, marketUri).apply {
                setPackage(classification.installerPackage)
                if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                context.startActivity(targeted)
                return true
            } catch (_: ActivityNotFoundException) {
                // Fall through to generic market intent / web URL.
            } catch (err: Throwable) {
                Log.w(TAG, "Targeted store launch failed: ${err.message}")
            }
        }

        // 2. Generic `market://` intent.
        val generic = Intent(Intent.ACTION_VIEW, marketUri).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(generic)
            return true
        } catch (_: ActivityNotFoundException) {
            // Fall through to browser.
        } catch (err: Throwable) {
            Log.w(TAG, "Generic market launch failed: ${err.message}")
        }

        // 3. Store web listing (e.g. Play Store / F-Droid web page).
        val webStoreUrl = InstallChannelClassifier.storeWebUrl(classification, pkg)
        if (!webStoreUrl.isNullOrBlank() && SystemBrowserLauncher.open(context, webStoreUrl)) {
            return true
        }

        // 4. Fallback to GitHub Release page.
        if (!fallbackReleaseUrl.isNullOrBlank()) {
            return SystemBrowserLauncher.open(context, fallbackReleaseUrl)
        }
        return false
    }

    private fun getInstalledPackageInfo(pm: PackageManager, pkg: String): PackageInfo? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(
                pkg,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
        }
    }.getOrNull()

    private fun getArchivePackageInfo(pm: PackageManager, apkPath: String): PackageInfo? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(
                apkPath,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNING_CERTIFICATES)
        }
    }.getOrNull()

    private fun extractCurrentSignerDigests(info: PackageInfo): Set<String> {
        val signingInfo = info.signingInfo ?: return emptySet()
        val signers: Array<Signature> = signingInfo.apkContentsSigners ?: return emptySet()
        return signers.map { sha256Hex(it.toByteArray()) }.toSet()
    }

    private fun extractSigningHistoryDigests(info: PackageInfo): Set<String> {
        val signingInfo = info.signingInfo ?: return emptySet()
        val history: Array<Signature> = signingInfo.signingCertificateHistory ?: return emptySet()
        return history.map { sha256Hex(it.toByteArray()) }.toSet()
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
