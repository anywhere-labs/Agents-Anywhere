/*
 * TelemetryStore implementation backed by `LocalConfigDomain`, mapping legacy telemetry preference
 * keys (`aa_telemetry_enabled`, `aa_telemetry_anon_id`, `aa_telemetry_anon_month`) onto the
 * canonical SSOT keys in `ClientConfigKeys`.
 */
package dev.agentsanywhere.v3.core.telemetry

import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.services.LocalConfigDomain

public class LocalConfigTelemetryStore(
    private val config: LocalConfigDomain,
) : TelemetryStore {
    override fun getString(key: String): String? = when (key) {
        TELEMETRY_PREF_ANON_ID -> config.get(ClientConfigKeys.telemetryAnonId)
        TELEMETRY_PREF_ANON_MONTH -> config.get(ClientConfigKeys.telemetryAnonIdMonth)
        else -> config.get(ConfigKey.nullableString(id = key))
    }

    override fun putString(key: String, value: String) {
        when (key) {
            TELEMETRY_PREF_ANON_ID -> config.set(ClientConfigKeys.telemetryAnonId, value)
            TELEMETRY_PREF_ANON_MONTH -> config.set(ClientConfigKeys.telemetryAnonIdMonth, value)
            else -> config.set(ConfigKey.nullableString(id = key), value)
        }
    }

    override fun getBoolean(key: String, defaultValue: Boolean): Boolean = when (key) {
        TELEMETRY_PREF_ENABLED -> config.get(ClientConfigKeys.telemetryEnabled)
        else -> config.get(ConfigKey.boolean(id = key, defaultValue = defaultValue))
    }

    override fun putBoolean(key: String, value: Boolean) {
        when (key) {
            TELEMETRY_PREF_ENABLED -> config.set(ClientConfigKeys.telemetryEnabled, value)
            else -> config.set(ConfigKey.boolean(id = key, defaultValue = value), value)
        }
    }
}
