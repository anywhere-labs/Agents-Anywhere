package dev.agentsanywhere.v3.core.update

import dev.agentsanywhere.v3.core.i18n.l10n

/**
 * Classifies how the Android app was installed so we obey store policies strictly:
 * - [DIRECT_APK]: installed outside mainstream app stores (null installer, ADB, browser, file manager,
 *   or enterprise distribution) -> full in-app APK download + SHA-256 + signature check + system installer.
 * - [APP_STORE]: installed via Google Play, Huawei, Xiaomi, OPPO, vivo, Samsung, F-Droid, etc. ->
 *   notify about newer release & changelog and redirect to the store's update page (never sideload APK).
 */
enum class InstallChannel {
    DIRECT_APK,
    APP_STORE,
}

data class InstallSourceClassification(
    val channel: InstallChannel,
    val installerPackage: String?,
    val storeDisplayName: String? = null,
    val storeWebUrlTemplate: String? = null,
) {
    val supportsInAppApkUpdate: Boolean get() = channel == InstallChannel.DIRECT_APK
}

object InstallChannelClassifier {
    private data class StoreMeta(
        val displayName: String,
        val webUrlTemplate: String? = null,
    )

    private val KNOWN_APP_STORES: Map<String, StoreMeta> = mapOf(
        "com.android.vending" to StoreMeta("Google Play", "https://play.google.com/store/apps/details?id=%s"),
        "com.huawei.appmarket" to StoreMeta(l10n("华为应用市场")),
        "com.hihonor.appmarket" to StoreMeta(l10n("荣耀应用市场")),
        "com.xiaomi.market" to StoreMeta(l10n("小米应用商店")),
        "com.xiaomi.mipicks" to StoreMeta("GetApps"),
        "com.oppo.market" to StoreMeta(l10n("OPPO 软件商店")),
        "com.heytap.market" to StoreMeta(l10n("OPPO 软件商店")),
        "com.oneplus.market" to StoreMeta(l10n("一加软件商店")),
        "com.bbk.appstore" to StoreMeta(l10n("vivo 应用商店")),
        "com.sec.android.app.samsungapps" to StoreMeta(l10n("三星应用商店")),
        "com.meizu.mstore" to StoreMeta(l10n("魅族应用商店")),
        "com.lenovo.leos.appstore" to StoreMeta(l10n("联想应用商店")),
        "com.tencent.android.qqdownloader" to StoreMeta(l10n("应用宝")),
        "com.coolapk.market" to StoreMeta(l10n("酷安")),
        "com.amazon.venezia" to StoreMeta("Amazon Appstore"),
        "org.fdroid.fdroid" to StoreMeta("F-Droid", "https://f-droid.org/packages/%s/"),
        "org.fdroid.basic" to StoreMeta("F-Droid", "https://f-droid.org/packages/%s/"),
        "com.looker.droidify" to StoreMeta("F-Droid", "https://f-droid.org/packages/%s/"),
        "com.machiav3lli.fdroid" to StoreMeta("F-Droid", "https://f-droid.org/packages/%s/"),
        "com.aurora.store" to StoreMeta("Aurora Store"),
    )

    /**
     * Classifies an installation from `PackageManager.getInstallSourceInfo(pkg)`'s
     * [installingPackageName] (primary) and [initiatingPackageName] (secondary fallback).
     */
    fun classify(
        installingPackageName: String?,
        initiatingPackageName: String? = null,
    ): InstallSourceClassification {
        val candidates = listOfNotNull(
            installingPackageName?.trim()?.takeIf { it.isNotEmpty() },
            initiatingPackageName?.trim()?.takeIf { it.isNotEmpty() },
        )
        for (pkg in candidates) {
            val lower = pkg.lowercase()
            val meta = KNOWN_APP_STORES[lower]
            if (meta != null) {
                return InstallSourceClassification(
                    channel = InstallChannel.APP_STORE,
                    installerPackage = pkg,
                    storeDisplayName = meta.displayName,
                    storeWebUrlTemplate = meta.webUrlTemplate,
                )
            }
        }
        return InstallSourceClassification(
            channel = InstallChannel.DIRECT_APK,
            installerPackage = candidates.firstOrNull(),
        )
    }

    fun storeWebUrl(classification: InstallSourceClassification, appPackageName: String): String? =
        classification.storeWebUrlTemplate?.format(appPackageName)
}
