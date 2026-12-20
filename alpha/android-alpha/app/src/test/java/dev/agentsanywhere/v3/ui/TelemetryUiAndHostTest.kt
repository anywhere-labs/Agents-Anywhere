package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.platform.AndroidTelemetryHost
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class TelemetryUiAndHostTest {

    @Test
    fun ownerDevicesExposeTelemetrySectionWhileSharedCollaboratorsNeverDo() {
        val cloudOwner = deviceSettingsSectionsFor(
            isLanDirect = false,
            isLanRelayed = false,
            isShared = false,
            isEncrypted = false,
            isPaired = false,
        )
        assertTrue(DeviceSettingsSection.TELEMETRY in cloudOwner)

        val lanDirectOwner = deviceSettingsSectionsFor(
            isLanDirect = true,
            isLanRelayed = false,
            isShared = false,
            isEncrypted = true,
            isPaired = true,
        )
        assertTrue(DeviceSettingsSection.TELEMETRY in lanDirectOwner)

        val lanRelayedOwner = deviceSettingsSectionsFor(
            isLanDirect = false,
            isLanRelayed = true,
            isShared = false,
            isEncrypted = true,
            isPaired = true,
        )
        assertTrue(DeviceSettingsSection.TELEMETRY in lanRelayedOwner)

        val sharedNormal = deviceSettingsSectionsFor(
            isLanDirect = false,
            isLanRelayed = false,
            isShared = true,
            isEncrypted = false,
            isPaired = false,
        )
        assertFalse(DeviceSettingsSection.TELEMETRY in sharedNormal)

        val sharedEncrypted = deviceSettingsSectionsFor(
            isLanDirect = false,
            isLanRelayed = false,
            isShared = true,
            isEncrypted = true,
            isPaired = true,
        )
        assertFalse(DeviceSettingsSection.TELEMETRY in sharedEncrypted)
    }

    @Test
    fun androidFormFactorDetectionClassifiesFoldableTabletAndPhone() {
        assertEquals("foldable", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = true, smallestScreenWidthDp = 390))
        assertEquals("foldable", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = true, smallestScreenWidthDp = 720))
        assertEquals("tablet", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = false, smallestScreenWidthDp = 600))
        assertEquals("tablet", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = false, smallestScreenWidthDp = 820))
        assertEquals("phone", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = false, smallestScreenWidthDp = 412))
        assertEquals("unknown", AndroidTelemetryHost.resolveAndroidFormFactor(isFoldable = false, smallestScreenWidthDp = 0))
    }

    @Test
    fun bilingualTelemetryCopyIsCompleteAndFreeOfBannedJargon() {
        assertEquals(TelemetryCopy.zh, TelemetryCopy.forLocale(Locale.SIMPLIFIED_CHINESE))
        assertEquals(TelemetryCopy.en, TelemetryCopy.forLocale(Locale.US))

        val banned = listOf(
            "Noise_IK",
            "X25519",
            "AES-256-GCM",
            "state.db",
            "SharedPreferences",
            "WebViewCompat",
            "anon_id",
            "telemetry/batch",
            "Connector",
            "RPC",
        )

        for (copy in listOf(TelemetryCopy.zh, TelemetryCopy.en)) {
            assertEquals(4, copy.collectedItems.size)
            assertEquals(4, copy.deviceCollectedItems.size)
            assertEquals(3, copy.neverCollectedItems.size)
            // Computer device disclosure must not mention Android WebView/browser engine.
            assertFalse(
                "Computer device disclosure must not mention Android",
                copy.deviceCollectedItems.any { it.detail.contains("Android", ignoreCase = true) },
            )
            val allText = buildList {
                add(copy.sectionTitle)
                add(copy.appSwitchTitle)
                add(copy.appSwitchSubtitle)
                add(copy.deviceSwitchTitle)
                add(copy.deviceSwitchSubtitle)
                add(copy.learnMore)
                add(copy.gotIt)
                add(copy.dialogIntro)
                add(copy.envLockCaption)
                add(copy.deviceOfflineCaption)
                add(copy.collectedHeading)
                add(copy.neverCollectedHeading)
                add(copy.handlingHeading)
                add(copy.handlingBody)
                add(copy.saveFailedFallback)
                copy.collectedItems.forEach { add(it.title); add(it.detail) }
                copy.deviceCollectedItems.forEach { add(it.title); add(it.detail) }
                copy.neverCollectedItems.forEach { add(it.title); add(it.detail) }
            }.joinToString("\n")

            for (token in banned) {
                assertFalse(
                    "User-facing copy must not contain engineering jargon '$token'",
                    allText.contains(token, ignoreCase = true),
                )
            }
        }
    }
}
