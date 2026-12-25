package dev.agentsanywhere.v3.push

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import dev.agentsanywhere.v3.MainActivity
import dev.agentsanywhere.v3.R
import dev.agentsanywhere.v3.core.push.ColorOsFluidCloudExtras
import dev.agentsanywhere.v3.core.push.E2eeNotificationRedaction
import dev.agentsanywhere.v3.core.push.LiveUpdateAlertFocus
import dev.agentsanywhere.v3.core.push.LiveUpdateButton
import dev.agentsanywhere.v3.core.push.LiveUpdateCapsule
import dev.agentsanywhere.v3.core.push.LiveUpdateCardPresenter
import dev.agentsanywhere.v3.core.push.LiveUpdateCardText
import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePrivacy
import dev.agentsanywhere.v3.core.push.LiveUpdatePrompt
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import java.util.concurrent.Executors

enum class LiveUpdateRenderMode {
    EMPTY,
    SINGLE,
    GROUPED,
}

data class LiveUpdateChildPlan(
    val notificationId: Int,
    val sortKey: String,
    val entry: LiveUpdateSessionEntry,
    val isPromotedSpotlight: Boolean,
    val deepLinkDeviceId: String,
    val deepLinkSessionId: String?,
    val encrypted: Boolean,
    val shortCriticalText: String,
    /** Status-bar capsule (Android 16 status chip / ColorOS 流体云) for this task. */
    val capsule: LiveUpdateCapsule = LiveUpdateCapsule.from(entry),
    /** Other active tasks, named on the lock screen ("另有 N 个任务"). */
    val otherActiveCount: Int = 0,
)

data class LiveUpdateNotificationPlan(
    val mode: LiveUpdateRenderMode,
    val groupKey: String,
    val summaryTitle: String,
    val summarySubText: String?,
    val summaryLines: List<String>,
    val overflowLine: String?,
    val summaryTapDeviceId: String?,
    val summaryTapSessionId: String?,
    val summaryTapEncrypted: Boolean,
    val summaryTapEventType: String,
    val children: List<LiveUpdateChildPlan>,
    val cancelChildIds: Set<Int>,
)

/**
 * Pure JVM-testable planner translating [LiveUpdateMultiState] into Android grouped notifications
 * (`"aa_live_tasks"` group summary + deterministic per-task child IDs + removal diffs + exact deep links).
 */
object LiveUpdateNotificationPlanner {
    const val GROUP_KEY_LIVE_TASKS = "aa_live_tasks"
    const val SUMMARY_NOTIFICATION_ID = 3001
    const val TASK_NOTIFICATION_ID_BASE = 4000
    const val TASK_NOTIFICATION_ID_MASK = 0x0fff
    const val EVENT_NOTIFICATION_ID_BASE = 10000
    const val EVENT_NOTIFICATION_ID_MASK = 0x3fff

    fun taskNotificationId(deviceId: String, sessionId: String?, encrypted: Boolean): Int {
        val stableKey = if (encrypted || sessionId.isNullOrBlank()) "$deviceId::encrypted" else "$deviceId::$sessionId"
        return TASK_NOTIFICATION_ID_BASE + (stableKey.hashCode() and TASK_NOTIFICATION_ID_MASK)
    }

    fun eventNotificationId(deviceId: String, sessionId: String, interactionId: String? = null): Int {
        val stableKey = if (!interactionId.isNullOrBlank()) {
            "$deviceId::$sessionId::$interactionId"
        } else {
            "$deviceId::$sessionId"
        }
        return EVENT_NOTIFICATION_ID_BASE + (stableKey.hashCode() and EVENT_NOTIFICATION_ID_MASK)
    }

    fun phaseStatusLabel(entry: LiveUpdateSessionEntry): String = when (entry.phase) {
        LiveUpdatePhase.RUNNING -> if (entry.hasTodoProgress) "待办 ${entry.todoDone}/${entry.todoTotal}" else "正在运行"
        LiveUpdatePhase.WAITING_APPROVAL -> "等待审批"
        LiveUpdatePhase.WAITING_QUESTION -> "Agent 提问"
        LiveUpdatePhase.COMPLETED -> "已完成"
        LiveUpdatePhase.ERROR -> "遇到异常"
    }

    private fun childPlan(
        state: LiveUpdateMultiState,
        entry: LiveUpdateSessionEntry,
        notificationId: Int,
        sortKey: String,
        isPromotedSpotlight: Boolean,
    ): LiveUpdateChildPlan {
        val capsule = LiveUpdateCapsule.from(entry, state)
        return LiveUpdateChildPlan(
            notificationId = notificationId,
            sortKey = sortKey,
            entry = entry,
            isPromotedSpotlight = isPromotedSpotlight,
            deepLinkDeviceId = entry.deviceId,
            deepLinkSessionId = if (entry.encrypted) null else entry.sessionId,
            encrypted = entry.encrypted,
            shortCriticalText = capsule.shortText,
            capsule = capsule,
            otherActiveCount = maxOf(0, state.totalActiveCount - 1),
        )
    }

