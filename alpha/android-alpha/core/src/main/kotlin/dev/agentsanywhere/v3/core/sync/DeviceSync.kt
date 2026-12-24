/*
 * Pure device-list reconciliation, name/color preference sync, and share/agent metadata mappers
 * shared between `AppState` and `:core` unit tests (`android-v3` counterpart of `web-v3` `device-sync.ts`).
 *
 * Invariants:
 * - Keeps structural/visual equality checks stable across periodic device presence heartbeats so
 *   Compose screens do not recompose unnecessarily on volatile timestamps.
 * - Preserves locally pinned E2EE trust hints without letting remote metadata downgrade `requireE2ee`.
 *
 * Gotchas:
 * - Any new UI-visible field added to device records must be reflected in reconciliation helpers
 *   so live `watch_devices` updates propagate to the sidebar and device settings sheets.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfoDeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.supervisorScope

/**
 * Pure domain logic for cross-device real-time state synchronization (PR #1046).
 *
 * Mirrors `web-v3/lib/workbench/device-sync.ts` and `web-v3/lib/workbench/device-info.ts`:
 * - Classifies `aa.v3.Control/watch_devices` upsert lifecycle transitions (`online <-> offline`,
 *   `normal <-> encrypted`, unpaired E2EE purge, activated E2EE auto-reconnect, appearance updates).
 * - Resolves trusted encrypted device labels from live `devices` before frozen `device_name_hint`.
 * - Enforces unified device display name fallback order (`settings.device_name` -> `device.name` ->
 *   `status.device_name` -> stripped `hostname` -> `device_id`), never prioritizing `.local` hostname.
 * - Reconciles authoritative server device color clears (`color == null`) so cleared colors never resurrect.
 * - Patches cached `DeviceInfo` from `aa.v3.Device/watch` without wiping `runtimes` or `agentScratchDirs`.
 * - Tracks `aa.v3.Agents/watch` snapshots/upserts for real-time New Session agent availability.
 */

data class DeviceUpsertTransition(
    val wentOffline: Boolean,
    val cameOnline: Boolean,
    val switchedToEncryptedUnpaired: Boolean,
    val switchedToNormal: Boolean,
    val shouldAutoReconnectEncrypted: Boolean,
    val shouldRefreshNormalOnline: Boolean,
    val appearanceChanged: Boolean,
)

data class CachedDeviceRuntime(
    val id: String,
    val name: String,
    val usage: Boolean = false,
)

data class CachedDeviceSettings(
    val mode: String,
    val allowMcp: Boolean,
    val requirePairingConfirm: Boolean = true,
    val maxRpcFileBytes: Long = DEFAULT_MAX_RPC_FILE_BYTES,
    val deviceName: String? = null,
    val deviceColor: String? = null,
    val idleSleepSeconds: Long? = null,
    val sortMode: String = "recent",
    val defaultCwd: String? = null,
    val telemetryEnabled: Boolean? = null,
    val telemetryEnvDisabled: Boolean? = null,
) {
    companion object {
        const val DEFAULT_MAX_RPC_FILE_BYTES: Long = 10L * 1024L * 1024L
    }
}

data class CachedDeviceStatus(
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val hostname: String,
    val cwd: String,
    val arch: String,
    val nodeVersion: String,
    val connectorVersion: String,
    val uptimeSeconds: Long,
    val mode: String,
    val allowMcp: Boolean,
    val scratchRoot: String,
    val runtimes: List<CachedDeviceRuntime> = emptyList(),
    val agentScratchDirs: Map<String, List<String>> = emptyMap(),
)

