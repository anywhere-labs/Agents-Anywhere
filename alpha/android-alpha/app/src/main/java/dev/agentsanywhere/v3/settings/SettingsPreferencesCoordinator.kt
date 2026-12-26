package dev.agentsanywhere.v3.settings

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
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
        state.localConfigService.set(ClientConfigKeys.uiSortMode, mode)
        state.sortMode = state.localConfigService.get(ClientConfigKeys.uiSortMode)
    }

    fun updateAppearance(mode: String) {
        val normalized = ClientConfigKeys.uiAppearance.normalize(mode)
        state.appearance = normalized
        state.localConfigService.set(ClientConfigKeys.uiAppearance, normalized)
    }

    fun updateChatFontSize(value: String) {
        val normalized = ClientConfigKeys.uiChatFontSize.normalize(value)
        state.chatFontSize = normalized
        state.localConfigService.set(ClientConfigKeys.uiChatFontSize, normalized)
    }

    fun updateChatDetail(value: String) {
        val normalized = ClientConfigKeys.chatDetail.normalize(value)
        state.chatDetail = normalized
        state.localConfigService.set(ClientConfigKeys.chatDetail, normalized)
    }

    fun updateSubagentDetail(value: String) {
        val normalized = ClientConfigKeys.chatSubagentDetail.normalize(value)
        state.subagentDetail = normalized
        state.localConfigService.set(ClientConfigKeys.chatSubagentDetail, normalized)
    }

    fun updateComposerPlacement(mode: String) {
        state.localConfigService.set(ClientConfigKeys.composerPlacement, mode)
        state.composerPlacement = state.localConfigService.get(ClientConfigKeys.composerPlacement)
    }

    fun updateSendWhileRunning(mode: String) {
        val normalized = ClientConfigKeys.chatSendWhileRunning.normalize(mode)
        state.sendWhileRunning = normalized
        state.localConfigService.set(ClientConfigKeys.chatSendWhileRunning, normalized)
    }

    fun updatePanelSheetPrefersLarge(large: Boolean) {
        if (state.panelSheetPrefersLarge == large) return
        state.panelSheetPrefersLarge = large
        state.localConfigService.set(AndroidConfigKeys.panelSheetPrefersLarge, large)
    }

    fun isPickerUsageExpanded(deviceId: String, agentId: String): Boolean {
        if (deviceId.isBlank() || agentId.isBlank()) return false
        val scopedView = state.localConfigService.scoped(
            "${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId",
            state.appScope,
        )
        return scopedView.get(AndroidConfigKeys.pickerUsageExpandedForAgent(deviceId, agentId))
    }

    fun setPickerUsageExpanded(deviceId: String, agentId: String, expanded: Boolean) {
        if (deviceId.isBlank() || agentId.isBlank()) return
        val scopedView = state.localConfigService.scoped(
            "${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId",
            state.appScope,
        )
        scopedView.set(AndroidConfigKeys.pickerUsageExpandedForAgent(deviceId, agentId), expanded)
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
            clockService = state.peripheralServices.clock,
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
