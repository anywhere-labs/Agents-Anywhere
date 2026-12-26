/*
 * Per-(account, device) versioned project snapshot & optimistic mutation store.
 *
 * Invariants:
 * - Every account scope transition increments `activeAccountEpoch` and isolates in-flight tokens
 *   from previous accounts or previous sessions of the same account.
 * - Every accepted refresh, watch update, mutation begin/commit/rollback, or device removal
 *   strictly increments the monotonic per-device `version` counter (never relying on `updatedAt`
 *   timestamps to infer deletes or reorders).
 * - Any refresh snapshot (or initial watch snapshot) started before a newer mutation/watch update
 *   on that device is discarded for that device only.
 * - Optimistic mutations overlay on top of the latest authoritative per-device list; rolling back
 *   a failed mutation removes ONLY that specific mutation while preserving all concurrent watch
 *   updates and independent mutations on other projects.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarTree
import kotlinx.coroutines.CancellationException

data class ProjectRefreshToken(
    val accountEpoch: Long,
    val accountScope: String,
    val deviceId: String,
    val startedVersion: Long,
    val deviceGeneration: Long = 0L,
)

data class ProjectWatchToken(
    val accountEpoch: Long,
    val accountScope: String,
    val deviceId: String,
    val openedVersion: Long,
    val deviceGeneration: Long = 0L,
)

enum class ProjectMutationKind {
    CREATE,
    UPDATE,
    DELETE,
    REORDER,
}

data class ProjectMutationToken(
    val accountEpoch: Long,
    val accountScope: String,
    val deviceId: String,
    val mutationId: Long,
    val kind: ProjectMutationKind,
    val deviceGeneration: Long = 0L,
)

/**
 * Frozen `(accountEpoch, accountScope, deviceId, deviceGeneration)` snapshot captured at the
 * start of a single-step or multi-step (compound) project mutation so every suspension point
 * can re-verify that the account and device lifecycle have not changed before dispatching the
 * next write RPC.
 */
data class ProjectDeviceLifecycleToken(
    val accountEpoch: Long,
    val accountScope: String,
    val deviceId: String,
    val deviceGeneration: Long,
)

private sealed interface PendingProjectMutation {
    val mutationId: Long

    data class Create(
        override val mutationId: Long,
        val tempId: String,
        val canonicalCwd: String,
        val item: SidebarProjectInput,
    ) : PendingProjectMutation

    data class Update(
        override val mutationId: Long,
        val projectId: String?,
        val cwd: String?,
        val canonicalCwd: String,
        val fallbackName: String?,
        val name: String?,
        val pinned: Boolean?,
        val archived: Boolean?,
        val manual: Boolean?,
        val sortKey: String?,
    ) : PendingProjectMutation

    data class Delete(
        override val mutationId: Long,
        val projectId: String,
        val canonicalCwd: String,
    ) : PendingProjectMutation

    data class Reorder(
        override val mutationId: Long,
        val projectId: String,
        val targetSortKey: String?,
        val prevId: String?,
        val nextId: String?,
    ) : PendingProjectMutation
}

/**
 * Pure JVM, thread-safe coordinator for `projectsByDevice` (single source of truth shared between
 * `WorkspaceSyncEngine` and `:core` unit tests).
 */
class DeviceProjectsStore(initialAccountScope: String = DEFAULT_ACCOUNT_SCOPE) {
    private val lock = Any()
    private var activeAccountScope: String = initialAccountScope
    private var activeAccountEpoch: Long = 1L
    private var nextMutationId: Long = 0L

    private val versionByDevice = HashMap<String, Long>()
    private val deviceGenerationByDevice = HashMap<String, Long>()
    private val authoritativeByDevice = HashMap<String, List<SidebarProjectInput>>()
    private val pendingByDevice = HashMap<String, MutableList<PendingProjectMutation>>()
    private var visibleSnapshot: Map<String, List<SidebarProjectInput>> = emptyMap()

    fun currentAccountScope(): String = synchronized(lock) { activeAccountScope }

    fun currentAccountEpoch(): Long = synchronized(lock) { activeAccountEpoch }

    fun deviceVersion(deviceId: String): Long = synchronized(lock) { versionByDevice[deviceId] ?: 0L }

