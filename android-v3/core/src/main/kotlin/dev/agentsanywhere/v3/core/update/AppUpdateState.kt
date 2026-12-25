package dev.agentsanywhere.v3.core.update

enum class AppUpdateStatus {
    IDLE,
    CHECKING,
    UP_TO_DATE,
    AVAILABLE,
    PACKAGE_UNAVAILABLE,
    DOWNLOADING,
    VERIFYING,
    READY,
    INSTALLING,
    ERROR,
}

data class AppUpdateState(
    val currentVersion: String,
    val channel: InstallChannel = InstallChannel.DIRECT_APK,
    val installerPackage: String? = null,
    val storeDisplayName: String? = null,
    val storeWebUrlTemplate: String? = null,
    val status: AppUpdateStatus = AppUpdateStatus.IDLE,
    val latestVersion: String? = null,
    val latestTag: String? = null,
    val releaseDate: String? = null,
    val releaseNotes: String? = null,
    val releasePageUrl: String? = null,
    val apkUrl: String? = null,
    val expectedSha256: String? = null,
    val downloadedApkPath: String? = null,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long? = null,
    val bytesPerSecond: Long? = null,
    val allowPrerelease: Boolean = AppUpdateVersion.defaultAllowPrerelease(currentVersion),
    val autoDownload: Boolean = true,
    val ignoredVersion: String? = null,
    val lastCheckedAtMs: Long? = null,
    val awaitingInstallPermission: Boolean = false,
    val errorMessage: String? = null,
) {
    val supportsInAppApkUpdate: Boolean get() = channel == InstallChannel.DIRECT_APK

    /** True only when direct in-app APK install is supported AND both download URL and SHA-256 checksum are present. */
    val hasVerifiedDirectApk: Boolean
        get() = supportsInAppApkUpdate && !apkUrl.isNullOrBlank() && !expectedSha256.isNullOrBlank()

    val isIgnored: Boolean
        get() {
            val latest = normalizedVersionKey(latestVersion)
            val ignored = normalizedVersionKey(ignoredVersion)
            return latest.isNotEmpty() && latest == ignored
        }

    val progressFraction: Float?
        get() {
            val total = totalBytes ?: return null
            if (total <= 0L) return null
            return (downloadedBytes.toDouble() / total.toDouble()).toFloat().coerceIn(0f, 1f)
        }

    val progressPercent: Int?
        get() = progressFraction?.let { (it * 100f).toInt().coerceIn(0, 100) }

    /**
     * Compact sidebar bottom-right indicator visibility (aligned with Desktop `DesktopUpdateBanner`):
     * shown when an unignored update is available, actively downloading/verifying, or ready to install.
     */
    val showsSidebarIndicator: Boolean
        get() = !latestVersion.isNullOrBlank() && when (status) {
            AppUpdateStatus.DOWNLOADING,
            AppUpdateStatus.VERIFYING,
            AppUpdateStatus.READY,
            AppUpdateStatus.INSTALLING -> true
            AppUpdateStatus.AVAILABLE -> !isIgnored
            else -> false
        }

    val isBusy: Boolean
        get() = status == AppUpdateStatus.CHECKING ||
            status == AppUpdateStatus.DOWNLOADING ||
            status == AppUpdateStatus.VERIFYING ||
            status == AppUpdateStatus.INSTALLING

    companion object {
        fun normalizedVersionKey(version: String?): String {
            val trimmed = version?.trim().orEmpty()
            if (trimmed.isEmpty()) return ""
            return trimmed.removePrefix("v").removePrefix("V").lowercase()
        }
    }
}