    fun displayTitle(entry: LiveUpdateSessionEntry): String =
        if (entry.encrypted) "${LiveUpdatePrivacy.ENCRYPTED_LIVE_ACTIVITY_TITLE} · ${entry.deviceName}" else entry.title

    fun displayDetail(entry: LiveUpdateSessionEntry): String? {
        if (entry.encrypted) {
            return when (entry.phase) {
                LiveUpdatePhase.WAITING_APPROVAL -> E2eeNotificationRedaction.genericAlertFor(NotificationEventType.APPROVAL)
                LiveUpdatePhase.WAITING_QUESTION -> E2eeNotificationRedaction.genericAlertFor(NotificationEventType.QUESTION)
                LiveUpdatePhase.ERROR -> E2eeNotificationRedaction.genericAlertFor(NotificationEventType.ERROR)
                LiveUpdatePhase.COMPLETED -> E2eeNotificationRedaction.genericAlertFor(NotificationEventType.ACTIVITY)
                LiveUpdatePhase.RUNNING -> "加密设备运行中 · 轻点查看"
            }
        }
        entry.detail?.takeIf { it.isNotBlank() }?.let { return it }
        return when (entry.phase) {
            LiveUpdatePhase.WAITING_APPROVAL -> "Agent 等待你的确认 · 轻点前往审批"
            LiveUpdatePhase.WAITING_QUESTION -> "Agent 有个问题 · 轻点查看并回复"
            LiveUpdatePhase.ERROR -> "执行出错 · 轻点查看详情"
            LiveUpdatePhase.COMPLETED -> if (entry.todoTotal > 0) "全部 ${entry.todoTotal} 项步骤已完成 · 轻点查看回复" else "回复已完成 · 轻点查看结果"
            LiveUpdatePhase.RUNNING -> null
        }
    }

    fun formatInboxRow(entry: LiveUpdateSessionEntry): String {
        val status = phaseStatusLabel(entry)
        val title = if (entry.encrypted) "${LiveUpdatePrivacy.ENCRYPTED_LIVE_ACTIVITY_TITLE} (${entry.deviceName})" else entry.title
        return "[$status] $title"
    }

    fun buildPlan(
        state: LiveUpdateMultiState,
        previousChildIds: Set<Int> = emptySet(),
    ): LiveUpdateNotificationPlan {
        if (state.visibleSessions.isEmpty()) {
            return LiveUpdateNotificationPlan(
                mode = LiveUpdateRenderMode.EMPTY,
                groupKey = GROUP_KEY_LIVE_TASKS,
                summaryTitle = "",
                summarySubText = null,
                summaryLines = emptyList(),
                overflowLine = null,
                summaryTapDeviceId = null,
                summaryTapSessionId = null,
                summaryTapEncrypted = false,
                summaryTapEventType = "activity",
                children = emptyList(),
                cancelChildIds = previousChildIds,
            )
        }

        if (state.visibleSessions.size == 1) {
            val only = state.visibleSessions[0]
            val child = childPlan(state, only, SUMMARY_NOTIFICATION_ID, sortKey = "00", isPromotedSpotlight = true)
            return LiveUpdateNotificationPlan(
                mode = LiveUpdateRenderMode.SINGLE,
                groupKey = GROUP_KEY_LIVE_TASKS,
                summaryTitle = displayTitle(only),
                summarySubText = "${only.deviceName} · ${phaseStatusLabel(only)}",
                summaryLines = listOf(formatInboxRow(only)),
                overflowLine = state.overflowLineZh(),
                summaryTapDeviceId = child.deepLinkDeviceId,
                summaryTapSessionId = child.deepLinkSessionId,
                summaryTapEncrypted = child.encrypted,
                summaryTapEventType = only.phase.wire,
                children = listOf(child),
                cancelChildIds = previousChildIds,
            )
        }

        val focusKey = state.alertFocus?.canonicalKey
        val spotlightIndex = if (focusKey != null) {
            state.visibleSessions.indexOfFirst { it.canonicalKey == focusKey }.takeIf { it >= 0 } ?: 0
        } else {
            0
        }
        val children = state.visibleSessions.mapIndexed { idx, entry ->
            childPlan(
                state = state,
                entry = entry,
                notificationId = taskNotificationId(entry.deviceId, entry.sessionId, entry.encrypted),
                sortKey = idx.toString().padStart(2, '0'),
                isPromotedSpotlight = idx == spotlightIndex,
            )
        }
        val nextChildIds = children.map { it.notificationId }.toSet()
        val cancelIds = previousChildIds - nextChildIds

        val focus: LiveUpdateAlertFocus? = state.alertFocus
        val summaryTarget = state.summaryTapTarget()
        val summaryEncrypted = focus?.encrypted ?: (state.primary?.encrypted == true)
        val summaryEventType = focus?.eventType ?: (state.primary?.phase?.wire ?: "running")
        val summaryTitle = when {
            focus != null -> {
                val label = if (focus.eventType == "approval") "等待审批" else "Agent 提问"
                if (focus.encrypted) "$label · ${LiveUpdatePrivacy.ENCRYPTED_LIVE_ACTIVITY_TITLE}" else "$label · ${focus.title}"
            }
            else -> "${state.totalActiveCount} 个对话进行中"
        }
        val overflowLine = state.overflowLineZh()
        val summaryLines = buildList {
            state.visibleSessions.forEach { add(formatInboxRow(it)) }
            overflowLine?.let { add(it) }
        }
        val waitingCount = state.trackedSessions.count { it.phase.isAttentionNeeded }
        val summarySubText = when {
            waitingCount > 0 -> "$waitingCount 项待处理 · 共 ${state.totalActiveCount} 个对话"
            overflowLine != null -> overflowLine
            else -> "${state.totalActiveCount} 个对话运行中"
        }

        return LiveUpdateNotificationPlan(
            mode = LiveUpdateRenderMode.GROUPED,
            groupKey = GROUP_KEY_LIVE_TASKS,
            summaryTitle = summaryTitle,
            summarySubText = summarySubText,
            summaryLines = summaryLines,
            overflowLine = overflowLine,
            summaryTapDeviceId = summaryTarget?.first,
            summaryTapSessionId = summaryTarget?.second,
            summaryTapEncrypted = summaryEncrypted,
            summaryTapEventType = summaryEventType,
            children = children,
            cancelChildIds = cancelIds,
        )
    }
}

