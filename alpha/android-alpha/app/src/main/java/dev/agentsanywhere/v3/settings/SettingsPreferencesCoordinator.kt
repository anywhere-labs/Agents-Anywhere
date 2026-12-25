package dev.agentsanywhere.v3.settings

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import io.github.t4wefan.meshcall.CallOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Coordinates local display/composer preferences, cloud Drive quota & MCP grant utilities,
 * offline cache clearing, and per-device agent subscription usage capability/cache observation.
 */
internal class SettingsPreferencesCoordinator(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private var subscriptionUsageObserverJob: Job? = null

    fun onAccountScopeReset() {
        subscriptionUsageObserverJob?.cancel()
        subscriptionUsageObserverJob = null
    }

    // ── Local UI & Composer Preferences ──

    val chatFontScaleMultiplier: Float
        get() = when (state.chatFontSize) {
            "small" -> 0.88f
            "large" -> 1.12f
            "extraLarge", "xl" -> 1.24f
            "huge" -> 1.38f
            else -> 1.0f
        }

    fun updateSortMode(mode: String) {
        state.sortMode = mode
        state.prefs.edit().putString("sort_mode", mode).apply()
    }

    fun updateAppearance(mode: String) {
        state.appearance = mode
        state.prefs.edit().putString("appearance", mode).apply()
    }

    fun updateChatFontSize(value: String) {
        state.chatFontSize = value
        state.prefs.edit().putString("chat_font_size", value).apply()
    }

    fun updateChatDetail(value: String) {
        state.chatDetail = value
        state.prefs.edit().putString("chat_detail", value).apply()
        state.broadcastChromePrefs()
    }

    fun updateSubagentDetail(value: String) {
        state.subagentDetail = value
        state.prefs.edit().putString("subagent_detail", value).apply()
        state.broadcastChromePrefs()
    }

    fun updateComposerPlacement(mode: String) {
        state.composerPlacement = mode
        state.prefs.edit().putString("composer_placement", mode).apply()
    }

    fun updateSendWhileRunning(mode: String) {
        state.sendWhileRunning = mode
        state.prefs.edit().putString("send_while_running", mode).apply()
        state.broadcastChromePrefs()
    }

    fun updatePanelSheetPrefersLarge(large: Boolean) {
        if (state.panelSheetPrefersLarge == large) return
        state.panelSheetPrefersLarge = large
        state.prefs.edit().putBoolean("panel_sheet_prefers_large", large).apply()
    }

    fun clearOfflineCache() {
        val targetCache = state.cache
        state.appScope.launch(ioDispatcher) { targetCache.clear() }
        state.showToast("离线缓存已清空")
    }

    // ── Cloud Drive Quota & MCP Grants ──

    suspend fun fetchDriveQuota(): DriveQuotaResponse {
        val client = state.auth.httpClient()
        return try {
            client.driveQuota(state.accountSessionService.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.driveQuota(state.accountSessionService.validAccessToken(true))
        }
    }

    suspend fun listMcpGrants(): List<McpGrantItem> {
        val client = state.auth.httpClient()
        return try {
            client.listMcpGrants(state.accountSessionService.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.listMcpGrants(state.accountSessionService.validAccessToken(true))
        }
    }

    suspend fun revokeMcpGrant(grantId: String) {
        val client = state.auth.httpClient()
        try {
            client.revokeMcpGrant(state.accountSessionService.validAccessToken(false), grantId)
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.revokeMcpGrant(state.accountSessionService.validAccessToken(true), grantId)
        }
    }

    // ── Subscription Usage & Per-Agent Usage Capabilities ──

    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? {
        if (deviceId !in state.deviceAgentMetadataLoaded) return null
        return state.deviceUsageSupportedAgents[deviceId]?.contains(agentId) == true
    }

    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) {
        val supported = agents.filter { it.usageSupported }.mapTo(LinkedHashSet()) { it.agentId }
        if (state.deviceUsageSupportedAgents[deviceId] != supported) {
            state.deviceUsageSupportedAgents = state.deviceUsageSupportedAgents + (deviceId to supported)
        }
        if (deviceId !in state.deviceAgentMetadataLoaded) {
            state.deviceAgentMetadataLoaded = state.deviceAgentMetadataLoaded + deviceId
        }
    }

    fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) {
        val current = state.deviceUsageSupportedAgents[deviceId].orEmpty()
        val updated = if (supported) current + agentId else current - agentId
        if (updated != current || deviceId !in state.deviceUsageSupportedAgents) {
            state.deviceUsageSupportedAgents = state.deviceUsageSupportedAgents + (deviceId to updated)
        }
        if (deviceId !in state.deviceAgentMetadataLoaded) {
            state.deviceAgentMetadataLoaded = state.deviceAgentMetadataLoaded + deviceId
        }
    }

    suspend fun ensureAgentUsageCapabilities(deviceId: String) {
        if (state.debugDemoActive || deviceId in state.deviceAgentMetadataLoaded) return
        val dev = state.devices.firstOrNull { it.id == deviceId } ?: return
        if (!state.isDeviceAccessible(dev)) return
        val boundAccount = state.accountScope
        if (boundAccount.isDisposed) return
        try {
            val resp = state.tunnelPool.withAgentsClient(deviceId) { it.list() }
            if (boundAccount.isDisposed) return
            updateAgentUsageCapabilities(deviceId, resp.agents)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            // Leave unknown on transient errors; sheet stays clean without spurious usage section.
        }
    }

    suspend fun fetchSubscriptionUsage(
        deviceId: String,
        agentId: String,
        refresh: Boolean = false,
    ): SubscriptionUsageResponse =
        state.tunnelPool.withAgentsClient(deviceId) {
            it.subscriptionUsage(
                agentId = agentId,
                refresh = if (refresh) true else null,
                options = CallOptions.DEFAULT.withTimeoutMs(SubscriptionUsageStore.USAGE_RPC_TIMEOUT_MS),
            )
        }

    fun createSubscriptionUsageStore(
        detachedUsageScope: CoroutineScope,
        store: CacheStore,
    ): SubscriptionUsageStore =
        SubscriptionUsageStore(
            scope = detachedUsageScope,
            cacheStore = store,
            fetcher = { deviceId, agentId, refresh ->
                val boundAccount = state.accountScope
                val res = fetchSubscriptionUsage(deviceId, agentId, refresh)
                launchOn(boundAccount) { recordAgentUsageSupport(deviceId, agentId, res.supported) }
                res
            },
        )

    fun observeSubscriptionUsageStore() {
        subscriptionUsageObserverJob?.cancel()
        val store = state.subscriptionUsageStore
        val boundAccount = state.accountScope
        subscriptionUsageObserverJob = launchOn(boundAccount) {
            store.version.collect {
                state.subscriptionUsageRevision++
            }
        }
    }

    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.subscriptionUsageRevision
        return state.subscriptionUsageStore.get(deviceId, agentId)
    }

    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) {
        if (state.debugDemoActive) return
        state.subscriptionUsageStore.load(deviceId, agentId, force = force)
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit): Job? {
        if (scope.isDisposed) return null
        return try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            null
        }
    }
}
