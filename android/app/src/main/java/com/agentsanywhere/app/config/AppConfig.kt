package com.agentsanywhere.app.config

import com.agentsanywhere.app.BuildConfig
import com.agentsanywhere.app.api.normalizeServerOrigin

object AppConfig {
    // Self-hosted builds: the official cloud service and its download site are
    // disabled. Both values are empty so no request can reach a third party;
    // users connect to the Server address provided by their operator.
    val OFFICIAL_SERVER_URL: String = BuildConfig.OFFICIAL_SERVER_URL
    const val DESKTOP_DOWNLOAD_URL = ""
    // Updates are distributed by the operator, not downloaded from a vendor site.
    const val UPDATE_DOWNLOAD_URL = ""

    fun isOfficialServer(serverUrl: String): Boolean {
        val officialOrigin = normalizeServerOrigin(OFFICIAL_SERVER_URL) ?: return false
        return normalizeServerOrigin(serverUrl) == officialOrigin
    }
}
