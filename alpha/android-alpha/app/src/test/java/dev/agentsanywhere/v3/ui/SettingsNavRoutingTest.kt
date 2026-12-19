package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.anywherelabs.uikit.NavigationStackState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SettingsNavRoutingTest {

    @Test
    fun mapsAllSupportedSettingsSectionsAndGuardsCloudOnlyInLanMode() {
        assertEquals(SettingsPage.Account, resolveSettingsNavPage("account", isSignedIn = true))
        assertEquals(SettingsPage.Providers, resolveSettingsNavPage("providers", isSignedIn = true))
        assertEquals(SettingsPage.Drive, resolveSettingsNavPage("cloudServices", isSignedIn = true))
        assertEquals(SettingsPage.Drive, resolveSettingsNavPage("cloud-services", isSignedIn = true))
        assertEquals(SettingsPage.Apps, resolveSettingsNavPage("apps", isSignedIn = true))
        assertEquals(SettingsPage.SyncPin, resolveSettingsNavPage("syncPin", isSignedIn = true))
        assertEquals(SettingsPage.General, resolveSettingsNavPage("general", isSignedIn = true))
        assertEquals(SettingsPage.Notifications, resolveSettingsNavPage("notifications", isSignedIn = true))
        assertEquals(SettingsPage.Encryption, resolveSettingsNavPage("advanced", isSignedIn = true))
        assertEquals(SettingsPage.Telemetry, resolveSettingsNavPage("telemetry", isSignedIn = true))
        assertEquals(SettingsPage.Telemetry, resolveSettingsNavPage("improvement", isSignedIn = true))
        assertEquals(SettingsPage.About, resolveSettingsNavPage("about", isSignedIn = true))

        // Unsupported section falls back cleanly to null (Settings root)
        assertNull(resolveSettingsNavPage("developer", isSignedIn = true))
        assertNull(resolveSettingsNavPage("orches", isSignedIn = true))
        assertNull(resolveSettingsNavPage("unknown", isSignedIn = true))

        // LAN-only / signed-out mode blocks cloud-only subpages while keeping local settings reachable
        assertNull(resolveSettingsNavPage("account", isSignedIn = false))
        assertNull(resolveSettingsNavPage("providers", isSignedIn = false))
        assertNull(resolveSettingsNavPage("cloudServices", isSignedIn = false))
        assertNull(resolveSettingsNavPage("apps", isSignedIn = false))
        assertNull(resolveSettingsNavPage("syncPin", isSignedIn = false))
        assertEquals(SettingsPage.Notifications, resolveSettingsNavPage("notifications", isSignedIn = false))
        assertEquals(SettingsPage.General, resolveSettingsNavPage("general", isSignedIn = false))
        assertEquals(SettingsPage.Telemetry, resolveSettingsNavPage("telemetry", isSignedIn = false))
        assertEquals(SettingsPage.About, resolveSettingsNavPage("about", isSignedIn = false))
    }

    @Test
    fun initialStackConsumesPendingSectionOnceAndDoesNotBounceBackToRoot() {
        val stack = NavigationStackState<SettingsPage>(listOf(SettingsPage.Root))
        var pendingSection: String? = "notifications"

        // 1. Sheet opens (keyed on visible only): consumes pendingSection and lands on Notifications.
        val openPending = pendingSection
        if (openPending != null) pendingSection = null
        val initial = resolveSettingsSheetInitialStack(pendingSection = openPending, isSignedIn = true)
        stack.reset(initial)
        assertEquals(SettingsPage.Notifications, stack.current)
        assertNull(pendingSection)

        // 2. Live-section effect re-runs with pendingSection == null -> MUST early-return without resetting stack!
        val livePending = pendingSection
        if (livePending != null) {
            val mapped = resolveSettingsNavPage(livePending, isSignedIn = true)
            stack.reset(if (mapped != null) listOf(SettingsPage.Root, mapped) else listOf(SettingsPage.Root))
        }
        assertEquals(
            "Clearing pendingSettingsSection must never bounce stack back to SettingsPage.Root",
            SettingsPage.Notifications,
            stack.current,
        )

        // 3. Subsequent live aa://settings/about while sheet is already open jumps cleanly to About.
        pendingSection = "about"
        val nextPending = pendingSection
        if (nextPending != null) {
            pendingSection = null
            val mapped = resolveSettingsNavPage(nextPending, isSignedIn = true)
            if (mapped != null) stack.reset(SettingsPage.Root, mapped) else stack.reset(SettingsPage.Root)
        }
        assertEquals(SettingsPage.About, stack.current)
        assertNull(pendingSection)
    }

    @Test
    fun deviceSettingsFromWireHandlesAllSixSectionsAndAliases() {
        assertEquals(DeviceSettingsSection.GENERAL, DeviceSettingsSection.fromWire("general"))
        assertEquals(DeviceSettingsSection.LAN_CONNECTION, DeviceSettingsSection.fromWire("lan"))
        assertEquals(DeviceSettingsSection.LAN_CONNECTION, DeviceSettingsSection.fromWire("local-network"))
        assertEquals(DeviceSettingsSection.ENCRYPTION, DeviceSettingsSection.fromWire("encryption"))
        assertEquals(DeviceSettingsSection.ENCRYPTION, DeviceSettingsSection.fromWire("remote"))
        assertEquals(DeviceSettingsSection.PERMISSIONS, DeviceSettingsSection.fromWire("permissions"))
        assertEquals(DeviceSettingsSection.SHARING, DeviceSettingsSection.fromWire("sharing"))
        assertEquals(DeviceSettingsSection.SHARING, DeviceSettingsSection.fromWire("share"))
        assertEquals(DeviceSettingsSection.TELEMETRY, DeviceSettingsSection.fromWire("telemetry"))
        assertEquals(DeviceSettingsSection.TELEMETRY, DeviceSettingsSection.fromWire("improvement"))
        assertEquals(DeviceSettingsSection.HIDDEN, DeviceSettingsSection.fromWire("hidden"))
        assertEquals(DeviceSettingsSection.HIDDEN, DeviceSettingsSection.fromWire("archived"))
        assertNull(DeviceSettingsSection.fromWire("evil"))
    }
}