data class CachedDeviceInfoState(
    val status: CachedDeviceStatus? = null,
    val settings: CachedDeviceSettings? = null,
    val pairedClientsRevision: Int = 0,
    val errorCode: String? = null,
    val errorMessage: String? = null,
) {
    /**
     * Applies a live `aa.v3.Device/watch` (`snapshot` / `settings_updated`) payload in place
     * while preserving already-loaded `status.runtimes` and `status.agentScratchDirs`.
     */
    fun patchFromDeviceInfo(
        info: DeviceWatchEventDeviceInfo,
        fallbackMode: String? = null,
    ): CachedDeviceInfoState = patchFromFields(
        deviceId = info.deviceId,
        deviceName = info.deviceName,
        deviceColor = info.deviceColor,
        platform = info.platform,
        arch = info.arch,
        hostname = info.hostname,
        osRelease = info.osRelease,
        nodeVersion = info.nodeVersion,
        uptimeSeconds = info.uptimeSeconds,
        maxRpcFileBytes = info.maxRpcFileBytes,
        connectorVersion = info.connectorVersion,
        mode = info.mode,
        allowMcp = info.allowMcp,
        scratchRoot = info.scratchRoot,
        deviceSettings = info.settings,
        fallbackMode = fallbackMode,
    )

    /** Applies a `Device/info` unary response while preserving `status.runtimes` and `status.agentScratchDirs`. */
    fun patchFromDeviceInfo(
        info: DeviceInfo,
        fallbackMode: String? = null,
    ): CachedDeviceInfoState = patchFromFields(
        deviceId = info.deviceId,
        deviceName = info.deviceName,
        deviceColor = info.deviceColor,
        platform = info.platform,
        arch = info.arch,
        hostname = info.hostname,
        osRelease = info.osRelease,
        nodeVersion = info.nodeVersion,
        uptimeSeconds = info.uptimeSeconds,
        maxRpcFileBytes = info.maxRpcFileBytes,
        connectorVersion = info.connectorVersion,
        mode = info.mode,
        allowMcp = info.allowMcp,
        scratchRoot = info.scratchRoot,
        deviceSettings = info.settings,
        fallbackMode = fallbackMode,
    )

    private fun patchFromFields(
        deviceId: String,
        deviceName: String,
        deviceColor: String?,
        platform: String,
        arch: String,
        hostname: String,
        osRelease: String,
        nodeVersion: String,
        uptimeSeconds: Long,
        maxRpcFileBytes: Long,
        connectorVersion: String,
        mode: String?,
        allowMcp: Boolean,
        scratchRoot: String,
        deviceSettings: DeviceInfoDeviceSettings,
        fallbackMode: String?,
    ): CachedDeviceInfoState {
        val effectiveMode = mode?.takeIf { it.isNotBlank() }
            ?: fallbackMode?.takeIf { it.isNotBlank() }
            ?: settings?.mode
            ?: status?.mode
            ?: "normal"
        val resolvedColor = DeviceSync.normalizeDeviceColor(deviceColor ?: deviceSettings.deviceColor)
        val resolvedSettingsName = deviceSettings.deviceName?.trim()?.takeIf { it.isNotEmpty() }
            ?: deviceName.trim().takeIf { it.isNotEmpty() }

        val nextSettings = CachedDeviceSettings(
            mode = effectiveMode,
            allowMcp = allowMcp,
            requirePairingConfirm = settings?.requirePairingConfirm ?: true,
            maxRpcFileBytes = maxRpcFileBytes.takeIf { it > 0L }
                ?: settings?.maxRpcFileBytes
                ?: CachedDeviceSettings.DEFAULT_MAX_RPC_FILE_BYTES,
            deviceName = resolvedSettingsName,
            deviceColor = resolvedColor,
            idleSleepSeconds = deviceSettings.idleSleepSeconds,
            sortMode = deviceSettings.sortMode.ifBlank { "recent" },
            defaultCwd = deviceSettings.defaultCwd,
            telemetryEnabled = deviceSettings.telemetryEnabled,
            telemetryEnvDisabled = deviceSettings.telemetryEnvDisabled,
        )

        val nextStatus = CachedDeviceStatus(
            deviceId = deviceId,
            deviceName = deviceName,
            platform = platform,
            hostname = hostname,
            cwd = deviceSettings.defaultCwd ?: "~",
            arch = arch,
            nodeVersion = nodeVersion.ifBlank { osRelease },
            connectorVersion = connectorVersion,
            uptimeSeconds = uptimeSeconds,
            mode = effectiveMode,
            allowMcp = allowMcp,
            scratchRoot = scratchRoot,
            runtimes = status?.runtimes.orEmpty(),
            agentScratchDirs = status?.agentScratchDirs.orEmpty(),
        )

        if (settings == nextSettings && status == nextStatus && errorCode == null && errorMessage == null) {
            return this
        }
        return copy(
            status = nextStatus,
            settings = nextSettings,
            errorCode = null,
            errorMessage = null,
        )
    }

    /**
     * Aligns cached status/settings name & color with authoritative `watch_devices` updates,
     * including clearing `settings.deviceColor` to `null` when [hasColorPatch] is true and [color] is null.
     */
    fun patchAppearance(
        name: String? = null,
        hasColorPatch: Boolean = false,
        color: String? = null,
    ): CachedDeviceInfoState {
        if (status == null && settings == null) return this
        val nextName = name?.trim()?.takeIf { it.isNotEmpty() }
        val normalizedColor = if (hasColorPatch) DeviceSync.normalizeDeviceColor(color) else null
        var nextStatus = status
        var nextSettings = settings
        var changed = false

        if (nextStatus != null && nextName != null && nextStatus.deviceName != nextName) {
            nextStatus = nextStatus.copy(deviceName = nextName)
            changed = true
        }
        if (nextSettings != null) {
            val nameDiff = nextName != null && nextSettings.deviceName != nextName
            val colorDiff = hasColorPatch && nextSettings.deviceColor != normalizedColor
            if (nameDiff || colorDiff) {
                nextSettings = nextSettings.copy(
                    deviceName = if (nameDiff) nextName else nextSettings.deviceName,
                    deviceColor = if (colorDiff) normalizedColor else nextSettings.deviceColor,
                )
                changed = true
            }
        }
        return if (changed) copy(status = nextStatus, settings = nextSettings) else this
    }

    /** Patches cached device telemetry settings in place (supports optimistic toggle & error revert). */
    fun patchTelemetry(
        telemetryEnabled: Boolean?,
        telemetryEnvDisabled: Boolean? = settings?.telemetryEnvDisabled,
    ): CachedDeviceInfoState {
        val base = settings ?: CachedDeviceSettings(
            mode = status?.mode ?: "normal",
            allowMcp = status?.allowMcp ?: false,
        )
        val nextSettings = base.copy(
            telemetryEnabled = telemetryEnabled,
            telemetryEnvDisabled = telemetryEnvDisabled,
        )
        return if (settings == nextSettings) this else copy(settings = nextSettings)
    }

    fun bumpPairedClients(): CachedDeviceInfoState =
        copy(pairedClientsRevision = pairedClientsRevision + 1)

    fun clearError(): CachedDeviceInfoState =
        if (errorCode == null && errorMessage == null) this else copy(errorCode = null, errorMessage = null)

    fun withError(code: String, message: String): CachedDeviceInfoState =
        copy(errorCode = code, errorMessage = message)

    /** Syncs raw `aa.v3.Agents` watch payloads into cached `status.runtimes` and `status.agentScratchDirs`. */
    fun syncAgentInfos(infos: List<AgentsListResponseAgentInfo>): CachedDeviceInfoState {
        val currentStatus = status ?: return this
        val nextRuntimes = infos
            .filter { it.installed && it.enabled }
            .map { CachedDeviceRuntime(id = it.agentId, name = it.name, usage = it.usageSupported) }
        val nextScratch = currentStatus.agentScratchDirs.toMutableMap()
        var scratchChanged = false
        for (a in infos) {
            val prev = nextScratch[a.agentId]
            if (prev == null || prev != a.scratchDirs) {
                nextScratch[a.agentId] = a.scratchDirs.toList()
                scratchChanged = true
            }
        }
        if (currentStatus.runtimes == nextRuntimes && !scratchChanged) return this
        return copy(
            status = currentStatus.copy(
                runtimes = nextRuntimes,
                agentScratchDirs = nextScratch,
            ),
        )
    }
}