/**
 * Android Multi-Task Live Updates & Local Notification manager:
 * - Grouped multi-task notification stack (`"aa_live_tasks"`) with summary (`InboxStyle`, up to 3 rows + overflow)
 *   and deterministic per-task child notifications each carrying its own exact `PendingIntent` deep link.
 * - Android 16+ (`API 36+`) promoted Live Updates (`Notification.ProgressStyle` + `setRequestPromotedOngoing(true)`
 *   + `setShortCriticalText`, gated on `canPostPromotedNotifications()`), cleanly falling back to `BigTextStyle` /
 *   `InboxStyle` on API 29–35.
 * - Single session completing/stopping removes ONLY that finished child notification; never clears the group while
 *   other tasks remain active.
 * - Deduplicates rapid status ticks via [LiveUpdateMultiState.hasSameVisibleContent].
 * - Supports silent non-blocking questions (`aa_quiet` + `setSilent(true)`) and Cloud E2EE vs unredacted LAN display.
 */
class LiveUpdateManager(private val context: Context) {
    private val manager: NotificationManager? =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    private val notifyExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "aa-live-updates").apply { isDaemon = true }
    }

    @Volatile private var lastMultiState: LiveUpdateMultiState? = null
    @Volatile private var lastBuiltSummaryNotification: Notification? = null
    @Volatile private var updateSeq: Long = 0L
    private val activeChildIds = LinkedHashSet<Int>()

    /** `true` from screen-off until the user unlocks; covers the keyguard's lock delay. */
    @Volatile private var screenOffSinceUnlock = false

    init {
        notifyExecutor.execute { ensureChannel() }
        registerLockStateReceiver()
    }

    /**
     * While locked, task notifications show only Agent · device · status and no answer buttons
     * (the ColorOS 流体云 capsule and card ignore the public version), so they are re-posted
     * whenever the screen locks or the user unlocks.
     */
    private fun isLocked(): Boolean =
        screenOffSinceUnlock || (context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked ?: true)

    private fun registerLockStateReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                when (intent.action) {
                    Intent.ACTION_SCREEN_OFF -> screenOffSinceUnlock = true
                    Intent.ACTION_USER_PRESENT -> screenOffSinceUnlock = false
                    else -> return
                }
                repostForLockChange()
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        runCatching {
            ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        }
    }

    private fun repostForLockChange() {
        val state = lastMultiState ?: return
        lastMultiState = null
        updateMulti(state)
    }

    private fun ensureChannel() {
        val mgr = manager ?: return
        NotificationChannels.ensureCreated(context)
        val channel = NotificationChannel(
            CHANNEL_LIVE_UPDATES,
            "实时任务动态",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Agent 正在运行、等待审批或提问时的低打扰实时状态通知"
            setShowBadge(false)
        }
        mgr.createNotificationChannel(channel)
    }

    fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun canPostPromotedLiveUpdates(): Boolean {
        if (Build.VERSION.SDK_INT < 36) return false
        return runCatching {
            canPostPromotedNotificationsApi36()
        }.getOrDefault(false)
    }

    @RequiresApi(36)
    private fun canPostPromotedNotificationsApi36(): Boolean =
        manager?.canPostPromotedNotifications() == true

    /**
     * Updates the grouped multi-task Live Updates stack from [state].
     * Cancels ONLY finished child notifications when some tasks remain active; only dismisses the group when empty.
     */
    fun updateMulti(
        state: LiveUpdateMultiState,
        keepForegroundNotification: Boolean = LiveKeepAliveService.isActive,
        hasActiveTerminal: Boolean = false,
    ) {
        if (state.isEmpty) {
            dismiss(
                keepForegroundNotification = keepForegroundNotification,
                hasActiveTerminal = hasActiveTerminal,
            )
            return
        }
        val prev = lastMultiState
        if (prev != null && prev.hasSameVisibleContent(state)) {
            return
        }
        lastMultiState = state
        val seq = ++updateSeq
        notifyExecutor.execute {
            if (seq != updateSeq) return@execute
            ensureChannel()
            val plan = LiveUpdateNotificationPlanner.buildPlan(state, previousChildIds = activeChildIds.toSet())
            val canNotify = hasNotificationPermission() || LiveKeepAliveService.isActive

            // Remove only finished/evicted child notifications first.
            for (cancelId in plan.cancelChildIds) {
                manager?.cancel(cancelId)
                activeChildIds.remove(cancelId)
            }

            when (plan.mode) {
                LiveUpdateRenderMode.EMPTY -> Unit
                LiveUpdateRenderMode.SINGLE -> {
                    val only = plan.children.first()
                    val built = buildSingleOrChildNotification(only, isChildInGroup = false)
                    lastBuiltSummaryNotification = built
                    if (canNotify) {
                        manager?.notify(NOTIFICATION_ID, built)
                    }
                }
                LiveUpdateRenderMode.GROUPED -> {
                    val summary = buildGroupSummaryNotification(plan)
                    lastBuiltSummaryNotification = summary
                    if (canNotify) {
                        for (child in plan.children) {
                            val childNotif = buildSingleOrChildNotification(child, isChildInGroup = true)
                            manager?.notify(child.notificationId, childNotif)
                            activeChildIds.add(child.notificationId)
                        }
                        manager?.notify(NOTIFICATION_ID, summary)
                    }
                }
            }
        }
    }

    /** Legacy single-session wrapper delegating cleanly to [updateMulti]. */
    fun update(
        deviceId: String,
        deviceName: String,
        deviceColor: String?,
        sessionId: String,
        agentId: String?,
        agentName: String?,
        encrypted: Boolean,
        phase: LiveUpdatePhase,
        rawTitle: String?,
        rawDetail: String?,
        todoDone: Int,
        todoTotal: Int,
        updatedAtEpoch: Double = System.currentTimeMillis() / 1000.0,
    ) {
        val entry = LiveUpdatePrivacy.sanitizeEntry(
            LiveUpdateSessionEntry(
                deviceId = deviceId,
                deviceName = deviceName,
                deviceColor = deviceColor,
                sessionId = sessionId,
                agentId = agentId,
                agentName = agentName,
                title = rawTitle.orEmpty(),
                detail = rawDetail,
                phase = phase,
                todoDone = todoDone,
                todoTotal = todoTotal,
                updatedAtEpoch = updatedAtEpoch,
                encrypted = encrypted,
            ),
            forceEncrypted = encrypted,
        )
        updateMulti(
            LiveUpdateMultiState(
                visibleSessions = listOf(entry),
                trackedSessions = listOf(entry),
                totalActiveCount = 1,
                overflowCount = 0,
                alertFocus = null,
            ),
        )
    }

    fun dismiss(keepForegroundNotification: Boolean = false, hasActiveTerminal: Boolean = false) {
        val hadActive = lastMultiState != null || lastBuiltSummaryNotification != null || activeChildIds.isNotEmpty()
        lastMultiState = null
        lastBuiltSummaryNotification = null
        if (!keepForegroundNotification && !hadActive) return
        val seq = ++updateSeq
        notifyExecutor.execute {
            if (seq != updateSeq) return@execute
            for (childId in activeChildIds.toList()) {
                manager?.cancel(childId)
            }
            activeChildIds.clear()
            if (keepForegroundNotification) {
                val fallback = buildKeepAliveFallbackNotification(hasActiveTerminal)
                lastBuiltSummaryNotification = fallback
                manager?.notify(NOTIFICATION_ID, fallback)
            } else {
                manager?.cancel(NOTIFICATION_ID)
            }
        }
    }

    /**
     * Posts a one-shot local notification (`approval` / `question` / `complete` / `error`) on
     * `aa_alerts`, `aa_activity`, or `aa_quiet` (when silent).
     * - Cloud E2EE (`encrypted == true`) strictly uses fixed generic alerts and device-only deep links.
     * - LAN-direct (`encrypted == false`) shows real titles, details, and exact `(deviceId, sessionId)` deep links.
     * - Non-blocking questions (`QUESTION`) default to `playSound = false` (`aa_quiet` + `setSilent(true)`).
     */
    fun notifySessionEvent(
        deviceId: String,
        deviceName: String,
        deviceColor: String?,
        sessionId: String,
        agentId: String?,
        agentName: String?,
        encrypted: Boolean,
        kind: LocalSessionNotificationKind,
        rawTitle: String?,
        rawBody: String? = null,
        interactionId: String? = null,
        interactionTitle: String? = null,
        playSound: Boolean = kind != LocalSessionNotificationKind.QUESTION,
    ) {
        if (!hasNotificationPermission()) return
        val eventType = kind.toEventType()
        val channelId = NotificationChannels.resolveChannelId(eventType, playSound)
        val notifId = LiveUpdateNotificationPlanner.eventNotificationId(deviceId, sessionId, interactionId)

        notifyExecutor.execute {
            ensureChannel()
            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("aa_device_id", deviceId)
                if (!encrypted && sessionId.isNotBlank()) {
                    putExtra("aa_session_id", sessionId)
                }
                putExtra("aa_encrypted", encrypted)
                putExtra("aa_event_type", eventType.wire)
            }
            val pending = PendingIntent.getActivity(
                context,
                notifId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val safeDeviceName = LiveUpdatePrivacy.truncate(deviceName.trim().ifEmpty { "工作设备" }, 40)
            val statusLabel = when (kind) {
                LocalSessionNotificationKind.APPROVAL -> "等待审批"
                LocalSessionNotificationKind.QUESTION -> "Agent 提问"
                LocalSessionNotificationKind.COMPLETE -> "已完成"
                LocalSessionNotificationKind.ERROR -> "遇到异常"
            }

            val title: String
            val body: String
            val subText: String
            if (encrypted) {
                title = E2eeNotificationRedaction.PUSH_TITLE
                body = E2eeNotificationRedaction.genericAlertFor(eventType)
                subText = "$safeDeviceName · $statusLabel"
            } else {
                val cleanTitle = rawTitle?.trim().orEmpty().ifEmpty { "对话通知" }
                val cleanInteraction = interactionTitle?.trim().orEmpty()
                title = if (cleanInteraction.isNotEmpty() && (kind == LocalSessionNotificationKind.APPROVAL || kind == LocalSessionNotificationKind.QUESTION)) {
                    LiveUpdatePrivacy.truncate("$cleanTitle · $cleanInteraction", LiveUpdatePrivacy.MAX_TITLE_LENGTH)
                } else {
                    LiveUpdatePrivacy.truncate(cleanTitle, LiveUpdatePrivacy.MAX_TITLE_LENGTH)
                }
                body = rawBody?.trim()?.takeIf { it.isNotEmpty() }?.let { LiveUpdatePrivacy.truncate(it, LiveUpdatePrivacy.MAX_DETAIL_LENGTH) }
                    ?: when (kind) {
                        LocalSessionNotificationKind.APPROVAL -> "Agent 等待你的确认 · 轻点前往审批"
                        LocalSessionNotificationKind.QUESTION -> "Agent 有个问题 · 轻点查看并回复"
                        LocalSessionNotificationKind.COMPLETE -> "回复已完成 · 轻点查看结果"
                        LocalSessionNotificationKind.ERROR -> "执行出错 · 轻点查看详情"
                    }
                subText = "$safeDeviceName · $statusLabel"
            }

            val largeIcon = NotificationIconBitmapRenderer.render(
                NotificationIconSpec(
                    agent = if (encrypted) null else agentId,
                    agentName = if (encrypted) null else agentName,
                    deviceId = deviceId,
                    deviceColor = deviceColor,
                ),
            )

            val priority = when {
                !playSound -> NotificationCompat.PRIORITY_LOW
                kind == LocalSessionNotificationKind.APPROVAL || kind == LocalSessionNotificationKind.ERROR -> NotificationCompat.PRIORITY_HIGH
                else -> NotificationCompat.PRIORITY_DEFAULT
            }

            val built = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
                .setLargeIcon(largeIcon)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setSubText(subText)
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setSilent(!playSound)
                .setCategory(
                    if (kind == LocalSessionNotificationKind.APPROVAL || kind == LocalSessionNotificationKind.QUESTION) {
                        NotificationCompat.CATEGORY_MESSAGE
                    } else {
                        NotificationCompat.CATEGORY_STATUS
                    },
                )
                .setPriority(priority)
                .build()
            manager?.notify(notifId, built)
        }
    }

    fun cancelSessionEvent(deviceId: String, sessionId: String) {
        val notifId = LiveUpdateNotificationPlanner.eventNotificationId(deviceId, sessionId)
        notifyExecutor.execute {
            manager?.cancel(notifId)
        }
    }

    /**
     * Returns the notification to attach to [LiveKeepAliveService.startForeground] on the exact same
     * [NOTIFICATION_ID] so users never see a duplicate second status bar notification.
     */
    fun currentForegroundNotification(hasActiveTerminal: Boolean): Notification {
        val multi = lastMultiState
        if (multi != null && !multi.isEmpty) {
            val plan = LiveUpdateNotificationPlanner.buildPlan(multi)
            return when (plan.mode) {
                LiveUpdateRenderMode.SINGLE -> buildSingleOrChildNotification(plan.children.first(), isChildInGroup = false)
                LiveUpdateRenderMode.GROUPED -> buildGroupSummaryNotification(plan)
                LiveUpdateRenderMode.EMPTY -> buildKeepAliveFallbackNotification(hasActiveTerminal)
            }
        }
        return lastBuiltSummaryNotification ?: buildKeepAliveFallbackNotification(hasActiveTerminal)
    }

    private fun buildKeepAliveFallbackNotification(hasActiveTerminal: Boolean): Notification {
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val title = if (hasActiveTerminal) "远程终端保持连接中" else "任务连接保持中"
        val body = if (hasActiveTerminal) "切回应用可继续终端操作，关闭终端后自动停止" else "任务空闲 1 分钟后将自动暂停后台连接"
        return NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setAutoCancel(false)
            .setUsesChronometer(false)
            .setShowWhen(false)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun buildGroupSummaryNotification(plan: LiveUpdateNotificationPlan): Notification {
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            plan.summaryTapDeviceId?.let { putExtra("aa_device_id", it) }
            if (!plan.summaryTapEncrypted && !plan.summaryTapSessionId.isNullOrBlank()) {
                putExtra("aa_session_id", plan.summaryTapSessionId)
            }
            putExtra("aa_encrypted", plan.summaryTapEncrypted)
            putExtra("aa_event_type", plan.summaryTapEventType)
        }
        val pending = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val inbox = NotificationCompat.InboxStyle()
            .setBigContentTitle(plan.summaryTitle)
        for (line in plan.summaryLines) {
            inbox.addLine(line)
        }
        plan.overflowLine?.let { inbox.setSummaryText(it) }

        val firstEntry = plan.children.firstOrNull()?.entry
        val largeIcon = firstEntry?.let { renderEntryIcon(it) }

        return NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setLargeIcon(largeIcon)
            .setContentTitle(plan.summaryTitle)
            .setContentText(plan.summaryLines.firstOrNull().orEmpty())
            .setSubText(plan.summarySubText)
            .setStyle(inbox)
            .setGroup(plan.groupKey)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setAutoCancel(false)
            .setUsesChronometer(false)
            .setShowWhen(false)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun buildSingleOrChildNotification(
        child: LiveUpdateChildPlan,
        isChildInGroup: Boolean,
        locked: Boolean = isLocked(),
    ): Notification {
        val entry = child.entry
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("aa_device_id", child.deepLinkDeviceId)
            if (!child.encrypted && !child.deepLinkSessionId.isNullOrBlank()) {
                putExtra("aa_session_id", child.deepLinkSessionId)
            }
            putExtra("aa_encrypted", child.encrypted)
            putExtra("aa_event_type", entry.phase.wire)
        }
        val pending = PendingIntent.getActivity(
            context,
            child.notificationId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val largeIcon = renderEntryIcon(entry)
        val text = cardText(child, locked)
        val prompt = entry.prompt?.takeIf { !locked && !entry.encrypted && !entry.sessionId.isNullOrBlank() }

        // Android 16+ (API 36+): use native Notification.ProgressStyle + promoted ongoing Live Update when eligible.
        if (Build.VERSION.SDK_INT >= 36 && child.isPromotedSpotlight && !entry.phase.isTerminal) {
            runCatching {
                return buildPromotedLiveUpdateApi36(
                    child = child,
                    isChildInGroup = isChildInGroup,
                    pending = pending,
                    largeIcon = largeIcon,
                    canPromote = canPostPromotedNotificationsApi36(),
                    text = text,
                    prompt = prompt,
                    locked = locked,
                )
            }
        }

        val statusLabel = LiveUpdateNotificationPlanner.phaseStatusLabel(entry)

        val builder = NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setLargeIcon(largeIcon)
            .setContentTitle(text.title)
            .setSubText("${entry.deviceName} · $statusLabel")
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(!entry.phase.isTerminal)
            .setAutoCancel(entry.phase.isTerminal)
            .setUsesChronometer(false)
            .setShowWhen(false)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(
                if (entry.phase == LiveUpdatePhase.WAITING_APPROVAL) {
                    NotificationCompat.PRIORITY_HIGH
                } else {
                    NotificationCompat.PRIORITY_LOW
                },
            )
        publicVersion(child)?.let {
            builder.setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(it)
        }

        if (isChildInGroup) {
            builder
                .setGroup(LiveUpdateNotificationPlanner.GROUP_KEY_LIVE_TASKS)
                .setGroupSummary(false)
                .setSortKey(child.sortKey)
        }

        if (!text.text.isNullOrBlank()) {
            builder.setContentText(text.text)
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(text.expandedText ?: text.text))
        }

        if (entry.hasTodoProgress && prompt == null) {
            builder.setProgress(entry.todoTotal, entry.todoDone, false)
        } else {
            builder.setProgress(0, 0, false)
        }

        prompt?.let { p ->
            promptActions(entry, p, pending).forEach { action ->
                builder.addAction(
                    NotificationCompat.Action.Builder(null, action.label, action.intent)
                        .setAuthenticationRequired(action.requiresUnlock)
                        .build(),
                )
            }
        }

        return builder.build()
    }

    @RequiresApi(36)
    private fun buildPromotedLiveUpdateApi36(
        child: LiveUpdateChildPlan,
        isChildInGroup: Boolean,
        pending: PendingIntent,
        largeIcon: Bitmap?,
        canPromote: Boolean,
        text: LiveUpdateCardText,
        prompt: LiveUpdatePrompt?,
        locked: Boolean,
    ): Notification {
        val entry = child.entry
        val statusLabel = LiveUpdateNotificationPlanner.phaseStatusLabel(entry)

        val builder = Notification.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setContentTitle(text.title)
            .setSubText("${entry.deviceName} · $statusLabel")
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setAutoCancel(false)
            .setUsesChronometer(false)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_PROGRESS)

        if (largeIcon != null) {
            builder.setLargeIcon(Icon.createWithBitmap(largeIcon))
        }
        if (!text.text.isNullOrBlank()) {
            builder.setContentText(text.text)
        }
        publicVersion(child)?.let {
            builder.setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(it)
        }
        if (isChildInGroup) {
            builder
                .setGroup(LiveUpdateNotificationPlanner.GROUP_KEY_LIVE_TASKS)
                .setGroupSummary(false)
                .setSortKey(child.sortKey)
        }

        if (prompt != null) {
            // The request itself (command, options) matters more than a progress bar.
            builder.setStyle(Notification.BigTextStyle().bigText(text.expandedText ?: text.text))
            promptActions(entry, prompt, pending).forEach { action ->
                builder.addAction(
                    Notification.Action.Builder(null as Icon?, action.label, action.intent)
                        .setAuthenticationRequired(action.requiresUnlock)
                        .build(),
                )
            }
        } else {
            val progressStyle = Notification.ProgressStyle()
            when {
                entry.hasTodoProgress -> {
                    progressStyle
                        .addProgressSegment(Notification.ProgressStyle.Segment(entry.todoTotal))
                        .setProgress(entry.todoDone)
                }
                entry.phase == LiveUpdatePhase.RUNNING -> {
                    progressStyle.setProgressIndeterminate(true)
                }
                else -> {
                    progressStyle
                        .addProgressSegment(Notification.ProgressStyle.Segment(100))
                        .setProgress(100)
                }
            }
            builder.setStyle(progressStyle)
        }
        if (canPromote) {
            builder.setRequestPromotedOngoing(true)
            builder.setShortCriticalText(child.shortCriticalText)
            builder.addExtras(colorOsExtras(child, largeIcon, prompt, pending))
        }
        return builder.build()
    }

    /** Step-aware text ([LiveUpdateCardPresenter]), falling back to the planner's default text. */
    private fun cardText(child: LiveUpdateChildPlan, locked: Boolean): LiveUpdateCardText {
        val entry = child.entry
        return LiveUpdateCardPresenter.present(entry, locked, child.otherActiveCount)
            ?: LiveUpdateCardText(
                title = LiveUpdateNotificationPlanner.displayTitle(entry),
                text = LiveUpdateNotificationPlanner.displayDetail(entry),
            )
    }

    /** Lock-screen version: Agent · device · status only (encrypted entries are already generic). */
    private fun publicVersion(child: LiveUpdateChildPlan): Notification? {
        if (child.encrypted) return null
        val text = LiveUpdateCardPresenter.present(child.entry, locked = true, otherActiveCount = child.otherActiveCount)
            ?: return null
        return NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setContentTitle(text.title)
            .setContentText(text.text)
            .build()
    }

    /**
     * Buttons answering [prompt] from the notification: one-tap answers through
     * [LiveUpdateActionReceiver] (positive ones need unlocking, Android 12+ only), plus a button
     * that opens the conversation when the answer needs the app. Android shows at most three.
     */
    private fun promptActions(
        entry: LiveUpdateSessionEntry,
        prompt: LiveUpdatePrompt,
        open: PendingIntent,
    ): List<PromptAction> {
        // Unlock-gated buttons need Android 12+; older versions answer those in the app.
        val usable = prompt.buttons.filter { !it.requiresUnlock || Build.VERSION.SDK_INT >= Build.VERSION_CODES.S }
        val actions = usable.map { button ->
            PromptAction(button.label, respondIntent(entry, prompt, button), button.requiresUnlock)
        }.toMutableList()
        val openLabel = prompt.openLabel
        if (openLabel != null && actions.size < MAX_PROMPT_ACTIONS) {
            actions += PromptAction(openLabel, open, requiresUnlock = false)
        }
        return actions.take(MAX_PROMPT_ACTIONS)
    }

    private data class PromptAction(val label: String, val intent: PendingIntent, val requiresUnlock: Boolean)

    private fun respondIntent(
        entry: LiveUpdateSessionEntry,
        prompt: LiveUpdatePrompt,
        button: LiveUpdateButton,
    ): PendingIntent = PendingIntent.getBroadcast(
        context,
        "${entry.deviceId}:${entry.sessionId}:${prompt.interactionId}:${button.actionId}:${button.inputJson}".hashCode(),
        LiveUpdateActionReceiver.intent(
            context = context,
            deviceId = entry.deviceId,
            sessionId = entry.sessionId.orEmpty(),
            interactionId = prompt.interactionId,
            actionId = button.actionId,
            inputJson = button.inputJson,
        ),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /**
     * Optional ColorOS 16 流体云 decoration (ignored elsewhere): the Agent logo in colour, the
     * capsule text colour, the card template, and one card button — a harmless answer such as
     * 「拒绝」, or "open the request" when the answer needs the app.
     */
    private fun colorOsExtras(
        child: LiveUpdateChildPlan,
        logo: Bitmap?,
        prompt: LiveUpdatePrompt?,
        open: PendingIntent,
    ): Bundle {
        val cardButton = prompt?.let { p ->
            p.cardButton?.let { Notification.Action.Builder(null as Icon?, it.label, respondIntent(child.entry, p, it)).build() }
                ?: p.openLabel?.let { Notification.Action.Builder(null as Icon?, it, open).build() }
        }
        return Bundle().apply {
            logo?.let { putParcelable(ColorOsFluidCloudExtras.KEY_SMALL_ICON, Icon.createWithBitmap(it)) }
            child.capsule.accentArgb?.let { putInt(ColorOsFluidCloudExtras.KEY_SHORT_TEXT_COLOR, it) }
            putString(
                ColorOsFluidCloudExtras.KEY_CUSTOM_UI,
                ColorOsFluidCloudExtras.customUiJson(child.capsule, hasCardButton = cardButton != null),
            )
            cardButton?.let { putParcelableArrayList(ColorOsFluidCloudExtras.KEY_CARD_BUTTONS, arrayListOf(it)) }
        }
    }

    /** The Agent's real logo (same mark as the app header); encrypted entries keep the generic tile. */
    private fun renderEntryIcon(entry: LiveUpdateSessionEntry): Bitmap? {
        val spec = NotificationIconSpec(
            agent = if (entry.encrypted) null else entry.agentId,
            agentName = if (entry.encrypted) null else entry.agentName,
            deviceId = entry.deviceId,
            deviceColor = entry.deviceColor,
        )
        return if (entry.encrypted) NotificationIconBitmapRenderer.render(spec) else NotificationIconBitmapRenderer.renderAgentLogo(spec)
    }

    companion object {
        const val CHANNEL_LIVE_UPDATES = "aa_live_updates"
        const val GROUP_KEY_LIVE_TASKS = LiveUpdateNotificationPlanner.GROUP_KEY_LIVE_TASKS
        const val NOTIFICATION_ID = LiveUpdateNotificationPlanner.SUMMARY_NOTIFICATION_ID
        private const val MAX_PROMPT_ACTIONS = 3
    }
}