    fun deviceGeneration(deviceId: String): Long = synchronized(lock) { deviceGenerationByDevice[deviceId] ?: 0L }

    fun snapshotMap(): Map<String, List<SidebarProjectInput>> = synchronized(lock) { visibleSnapshot }

    fun projectsForDevice(deviceId: String): List<SidebarProjectInput> =
        synchronized(lock) { visibleSnapshot[deviceId].orEmpty() }

    fun isSameAccount(token: ProjectRefreshToken): Boolean = synchronized(lock) {
        token.accountEpoch == activeAccountEpoch && token.accountScope == activeAccountScope
    }

    fun isSameAccount(token: ProjectWatchToken): Boolean = synchronized(lock) {
        token.accountEpoch == activeAccountEpoch && token.accountScope == activeAccountScope
    }

    fun isCurrentDeviceLifecycle(token: ProjectRefreshToken): Boolean = synchronized(lock) {
        matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)
    }

    fun isCurrentDeviceLifecycle(token: ProjectWatchToken): Boolean = synchronized(lock) {
        matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)
    }

    fun isCurrentDeviceLifecycle(token: ProjectMutationToken): Boolean = synchronized(lock) {
        matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)
    }

    fun captureDeviceLifecycle(accountScope: String, deviceId: String): ProjectDeviceLifecycleToken =
        synchronized(lock) {
            if (accountScope != activeAccountScope) {
                return@synchronized ProjectDeviceLifecycleToken(
                    accountEpoch = EXPIRED_EPOCH,
                    accountScope = accountScope,
                    deviceId = deviceId,
                    deviceGeneration = EXPIRED_GENERATION,
                )
            }
            val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
            ProjectDeviceLifecycleToken(
                accountEpoch = activeAccountEpoch,
                accountScope = accountScope,
                deviceId = deviceId,
                deviceGeneration = gen,
            )
        }

    fun isCurrentDeviceLifecycle(token: ProjectDeviceLifecycleToken): Boolean = synchronized(lock) {
        matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)
    }

    /** Switches to [accountScope], clearing cached project state and invalidating all prior tokens. */
    fun switchAccount(accountScope: String) = synchronized(lock) {
        activeAccountScope = accountScope
        activeAccountEpoch += 1L
        versionByDevice.clear()
        deviceGenerationByDevice.clear()
        authoritativeByDevice.clear()
        pendingByDevice.clear()
        visibleSnapshot = emptyMap()
    }

    /** Replaces all project lists directly (used only by debug demo preview fixtures). */
    fun replaceAllForDebugDemo(projectsByDevice: Map<String, List<SidebarProjectInput>>) = synchronized(lock) {
        activeAccountEpoch += 1L
        versionByDevice.clear()
        deviceGenerationByDevice.clear()
        authoritativeByDevice.clear()
        pendingByDevice.clear()
        val next = LinkedHashMap<String, List<SidebarProjectInput>>(projectsByDevice.size)
        for ((deviceId, list) in projectsByDevice) {
            val copy = list.toList()
            authoritativeByDevice[deviceId] = copy
            versionByDevice[deviceId] = 1L
            deviceGenerationByDevice[deviceId] = 0L
            next[deviceId] = copy
        }
        visibleSnapshot = next
    }

    /**
     * Removes a device's projects and bumps its monotonic lifecycle generation and version so
     * no in-flight refresh, watch event, or late mutation commit can resurrect cached state.
     */
    fun removeDevice(accountScope: String, deviceId: String) = synchronized(lock) {
        if (accountScope != activeAccountScope) return@synchronized
        authoritativeByDevice.remove(deviceId)
        pendingByDevice.remove(deviceId)
        bumpDeviceGenerationLocked(deviceId)
        bumpVersionLocked(deviceId)
        if (deviceId in visibleSnapshot) {
            visibleSnapshot = visibleSnapshot - deviceId
        }
    }

    /** Retains only [retainedDeviceIds], clearing removed devices and bumping their generations & versions. */
    fun retainDevices(accountScope: String, retainedDeviceIds: Set<String>) = synchronized(lock) {
        if (accountScope != activeAccountScope) return@synchronized
        val removedIds = (
            authoritativeByDevice.keys +
                pendingByDevice.keys +
                visibleSnapshot.keys +
                deviceGenerationByDevice.keys
            ).filterTo(HashSet()) { it !in retainedDeviceIds }
        if (removedIds.isEmpty()) return@synchronized
        var touchedVisible = false
        for (id in removedIds) {
            authoritativeByDevice.remove(id)
            pendingByDevice.remove(id)
            bumpDeviceGenerationLocked(id)
            bumpVersionLocked(id)
            if (id in visibleSnapshot) touchedVisible = true
        }
        if (touchedVisible) {
            visibleSnapshot = visibleSnapshot.filterKeys { it in retainedDeviceIds }
        }
    }

    // ── Refresh Snapshot Protocol ──

    fun beginRefresh(accountScope: String, deviceId: String): ProjectRefreshToken = synchronized(lock) {
        if (accountScope != activeAccountScope) {
            return@synchronized ProjectRefreshToken(
                accountEpoch = EXPIRED_EPOCH,
                accountScope = accountScope,
                deviceId = deviceId,
                startedVersion = -1L,
                deviceGeneration = EXPIRED_GENERATION,
            )
        }
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        ProjectRefreshToken(
            accountEpoch = activeAccountEpoch,
            accountScope = accountScope,
            deviceId = deviceId,
            startedVersion = versionByDevice[deviceId] ?: 0L,
            deviceGeneration = gen,
        )
    }

    fun beginFullRefresh(accountScope: String, deviceIds: Collection<String>): Map<String, ProjectRefreshToken> =
        synchronized(lock) {
            val out = LinkedHashMap<String, ProjectRefreshToken>(deviceIds.size)
            for (deviceId in deviceIds) {
                out[deviceId] = beginRefresh(accountScope, deviceId)
            }
            out
        }

    /**
     * Commits a refresh snapshot ONLY if the account scope/epoch and device lifecycle generation
     * are unchanged, no newer snapshot, watch event, mutation, or device removal advanced
     * [token.deviceId]'s version since [beginRefresh], and no local optimistic mutation is currently
     * in flight for that device.
     */
    fun commitRefresh(token: ProjectRefreshToken, projects: List<SidebarProjectInput>): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)) {
            return@synchronized false
        }
        val curVersion = versionByDevice[token.deviceId] ?: 0L
        if (curVersion != token.startedVersion) {
            return@synchronized false
        }
        if (!pendingByDevice[token.deviceId].isNullOrEmpty()) {
            return@synchronized false
        }
        authoritativeByDevice[token.deviceId] = projects.toList()
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    /**
     * Commits a multi-device refresh batch per device so mutating one device discards ONLY that
     * device's stale snapshot while accepting untouched devices. Returns accepted device IDs.
     */
    fun commitFullRefresh(
        tokens: Map<String, ProjectRefreshToken>,
        snapshotsByDevice: Map<String, List<SidebarProjectInput>>,
    ): Set<String> = synchronized(lock) {
        val accepted = LinkedHashSet<String>()
        for ((deviceId, token) in tokens) {
            val snapshot = snapshotsByDevice[deviceId] ?: continue
            if (commitRefresh(token, snapshot)) {
                accepted.add(deviceId)
            }
        }
        accepted
    }

    // ── Watch Stream Protocol ──

    fun beginWatchStream(accountScope: String, deviceId: String): ProjectWatchToken = synchronized(lock) {
        if (accountScope != activeAccountScope) {
            return@synchronized ProjectWatchToken(
                accountEpoch = EXPIRED_EPOCH,
                accountScope = accountScope,
                deviceId = deviceId,
                openedVersion = -1L,
                deviceGeneration = EXPIRED_GENERATION,
            )
        }
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        ProjectWatchToken(
            accountEpoch = activeAccountEpoch,
            accountScope = accountScope,
            deviceId = deviceId,
            openedVersion = versionByDevice[deviceId] ?: 0L,
            deviceGeneration = gen,
        )
    }

    /**
     * Applies an initial `Device/watch` `"snapshot"` event ONLY if the device lifecycle is current,
     * no newer mutation/watch event occurred after the watch stream began opening, and no local
     * mutation is currently pending.
     */
    fun applyWatchSnapshot(token: ProjectWatchToken, projects: List<SidebarProjectInput>): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)) {
            return@synchronized false
        }
        val curVersion = versionByDevice[token.deviceId] ?: 0L
        if (curVersion != token.openedVersion || !pendingByDevice[token.deviceId].isNullOrEmpty()) {
            return@synchronized false
        }
        authoritativeByDevice[token.deviceId] = projects.toList()
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    /**
     * Applies a live `Device/watch` `"projects_updated"` push event: replaces the authoritative
     * server list, bumps the device version (invalidating any older in-flight refresh), and keeps
     * any still-in-flight local optimistic mutations layered cleanly on top.
     */
    fun applyWatchProjectsUpdated(token: ProjectWatchToken, projects: List<SidebarProjectInput>): Boolean =
        synchronized(lock) {
            if (!matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)) {
                return@synchronized false
            }
            authoritativeByDevice[token.deviceId] = projects.toList()
            bumpVersionLocked(token.deviceId)
            recomputeVisibleLocked(token.deviceId)
            true
        }

    fun applyWatchProjectsUpdated(
        accountScope: String,
        deviceId: String,
        projects: List<SidebarProjectInput>,
    ): Boolean = synchronized(lock) {
        if (accountScope != activeAccountScope) return@synchronized false
        authoritativeByDevice[deviceId] = projects.toList()
        bumpVersionLocked(deviceId)
        recomputeVisibleLocked(deviceId)
        true
    }

    // ── Scoped Optimistic Mutations & Rollback ──

    fun beginCreate(
        accountScope: String,
        deviceId: String,
        cwd: String,
        name: String,
        tempId: String = "pending-create:${++nextMutationId}",
        updatedAt: String = "",
    ): ProjectMutationToken = synchronized(lock) {
        val mutationId = ++nextMutationId
        if (accountScope != activeAccountScope) {
            return@synchronized expiredMutationToken(accountScope, deviceId, mutationId, ProjectMutationKind.CREATE)
        }
        val canonicalCwd = canonicalCwdOf(cwd)
        val item = SidebarProjectInput(
            id = tempId,
            cwd = cwd,
            name = name,
            pinned = false,
            manual = true,
            sortKey = "",
            archived = false,
            updatedAt = updatedAt,
        )
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        pendingByDevice.getOrPut(deviceId) { mutableListOf() }
            .add(PendingProjectMutation.Create(mutationId, tempId, canonicalCwd, item))
        bumpVersionLocked(deviceId)
        recomputeVisibleLocked(deviceId)
        ProjectMutationToken(activeAccountEpoch, accountScope, deviceId, mutationId, ProjectMutationKind.CREATE, gen)
    }

    fun commitCreate(token: ProjectMutationToken, resolvedItem: SidebarProjectInput): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token)) return@synchronized false
        val removed = removePendingLocked(token.deviceId, token.mutationId) as? PendingProjectMutation.Create
            ?: return@synchronized false
        val canonical = canonicalCwdOf(resolvedItem.cwd)
        val current = authoritativeByDevice[token.deviceId].orEmpty()
        val filtered = current.filterNot { existing ->
            existing.id == resolvedItem.id ||
                existing.id == removed.tempId ||
                (canonical.isNotEmpty() && canonicalCwdOf(existing.cwd) == canonical && existing.id.startsWith("pending"))
        }
        authoritativeByDevice[token.deviceId] = listOf(resolvedItem) + filtered
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    fun beginUpdate(
        accountScope: String,
        deviceId: String,
        projectId: String?,
        cwd: String? = null,
        fallbackName: String? = null,
        name: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
        manual: Boolean? = null,
        sortKey: String? = null,
    ): ProjectMutationToken = synchronized(lock) {
        val mutationId = ++nextMutationId
        if (accountScope != activeAccountScope) {
            return@synchronized expiredMutationToken(accountScope, deviceId, mutationId, ProjectMutationKind.UPDATE)
        }
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        val canonicalCwd = cwd?.let(::canonicalCwdOf).orEmpty()
        pendingByDevice.getOrPut(deviceId) { mutableListOf() }.add(
            PendingProjectMutation.Update(
                mutationId = mutationId,
                projectId = projectId,
                cwd = cwd,
                canonicalCwd = canonicalCwd,
                fallbackName = fallbackName,
                name = name,
                pinned = pinned,
                archived = archived,
                manual = manual,
                sortKey = sortKey,
            ),
        )
        bumpVersionLocked(deviceId)
        recomputeVisibleLocked(deviceId)
        ProjectMutationToken(activeAccountEpoch, accountScope, deviceId, mutationId, ProjectMutationKind.UPDATE, gen)
    }

    fun commitUpdate(
        token: ProjectMutationToken,
        resolvedRecord: SidebarProjectInput? = null,
    ): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token)) return@synchronized false
        val pending = removePendingLocked(token.deviceId, token.mutationId) as? PendingProjectMutation.Update
            ?: return@synchronized false
        val current = authoritativeByDevice[token.deviceId].orEmpty()
        val next = if (resolvedRecord != null) {
            val resolvedCanonical = canonicalCwdOf(resolvedRecord.cwd)
            val idx = current.indexOfFirst { item ->
                item.id == resolvedRecord.id ||
                    (pending.projectId != null && item.id == pending.projectId) ||
                    (resolvedCanonical.isNotEmpty() && canonicalCwdOf(item.cwd) == resolvedCanonical)
            }
            if (idx >= 0) {
                current.toMutableList().apply { this[idx] = resolvedRecord }
            } else {
                current + resolvedRecord
            }
        } else {
            applySingleMutation(current, pending)
        }
        authoritativeByDevice[token.deviceId] = next
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    fun beginDelete(
        accountScope: String,
        deviceId: String,
        projectId: String,
        cwd: String? = null,
    ): ProjectMutationToken = synchronized(lock) {
        val mutationId = ++nextMutationId
        if (accountScope != activeAccountScope) {
            return@synchronized expiredMutationToken(accountScope, deviceId, mutationId, ProjectMutationKind.DELETE)
        }
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        pendingByDevice.getOrPut(deviceId) { mutableListOf() }.add(
            PendingProjectMutation.Delete(
                mutationId = mutationId,
                projectId = projectId,
                canonicalCwd = cwd?.let(::canonicalCwdOf).orEmpty(),
            ),
        )
        bumpVersionLocked(deviceId)
        recomputeVisibleLocked(deviceId)
        ProjectMutationToken(activeAccountEpoch, accountScope, deviceId, mutationId, ProjectMutationKind.DELETE, gen)
    }

    fun commitDelete(token: ProjectMutationToken): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token)) return@synchronized false
        val pending = removePendingLocked(token.deviceId, token.mutationId) as? PendingProjectMutation.Delete
            ?: return@synchronized false
        val current = authoritativeByDevice[token.deviceId].orEmpty()
        authoritativeByDevice[token.deviceId] = applySingleMutation(current, pending)
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    fun beginReorder(
        accountScope: String,
        deviceId: String,
        projectId: String,
        targetSortKey: String? = null,
        prevId: String? = null,
        nextId: String? = null,
    ): ProjectMutationToken = synchronized(lock) {
        val mutationId = ++nextMutationId
        if (accountScope != activeAccountScope) {
            return@synchronized expiredMutationToken(accountScope, deviceId, mutationId, ProjectMutationKind.REORDER)
        }
        val gen = deviceGenerationByDevice.getOrPut(deviceId) { 0L }
        pendingByDevice.getOrPut(deviceId) { mutableListOf() }.add(
            PendingProjectMutation.Reorder(
                mutationId = mutationId,
                projectId = projectId,
                targetSortKey = targetSortKey,
                prevId = prevId,
                nextId = nextId,
            ),
        )
        bumpVersionLocked(deviceId)
        recomputeVisibleLocked(deviceId)
        ProjectMutationToken(activeAccountEpoch, accountScope, deviceId, mutationId, ProjectMutationKind.REORDER, gen)
    }

    fun commitReorder(
        token: ProjectMutationToken,
        resolvedRecord: SidebarProjectInput? = null,
    ): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token)) return@synchronized false
        val pending = removePendingLocked(token.deviceId, token.mutationId) as? PendingProjectMutation.Reorder
            ?: return@synchronized false
        val current = authoritativeByDevice[token.deviceId].orEmpty()
        val afterPosition = applySingleMutation(current, pending)
        val next = if (resolvedRecord != null) {
            val idx = afterPosition.indexOfFirst { it.id == resolvedRecord.id }
            if (idx >= 0) {
                afterPosition.toMutableList().apply { this[idx] = resolvedRecord }
            } else {
                afterPosition + resolvedRecord
            }
        } else {
            afterPosition
        }
        authoritativeByDevice[token.deviceId] = next
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    /**
     * Rolls back ONLY the failed mutation identified by [token], leaving the authoritative list
     * (including any concurrent watch updates) and all other pending mutations completely intact.
     */
    fun rollbackMutation(token: ProjectMutationToken): Boolean = synchronized(lock) {
        if (!matchesActiveLifecycleLocked(token)) return@synchronized false
        val removed = removePendingLocked(token.deviceId, token.mutationId) ?: return@synchronized false
        @Suppress("UNUSED_VARIABLE")
        val unused = removed
        bumpVersionLocked(token.deviceId)
        recomputeVisibleLocked(token.deviceId)
        true
    }

    // ── Internals ──

    private fun matchesActiveLifecycleLocked(
        accountEpoch: Long,
        accountScope: String,
        deviceId: String,
        deviceGeneration: Long,
    ): Boolean = accountEpoch == activeAccountEpoch &&
        accountScope == activeAccountScope &&
        (deviceGenerationByDevice[deviceId] ?: 0L) == deviceGeneration

    private fun matchesActiveLifecycleLocked(token: ProjectMutationToken): Boolean =
        matchesActiveLifecycleLocked(token.accountEpoch, token.accountScope, token.deviceId, token.deviceGeneration)

    private fun expiredMutationToken(
        accountScope: String,
        deviceId: String,
        mutationId: Long,
        kind: ProjectMutationKind,
    ): ProjectMutationToken = ProjectMutationToken(
        accountEpoch = EXPIRED_EPOCH,
        accountScope = accountScope,
        deviceId = deviceId,
        mutationId = mutationId,
        kind = kind,
        deviceGeneration = EXPIRED_GENERATION,
    )

    private fun bumpDeviceGenerationLocked(deviceId: String): Long {
        val next = (deviceGenerationByDevice[deviceId] ?: 0L) + 1L
        deviceGenerationByDevice[deviceId] = next
        return next
    }

    private fun bumpVersionLocked(deviceId: String): Long {
        val next = (versionByDevice[deviceId] ?: 0L) + 1L
        versionByDevice[deviceId] = next
        return next
    }

    private fun removePendingLocked(deviceId: String, mutationId: Long): PendingProjectMutation? {
        val list = pendingByDevice[deviceId] ?: return null
        val idx = list.indexOfFirst { it.mutationId == mutationId }
        if (idx < 0) return null
        val removed = list.removeAt(idx)
        if (list.isEmpty()) pendingByDevice.remove(deviceId)
        return removed
    }

    private fun recomputeVisibleLocked(deviceId: String) {
        val base = authoritativeByDevice[deviceId].orEmpty()
        val pending = pendingByDevice[deviceId].orEmpty()
        var effective = base
        for (mutation in pending) {
            effective = applySingleMutation(effective, mutation)
        }
        visibleSnapshot = if (effective.isEmpty() && !authoritativeByDevice.containsKey(deviceId)) {
            visibleSnapshot - deviceId
        } else {
            visibleSnapshot + (deviceId to effective)
        }
    }

    private fun applySingleMutation(
        list: List<SidebarProjectInput>,
        mutation: PendingProjectMutation,
    ): List<SidebarProjectInput> = when (mutation) {
        is PendingProjectMutation.Create -> {
            val alreadyExists = list.any { item ->
                item.id == mutation.tempId ||
                    (mutation.canonicalCwd.isNotEmpty() && canonicalCwdOf(item.cwd) == mutation.canonicalCwd)
            }
            if (alreadyExists) list else listOf(mutation.item) + list
        }

        is PendingProjectMutation.Update -> {
            val idx = list.indexOfFirst { item ->
                (mutation.projectId != null && item.id == mutation.projectId) ||
                    (mutation.canonicalCwd.isNotEmpty() && canonicalCwdOf(item.cwd) == mutation.canonicalCwd)
            }
            if (idx >= 0) {
                val target = list[idx]
                val patched = target.copy(
                    name = mutation.name ?: target.name,
                    pinned = mutation.pinned ?: target.pinned,
                    archived = mutation.archived ?: target.archived,
                    manual = mutation.manual ?: target.manual,
                    sortKey = mutation.sortKey ?: target.sortKey,
                )
                list.toMutableList().apply { this[idx] = patched }
            } else if (!mutation.cwd.isNullOrBlank()) {
                val syntheticId = mutation.projectId ?: "pending:${mutation.canonicalCwd}"
                list + SidebarProjectInput(
                    id = syntheticId,
                    cwd = mutation.cwd,
                    name = mutation.name ?: mutation.fallbackName.orEmpty(),
                    pinned = mutation.pinned ?: false,
                    manual = mutation.manual ?: false,
                    sortKey = mutation.sortKey.orEmpty(),
                    archived = mutation.archived ?: false,
                )
            } else {
                list
            }
        }

        is PendingProjectMutation.Delete -> list.filterNot { item ->
            item.id == mutation.projectId ||
                (mutation.canonicalCwd.isNotEmpty() && canonicalCwdOf(item.cwd) == mutation.canonicalCwd)
        }

        is PendingProjectMutation.Reorder -> {
            val idx = list.indexOfFirst { it.id == mutation.projectId }
            if (idx < 0) return list
            val moved = list[idx].let { item ->
                if (mutation.targetSortKey != null) item.copy(sortKey = mutation.targetSortKey) else item
            }
            val remaining = list.toMutableList().apply { removeAt(idx) }
            val insertIdx = when {
                mutation.prevId != null -> {
                    val prevIdx = remaining.indexOfFirst { it.id == mutation.prevId }
                    if (prevIdx >= 0) prevIdx + 1 else idx.coerceAtMost(remaining.size)
                }
                mutation.nextId != null -> {
                    val nextIdx = remaining.indexOfFirst { it.id == mutation.nextId }
                    if (nextIdx >= 0) nextIdx else idx.coerceAtMost(remaining.size)
                }
                else -> idx.coerceAtMost(remaining.size)
            }
            remaining.add(insertIdx, moved)
            remaining
        }
    }

    private fun canonicalCwdOf(cwd: String): String = SidebarTree.projectCwdOf(cwd)

    companion object {
        const val DEFAULT_ACCOUNT_SCOPE = "__signed_out__"
        private const val EXPIRED_EPOCH = -1L
        private const val EXPIRED_GENERATION = -1L
    }
}