object DeviceSync {
    private val LOCAL_HOSTNAME_SUFFIX = Regex("""\.local\.?$""", RegexOption.IGNORE_CASE)

    fun classifyDeviceUpsertTransition(
        prev: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        hasTrust: Boolean,
        isActivatedEncrypted: Boolean,
        isLocal: Boolean = false,
    ): DeviceUpsertTransition {
        val wentOffline = !isLocal && prev?.presence == "online" && next.presence == "offline"
        val cameOnline = !isLocal && prev?.presence != "online" && next.presence == "online"
        val switchedToEncryptedUnpaired =
            !isLocal && prev?.modeHint != "encrypted" && next.modeHint == "encrypted" && !hasTrust
        val switchedToNormal =
            !isLocal && prev?.modeHint == "encrypted" && next.modeHint == "normal"
        val shouldAutoReconnectEncrypted =
            cameOnline && next.modeHint == "encrypted" && hasTrust && isActivatedEncrypted
        val shouldRefreshNormalOnline =
            cameOnline && next.modeHint == "normal" && !hasTrust
        val appearanceChanged = prev != null &&
            (prev.name != next.name || normalizeDeviceColor(prev.color) != normalizeDeviceColor(next.color))

        return DeviceUpsertTransition(
            wentOffline = wentOffline,
            cameOnline = cameOnline,
            switchedToEncryptedUnpaired = switchedToEncryptedUnpaired,
            switchedToNormal = switchedToNormal,
            shouldAutoReconnectEncrypted = shouldAutoReconnectEncrypted,
            shouldRefreshNormalOnline = shouldRefreshNormalOnline,
            appearanceChanged = appearanceChanged,
        )
    }

