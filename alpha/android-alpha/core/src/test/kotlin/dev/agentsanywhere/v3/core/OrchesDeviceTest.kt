package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.generated.DeviceRecord
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals

class OrchesDeviceTest {
    @Test
    fun optionalInstallStatus() {
        for (installed in listOf(null, false, true)) {
            val fields = buildJsonObject {
                put("id", "dev")
                put("name", "Mac")
                put("platform", "macos")
                put("mode_hint", "normal")
                put("presence", "online")
                put("created_at", "")
                put("last_seen_at", "")
                put("connector_version", "3")
                if (installed != null) put("orches_cli_installed", installed)
            }
            val update = buildJsonObject {
                put("type", "upsert")
                put("device", fields)
            }
            val record = Json.decodeFromString<DeviceRecord>(fields.toString())
            val listed = Json.decodeFromString<ListDevicesResponseDeviceRecord>(fields.toString())
            val watched = Json.decodeFromString<WatchDevicesEvent>(update.toString())
            assertEquals(installed, record.orchesCliInstalled)
            assertEquals(installed, listed.orchesCliInstalled)
            assertEquals(listed, watched.device)
        }
    }
}