sealed interface ProjectMutationResult<out T> {
    data class Committed<T>(val value: T) : ProjectMutationResult<T>
    data object AbortedStale : ProjectMutationResult<Nothing>
    data class Failed(val error: Throwable, val isCurrentLifecycle: Boolean) : ProjectMutationResult<Nothing>
}

/**
 * Lifecycle-guarded coordinator for single-step and multi-step (compound) project mutations
 * (`ensureProject` -> `updateProject`, `createProject`, etc.).
 *
 * Freezes `(accountEpoch, accountScope, deviceGeneration)` at entry and re-verifies BOTH
 * [DeviceProjectsStore.isCurrentDeviceLifecycle] AND [isDevicePresent] before every write RPC
 * and before committing results. If invalidated mid-flight (device removed/re-added or account
 * switched), aborts immediately without dispatching any follow-up write RPC.
 */
class DeviceProjectMutationCoordinator(
    private val store: DeviceProjectsStore,
    private val currentAccountScope: () -> String,
    private val isDevicePresent: (String) -> Boolean,
    private val onSnapshotChanged: (Map<String, List<SidebarProjectInput>>) -> Unit,
) {
    fun captureLifecycle(deviceId: String): ProjectDeviceLifecycleToken =
        store.captureDeviceLifecycle(currentAccountScope(), deviceId)

    fun isLifecycleCurrent(token: ProjectDeviceLifecycleToken): Boolean =
        store.isCurrentDeviceLifecycle(token) && isDevicePresent(token.deviceId)

    fun isLifecycleCurrent(token: ProjectMutationToken): Boolean =
        store.isCurrentDeviceLifecycle(token) && isDevicePresent(token.deviceId)

    suspend fun ensureAndUpdateProject(
        deviceId: String,
        projectId: String?,
        cwd: String? = null,
        fallbackName: String? = null,
        name: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
        manual: Boolean? = null,
        sortKey: String? = null,
        lifecycle: ProjectDeviceLifecycleToken? = null,
        performEnsure: (suspend () -> String)? = null,
        performUpdate: suspend (resolvedId: String) -> SidebarProjectInput?,
        fallbackCommitted: (resolvedId: String) -> SidebarProjectInput?,
    ): ProjectMutationResult<SidebarProjectInput?> {
        val frozen = lifecycle ?: captureLifecycle(deviceId)
        if (!isLifecycleCurrent(frozen)) return ProjectMutationResult.AbortedStale

        val mutationToken = store.beginUpdate(
            accountScope = frozen.accountScope,
            deviceId = deviceId,
            projectId = projectId,
            cwd = cwd,
            fallbackName = fallbackName,
            name = name,
            pinned = pinned,
            archived = archived,
            manual = manual,
            sortKey = sortKey,
        )
        if (!isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
            rollbackIfPending(mutationToken)
            return ProjectMutationResult.AbortedStale
        }
        onSnapshotChanged(store.snapshotMap())

        return try {
            val resolvedId = if (projectId != null) {
                projectId
            } else {
                val ensure = performEnsure
                    ?: error("performEnsure is required when projectId is null")
                val ensuredId = ensure()
                // Re-verify frozen (accountEpoch, deviceGeneration) + presence BEFORE follow-up updateProject!
                if (!isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
                    rollbackIfPending(mutationToken)
                    return ProjectMutationResult.AbortedStale
                }
                ensuredId
            }

            if (!isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
                rollbackIfPending(mutationToken)
                return ProjectMutationResult.AbortedStale
            }

            val updated = performUpdate(resolvedId)
            if (!isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
                rollbackIfPending(mutationToken)
                return ProjectMutationResult.AbortedStale
            }

            val committedItem = updated ?: fallbackCommitted(resolvedId)
            if (store.commitUpdate(mutationToken, committedItem)) {
                onSnapshotChanged(store.snapshotMap())
                ProjectMutationResult.Committed(committedItem)
            } else {
                ProjectMutationResult.AbortedStale
            }
        } catch (err: Throwable) {
            if (err is CancellationException) {
                rollbackIfPending(mutationToken)
                throw err
            }
            val rolledBack = rollbackIfPending(mutationToken)
            val stillCurrent = rolledBack && isLifecycleCurrent(frozen)
            ProjectMutationResult.Failed(err, isCurrentLifecycle = stillCurrent)
        }
    }

    suspend fun createProject(
        deviceId: String,
        cwd: String,
        optimisticName: String,
        updatedAt: String,
        lifecycle: ProjectDeviceLifecycleToken? = null,
        performEnsure: suspend () -> SidebarProjectInput?,
    ): ProjectMutationResult<SidebarProjectInput> {
        val frozen = lifecycle ?: captureLifecycle(deviceId)
        if (!isLifecycleCurrent(frozen)) return ProjectMutationResult.AbortedStale

        val mutationToken = store.beginCreate(
            accountScope = frozen.accountScope,
            deviceId = deviceId,
            cwd = cwd,
            name = optimisticName,
            updatedAt = updatedAt,
        )
        if (!isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
            rollbackIfPending(mutationToken)
            return ProjectMutationResult.AbortedStale
        }
        onSnapshotChanged(store.snapshotMap())

        return try {
            val entry = performEnsure()
            if (entry == null || !isLifecycleCurrent(frozen) || !isLifecycleCurrent(mutationToken)) {
                rollbackIfPending(mutationToken)
                return ProjectMutationResult.AbortedStale
            }
            if (store.commitCreate(mutationToken, entry)) {
                onSnapshotChanged(store.snapshotMap())
                ProjectMutationResult.Committed(entry)
            } else {
                ProjectMutationResult.AbortedStale
            }
        } catch (err: Throwable) {
            if (err is CancellationException) {
                rollbackIfPending(mutationToken)
                throw err
            }
            val rolledBack = rollbackIfPending(mutationToken)
            val stillCurrent = rolledBack && isLifecycleCurrent(frozen)
            ProjectMutationResult.Failed(err, isCurrentLifecycle = stillCurrent)
        }
    }

    private fun rollbackIfPending(token: ProjectMutationToken): Boolean {
        val rolledBack = store.rollbackMutation(token)
        if (rolledBack) {
            onSnapshotChanged(store.snapshotMap())
        }
        return rolledBack
    }
}