    /** True when the control plane reports this device as shared from another owner (`ownership == "shared"`). */
    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean =
        device?.ownership == "shared"

    /**
     * Mirrors Web v3 `isIsolatedDrill`: both remote encrypted devices and shared devices stay isolated
     * inside "Work Devices" (never mixed into the personal top-level sidebar feed) and drill into Pane 2.
     */
    fun isIsolatedSidebarDevice(
        device: ListDevicesResponseDeviceRecord,
        hasTrust: Boolean,
    ): Boolean = isSharedDevice(device) || isRemoteEncryptedDevice(device, hasTrust)

    /**
     * Formats the Pane-2 subtitle for a shared device, matching Web/Desktop v3 `workbench-sidebar.tsx`:
     * `由 {owner} 共享 · 在线 / 离线 / 端到端加密 / 未配对 · 端到端加密 / 正在连接…`.
     */
    fun formatSharedDeviceSubtitle(
        ownerDisplayName: String?,
        online: Boolean,
        remoteEncrypted: Boolean,
        paired: Boolean,
        connecting: Boolean = false,
        fallbackOwner: String = "共享设备",
    ): String {
        val owner = ownerDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: fallbackOwner
        val suffix = if (remoteEncrypted) {
            when {
                !online -> "离线"
                !paired -> "未配对 · 端到端加密"
                connecting -> "正在连接…"
                else -> "端到端加密"
            }
        } else {
            if (online) "在线" else "离线"
        }
        return "由 $owner 共享 · $suffix"
    }

    /**
     * Resolves the effective device color token for rendering:
     * - For shared devices, collaborator's local preference takes priority over server `device.color`.
     * - For owned devices, authoritative server `device.color` takes priority over local fallback.
     */
    fun resolveEffectiveDeviceColor(
        deviceId: String,
        serverColor: String?,
        isShared: Boolean,
        localOverrides: Map<String, String> = emptyMap(),
    ): String? {
        val local = normalizeDeviceColor(localOverrides[deviceId])
        val remote = normalizeDeviceColor(serverColor)
        return if (isShared) (local ?: remote) else (remote ?: local)
    }

    /**
     * 1:1 Kotlin port of `web-v3/lib/workbench/authors.ts` `resolveMessageAuthorLabel`:
     * When `authorUserId` is present and differs from `myUserId`, ALWAYS returns the collaborator's
     * display name (even when sent from the same client platform), falling back to [collaboratorFallback].
     */
    fun resolveMessageAuthorLabel(
        author: String?,
        authorPlatform: String?,
        authorUserId: String?,
        authorName: String?,
        myUserId: String?,
        currentPlatform: String = "android",
        collaboratorFallback: String = "协作者",
    ): String? {
        val trimmedAuthor = author?.trim().orEmpty()
        val trimmedAuthorUserId = authorUserId?.trim().orEmpty()
        val trimmedAuthorName = authorName?.trim().orEmpty()
        val trimmedMyUserId = myUserId?.trim().orEmpty()

        if (trimmedAuthorUserId.isNotEmpty() && trimmedMyUserId.isNotEmpty() && trimmedAuthorUserId != trimmedMyUserId) {
            if (trimmedAuthorName.isNotEmpty()) return trimmedAuthorName
            if (trimmedAuthor.isNotEmpty() &&
                !trimmedAuthor.startsWith("principal:") &&
                !trimmedAuthor.startsWith("share:") &&
                !trimmedAuthor.startsWith("user:") &&
                !trimmedAuthor.startsWith("e2e:") &&
                !trimmedAuthor.startsWith("local:")
            ) {
                return trimmedAuthor
            }
            return collaboratorFallback
        }

        val platform = authorPlatform?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (platform != null && platform == currentPlatform.lowercase()) return null
        return when (platform) {
            "ios" -> "来自 iPhone / iPad"
            "android" -> "来自 Android"
            "desktop" -> "来自桌面端"
            "web" -> "来自网页端"
            "cli" -> "来自 CLI"
            else -> null
        }
    }

