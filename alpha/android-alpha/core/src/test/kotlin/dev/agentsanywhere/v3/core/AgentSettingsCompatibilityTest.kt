package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.generated.AgentSettings
import dev.agentsanywhere.v3.core.generated.AgentSettingsResult
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AgentSettingsCompatibilityTest {
    private fun settings(withStatus: Boolean): String {
        val activation = if (withStatus) """, "activation":"restart"""" else ""
        val status = if (withStatus) {
            """, "settings_status":{"verbose":{"saved":true,"status":"restart","effective_value":false}}"""
        } else ""
        return """
            {"agent_id":"echo","kind":"builtin","name":"Echo","protocol":"aap","enabled":true,
             "command":null,"args":null,"supports_args":false,"base_args":[],"env_keys":[],
             "scratch_dirs":[],"default_scratch_dirs":[],"agy_app_data_dir":null,"updated_at":null,
             "settings_schema":[{"key":"verbose","label":"Verbose","type":"boolean"$activation}],
             "settings_values":{"verbose":true}$status}
        """.trimIndent()
    }

    @Test
    fun readAndUpdateDecodeWithOrWithoutActivationStatus() {
        for (withStatus in listOf(false, true)) {
            val body = settings(withStatus)
            val response = """{"settings":$body,"restart_required":true,"restarted":false}"""
            val read = AAJson.decodeFromString<AgentSettings>(body)
            val update = AAJson.decodeFromString<AgentSettingsResult>(response)
            assertTrue(update.restartRequired)
            assertFalse(update.restarted)
            assertEquals(JsonPrimitive(true), read.settingsValues?.get("verbose"))
            assertEquals(if (withStatus) "restart" else null, read.settingsSchema?.first()?.activation)
            assertEquals(read.settingsStatus, update.settings.settingsStatus)
            if (withStatus) {
                val field = read.settingsStatus?.get("verbose")
                assertEquals("restart", field?.status)
                assertEquals(JsonPrimitive(false), field?.effectiveValue)
            } else {
                assertNull(read.settingsStatus)
            }
        }
    }
}
