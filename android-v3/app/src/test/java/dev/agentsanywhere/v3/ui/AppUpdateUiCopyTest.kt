package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.InstallChannel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateUiCopyTest {

    @Test
    fun packageUnavailableRendersHonestCalmCopyDistinctFromUpToDate() {
        val unavailable = AppUpdateState(
            currentVersion = "3.0.0-beta.11",
            channel = InstallChannel.DIRECT_APK,
            status = AppUpdateStatus.PACKAGE_UNAVAILABLE,
            latestVersion = "3.0.0-beta.12",
            latestTag = "v3.0.0-beta.12",
            releasePageUrl = "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.12",
            apkUrl = null,
            expectedSha256 = null,
        )

        val aboutStatus = formatAboutUpdateStatus(unavailable, "3.0.0-beta.12")
        assertEquals("发现新版本 v3.0.0-beta.12，安装包暂不可用", aboutStatus)
        assertFalse(aboutStatus.contains("已是最新版本"))

        val heroTitle = resolveSheetHeroTitle(unavailable)
        val heroSubtitle = resolveSheetHeroSubtitle(unavailable)
        assertEquals("安装包暂不可用", heroTitle)
        assertTrue(heroSubtitle.contains("发布页面"))
        assertFalse(heroTitle.contains("SHA"))
        assertFalse(heroSubtitle.contains("SHA"))
        assertFalse(unavailable.hasVerifiedDirectApk)
        assertFalse(unavailable.showsSidebarIndicator)
        assertFalse(shouldShowIgnoreUpdateAction(unavailable))
    }

    @Test
    fun ignoreActionTracksLiveIgnoredVersionConsistentlyAcrossStatuses() {
        val available = AppUpdateState(
            currentVersion = "3.0.0-beta.11",
            channel = InstallChannel.DIRECT_APK,
            status = AppUpdateStatus.AVAILABLE,
            latestVersion = "3.0.0-beta.12",
            latestTag = "v3.0.0-beta.12",
            apkUrl = "https://example.com/beta12.apk",
            expectedSha256 = "a".repeat(64),
        )
        assertTrue(shouldShowIgnoreUpdateAction(available))

        val availableIgnored = available.copy(ignoredVersion = "3.0.0-beta.12")
        assertTrue(availableIgnored.isIgnored)
        assertFalse(availableIgnored.showsSidebarIndicator)
        assertFalse(shouldShowIgnoreUpdateAction(availableIgnored))

        // Normalized comparison also handles optional `v` prefix cleanly
        val availableIgnoredWithV = available.copy(ignoredVersion = "v3.0.0-beta.12")
        assertTrue(availableIgnoredWithV.isIgnored)
        assertFalse(shouldShowIgnoreUpdateAction(availableIgnoredWithV))

        val errorUnignored = available.copy(status = AppUpdateStatus.ERROR, errorMessage = "network")
        assertTrue(shouldShowIgnoreUpdateAction(errorUnignored))
        assertFalse(shouldShowIgnoreUpdateAction(errorUnignored.copy(ignoredVersion = "3.0.0-beta.12")))
    }
}