    /** Matches `server-v3`'s `MAX_ACTIVE_SHARES_PER_DEVICE` so share links stay reusable during validity. */
    const val REUSABLE_SHARE_INVITE_MAX_USES: Int = 20

    /**
     * Derives the owner-side master toggle ("允许分享这台电脑") state strictly from live lists + in-session toggle:
     * starts ON iff active shares or active invites exist, OFF when both are empty (zero local-storage drift).
     */
    fun isDeviceSharingMasterEnabled(
        sharesCount: Int,
        invitesCount: Int,
        userEnabled: Boolean,
    ): Boolean = sharesCount > 0 || invitesCount > 0 || userEnabled

    /**
     * Formats an active share link title matching PR #1068 (`device-share-panel.tsx`):
     * `有效期至 {time}` (plus ` · 仅限 {email}` only when a legacy email-restricted link exists).
     */
    fun formatShareInviteHeadline(
        formattedExpiry: String,
        legacyInviteeEmail: String? = null,
    ): String {
        val base = "有效期至 $formattedExpiry"
        val email = legacyInviteeEmail?.trim()?.takeIf { it.isNotEmpty() }
        return if (email != null) "$base · 仅限 $email" else base
    }

    /** Formats active share link acceptance count (`已有 {n} 人接受` / `尚无人接受`). */
    fun formatShareInviteSubtitle(useCount: Int): String =
        if (useCount > 0) "已有 $useCount 人接受" else "尚无人接受"

    data class DisableAllDeviceSharingResult(
        val allSucceeded: Boolean,
        val anyDeviceNotifyDeferred: Boolean,
        val firstFailure: Throwable?,
    )

    /**
     * Concurrently revokes every active collaborator share and every active invite link
     * (matching `Promise.allSettled` in `web-v3/components/workbench/device-share-panel.tsx`).
     * Never silently swallows failures: returns [DisableAllDeviceSharingResult.firstFailure] so the caller
     * reloads the authoritative list and surfaces the error.
     */
    suspend fun disableAllDeviceSharing(
        shares: List<DeviceShareMemberView>,
        invites: List<DeviceShareInviteView>,
        revokeShare: suspend (shareId: String) -> RevokeShareResponse,
        revokeInvite: suspend (inviteId: String) -> Boolean,
    ): DisableAllDeviceSharingResult = supervisorScope {
        val shareDeferreds = shares.map { s ->
            async { runCatching { revokeShare(s.shareId) } }
        }
        val inviteDeferreds = invites.map { inv ->
            async { runCatching { revokeInvite(inv.inviteId) } }
        }
        val shareResults = shareDeferreds.awaitAll()
        val inviteResults = inviteDeferreds.awaitAll()
        val firstFailure = shareResults.firstNotNullOfOrNull { it.exceptionOrNull() }
            ?: inviteResults.firstNotNullOfOrNull { it.exceptionOrNull() }
        if (firstFailure != null) {
            return@supervisorScope DisableAllDeviceSharingResult(
                allSucceeded = false,
                anyDeviceNotifyDeferred = false,
                firstFailure = firstFailure,
            )
        }
        val anyDeferred = shareResults.any { it.getOrNull()?.deviceNotified == false }
        DisableAllDeviceSharingResult(
            allSucceeded = true,
            anyDeviceNotifyDeferred = anyDeferred,
            firstFailure = null,
        )
    }

    /**
     * Mirrors Web v3 `isRemoteEncryptedDevice`: as long as a local E2EE pin exists,
     * the device stays treated as a protected device even if `mode_hint` flips to `"normal"`.
     */
    fun isRemoteEncryptedDevice(
        device: ListDevicesResponseDeviceRecord,
        hasTrust: Boolean,
    ): Boolean = device.modeHint == "encrypted" || hasTrust

    /** True when the remote device reports `"normal"` mode while a local E2EE pin is still stored. */
    fun isNormalModeDowngraded(
        device: ListDevicesResponseDeviceRecord,
        hasTrust: Boolean,
    ): Boolean = device.modeHint == "normal" && hasTrust

    /** Returns all remote devices currently reporting `"normal"` mode while locally pinned for E2EE. */
    fun normalModeDowngradeDevices(
        devices: List<ListDevicesResponseDeviceRecord>,
        trustedDeviceIds: Set<String>,
    ): List<ListDevicesResponseDeviceRecord> =
        devices.filter { it.modeHint == "normal" && it.id in trustedDeviceIds }

    /** Prefers the live device record's name over the frozen pairing-time `device_name_hint`. */
    fun resolveTrustedDeviceLabel(
        trust: DeviceTrustRecord,
        devices: List<ListDevicesResponseDeviceRecord>,
    ): String {
        val liveName = devices.firstOrNull { it.id == trust.deviceId }?.name?.trim()
        if (!liveName.isNullOrEmpty()) return liveName
        val hint = trust.deviceNameHint?.trim()
        if (!hint.isNullOrEmpty()) return hint
        return trust.deviceId
    }

    fun stripLocalHostnameSuffix(hostname: String?): String {
        val trimmed = hostname?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        return trimmed.replace(LOCAL_HOSTNAME_SUFFIX, "")
    }

    /**
     * Unified device display name fallback chain:
     * `settings.device_name` -> control-plane `device.name` -> `status.device_name` -> cleaned `hostname` -> `device_id`.
     * Never prioritizes `.local` hostname ahead of `device.name`.
     */
    fun resolveDeviceDisplayName(
        settingsName: String? = null,
        deviceName: String? = null,
        statusName: String? = null,
        hostname: String? = null,
        deviceId: String,
    ): String {
        settingsName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        deviceName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        statusName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        stripLocalHostnameSuffix(hostname).takeIf { it.isNotEmpty() }?.let { return it }
        return deviceId
    }

    fun normalizeDeviceColor(raw: String?): String? =
        raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

    /**
     * Reconciles cached per-device color overrides against authoritative server `DeviceRecord.color`.
     * Returns a new map only if an entry changed (including clearing a stale local color when server cleared it to `null`).
     */
    fun reconcileDeviceColorPreferences(
        current: Map<String, String>?,
        devices: List<ListDevicesResponseDeviceRecord>,
    ): Map<String, String>? {
        var next: MutableMap<String, String>? = null
        for (dev in devices) {
            // Collaborators keep their own local color overrides for shared devices; never overwrite from server.
            if (isSharedDevice(dev)) continue
            val normalized = normalizeDeviceColor(dev.color)
            val existing = (next ?: current)?.get(dev.id)
            if (existing == normalized) continue
            if (next == null) next = (current ?: emptyMap()).toMutableMap()
            if (normalized != null) {
                next[dev.id] = normalized
            } else {
                next.remove(dev.id)
            }
        }
        return next
    }

    /** True when an RPC error indicates the remote Connector is older and does not implement the stream method. */
    fun isMethodNotFoundError(err: Throwable?): Boolean {
        var cur = err
        var depth = 0
        while (cur != null && depth < 6) {
            if (cur is MethodNotFoundException) return true
            if (cur is MeshCallException) {
                val reason = cur.reason?.lowercase()
                if (reason == "method_not_found" || reason == "unimplemented") return true
            }
            val msg = cur.message?.lowercase().orEmpty()
            if ("method_not_found" in msg || "method not found" in msg || "unimplemented" in msg) {
                return true
            }
            cur = cur.cause
            depth += 1
        }
        return false
    }

    /** Applies an `aa.v3.Agents/watch` event (`snapshot` or `upsert`) onto a keyed agent map. */
    fun applyAgentsWatchEvent(
        current: Map<String, AgentsListResponseAgentInfo>,
        event: AgentsEvent,
    ): Map<String, AgentsListResponseAgentInfo> = when {
        event.type == "snapshot" -> {
            val next = LinkedHashMap<String, AgentsListResponseAgentInfo>()
            for (agent in event.agents.orEmpty()) {
                next[agent.agentId] = agent
            }
            next
        }
        event.agent != null -> {
            val next = LinkedHashMap(current)
            next[event.agent.agentId] = event.agent
            next
        }
        else -> current
    }

    /** Returns ordered enabled & installed agent IDs from an `aa.v3.Agents/watch` state map. */
    fun enabledInstalledAgents(
        agents: Collection<AgentsListResponseAgentInfo>,
    ): List<AgentsListResponseAgentInfo> = agents.filter { it.installed && it.enabled }

    /** True when a MeshCall / transport failure is transient and warrants tunnel invalidation + retry. */
    fun isRetryableTransportError(err: Throwable): Boolean = when (err) {
        is UnauthenticatedException, is UnavailableException, is DeadlineExceededException -> true
        is MeshCallException -> false
        else -> true
    }
}
