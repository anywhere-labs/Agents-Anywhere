package dev.agentsanywhere.v3.push

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import dev.agentsanywhere.v3.MainActivity
import dev.agentsanywhere.v3.R
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePrivacy
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import dev.agentsanywhere.v3.core.push.SessionLiveUpdateContext
import dev.agentsanywhere.v3.core.push.SessionLiveUpdateState
import java.util.concurrent.Executors

/**
 * Android Live Updates / Ongoing Status Notification manager mirroring iOS `LiveActivityCoordinator`:
 * - Minimal icon-only status bar footprint; NEVER displays inaccurate stopwatch timers (`setUsesChronometer(false)`).
 * - Expanded card NEVER duplicates `"正在运行"` in both status chip and detail line.
 * - Strict E2EE redaction via [LiveUpdatePrivacy.buildSanitized] (encrypted devices never leak title/agent/session/todos).
 * - Deduplicates rapid status ticks via [SessionLiveUpdateState.hasSameVisibleContent] (ignoring `updatedAtEpoch`).
 * - Renders Web/Desktop/iOS-identical Agent + 8-color device dot large icon via [NotificationIconBitmapRenderer].
 */
class LiveUpdateManager(private val context: Context) {
    private val manager: NotificationManager? =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    private val notifyExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "aa-live-updates").apply { isDaemon = true }
    }

    @Volatile private var lastKey: String? = null
    @Volatile private var lastContext: SessionLiveUpdateContext? = null
    @Volatile private var lastState: SessionLiveUpdateState? = null
    @Volatile private var lastBuiltNotification: Notification? = null
    @Volatile private var updateSeq: Long = 0L

    init {
        notifyExecutor.execute { ensureChannel() }
    }

    private fun ensureChannel() {
        val mgr = manager ?: return
        val channel = NotificationChannel(
            CHANNEL_LIVE_UPDATES,
            "实时任务动态",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Agent 正在运行或等待审批时的低打扰实时状态通知"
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
        val (ctx, sanitized) = LiveUpdatePrivacy.buildSanitized(
            deviceId = deviceId,
            deviceName = deviceName,
            deviceColor = deviceColor,
            sessionId = sessionId,
            agentId = agentId,
            agentName = agentName,
            encrypted = encrypted,
            phase = phase,
            rawTitle = rawTitle,
            rawDetail = rawDetail,
            todoDone = todoDone,
            todoTotal = todoTotal,
            updatedAtEpoch = updatedAtEpoch,
        )
        val key = "$deviceId:$sessionId"
        val prev = lastState
        val prevCtx = lastContext
        if (key == lastKey && prevCtx == ctx && prev != null && prev.hasSameVisibleContent(sanitized)) {
            return
        }
        lastKey = key
        lastContext = ctx
        lastState = sanitized
        val seq = ++updateSeq
        notifyExecutor.execute {
            if (seq != updateSeq) return@execute
            val built = buildSessionNotification(ctx, sanitized)
            lastBuiltNotification = built
            if (hasNotificationPermission() || LiveKeepAliveService.isActive) {
                manager?.notify(NOTIFICATION_ID, built)
            }
        }
    }

    fun dismiss(keepForegroundNotification: Boolean = false, hasActiveTerminal: Boolean = false) {
        val hadActive = lastKey != null || lastBuiltNotification != null
        lastKey = null
        lastContext = null
        lastState = null
        lastBuiltNotification = null
        if (!keepForegroundNotification && !hadActive) return
        val seq = ++updateSeq
        notifyExecutor.execute {
            if (seq != updateSeq) return@execute
            if (keepForegroundNotification) {
                val fallback = buildKeepAliveFallbackNotification(hasActiveTerminal)
                lastBuiltNotification = fallback
                manager?.notify(NOTIFICATION_ID, fallback)
            } else {
                manager?.cancel(NOTIFICATION_ID)
            }
        }
    }

    /**
     * Posts a one-shot local notification (approval / completion / error) on `aa_alerts` or
     * `aa_activity`, strictly redacted via [LiveUpdatePrivacy.buildSanitized] for E2EE devices.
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
    ) {
        if (!hasNotificationPermission()) return
        val phase = when (kind) {
            LocalSessionNotificationKind.APPROVAL -> LiveUpdatePhase.WAITING_APPROVAL
            LocalSessionNotificationKind.COMPLETE -> LiveUpdatePhase.COMPLETED
            LocalSessionNotificationKind.ERROR -> LiveUpdatePhase.ERROR
        }
        val (ctx, sanitized) = LiveUpdatePrivacy.buildSanitized(
            deviceId = deviceId,
            deviceName = deviceName,
            deviceColor = deviceColor,
            sessionId = sessionId,
            agentId = agentId,
            agentName = agentName,
            encrypted = encrypted,
            phase = phase,
            rawTitle = rawTitle,
            rawDetail = null,
            todoDone = 0,
            todoTotal = 0,
            updatedAtEpoch = System.currentTimeMillis() / 1000.0,
        )
        val channelId = when (kind) {
            LocalSessionNotificationKind.APPROVAL,
            LocalSessionNotificationKind.ERROR -> NotificationChannels.CHANNEL_ALERTS
            LocalSessionNotificationKind.COMPLETE -> NotificationChannels.CHANNEL_ACTIVITY
        }
        val notifId = eventNotificationId(deviceId, sessionId)
        notifyExecutor.execute {
            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("aa_device_id", ctx.deviceId)
                ctx.sessionId?.let { putExtra("aa_session_id", it) }
                putExtra("aa_encrypted", ctx.encrypted)
                putExtra("aa_event_type", phase.wire)
            }
            val pending = PendingIntent.getActivity(
                context,
                notifId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val statusLabel = when (kind) {
                LocalSessionNotificationKind.APPROVAL -> "等待审批"
                LocalSessionNotificationKind.COMPLETE -> "已完成"
                LocalSessionNotificationKind.ERROR -> "遇到异常"
            }
            val largeIcon = NotificationIconBitmapRenderer.render(
                NotificationIconSpec(
                    agent = ctx.agentId,
                    agentName = ctx.agentName,
                    deviceId = ctx.deviceId,
                    deviceColor = ctx.deviceColor,
                ),
            )
            val built = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
                .setLargeIcon(largeIcon)
                .setContentTitle(sanitized.title)
                .setContentText(sanitized.detail ?: statusLabel)
                .setSubText("${ctx.deviceName} · $statusLabel")
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setCategory(
                    if (kind == LocalSessionNotificationKind.APPROVAL) {
                        NotificationCompat.CATEGORY_MESSAGE
                    } else {
                        NotificationCompat.CATEGORY_STATUS
                    },
                )
                .setPriority(
                    if (kind == LocalSessionNotificationKind.COMPLETE) {
                        NotificationCompat.PRIORITY_DEFAULT
                    } else {
                        NotificationCompat.PRIORITY_HIGH
                    },
                )
                .build()
            manager?.notify(notifId, built)
        }
    }

    fun cancelSessionEvent(deviceId: String, sessionId: String) {
        val notifId = eventNotificationId(deviceId, sessionId)
        notifyExecutor.execute {
            manager?.cancel(notifId)
        }
    }

    private fun eventNotificationId(deviceId: String, sessionId: String): Int =
        EVENT_NOTIFICATION_ID_BASE + (("$deviceId::$sessionId").hashCode() and 0x7fff)

    /**
     * Returns the notification to attach to [LiveKeepAliveService.startForeground] on the exact same
     * [NOTIFICATION_ID] so users never see a duplicate second status bar notification.
     */
    fun currentForegroundNotification(hasActiveTerminal: Boolean): Notification {
        val ctx = lastContext
        val state = lastState
        if (ctx != null && state != null && !state.phase.isTerminal) {
            return buildSessionNotification(ctx, state)
        }
        return lastBuiltNotification ?: buildKeepAliveFallbackNotification(hasActiveTerminal)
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

    private fun buildSessionNotification(ctx: SessionLiveUpdateContext, state: SessionLiveUpdateState): Notification {
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("aa_device_id", ctx.deviceId)
            ctx.sessionId?.let { putExtra("aa_session_id", it) }
            putExtra("aa_encrypted", ctx.encrypted)
            putExtra("aa_event_type", state.phase.wire)
        }
        val pending = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val statusLabel = when (state.phase) {
            LiveUpdatePhase.RUNNING -> if (state.hasTodoProgress) "待办 ${state.todoDone}/${state.todoTotal}" else "正在运行"
            LiveUpdatePhase.WAITING_APPROVAL -> "等待审批"
            LiveUpdatePhase.COMPLETED -> "已完成"
            LiveUpdatePhase.ERROR -> "遇到异常"
        }

        val largeIcon = NotificationIconBitmapRenderer.render(
            NotificationIconSpec(
                agent = ctx.agentId,
                agentName = ctx.agentName,
                deviceId = ctx.deviceId,
                deviceColor = ctx.deviceColor,
            ),
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setLargeIcon(largeIcon)
            .setContentTitle(state.title)
            .setSubText("${ctx.deviceName} · $statusLabel")
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(!state.phase.isTerminal)
            .setAutoCancel(state.phase.isTerminal)
            .setUsesChronometer(false)
            .setShowWhen(false)
            .setSilent(state.phase == LiveUpdatePhase.RUNNING)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(
                if (state.phase == LiveUpdatePhase.WAITING_APPROVAL) {
                    NotificationCompat.PRIORITY_HIGH
                } else {
                    NotificationCompat.PRIORITY_LOW
                },
            )

        // Never duplicate "正在运行" in detail text (LiveUpdatePrivacy already guarantees null when redundant).
        state.detail?.let { builder.setContentText(it) }

        if (state.hasTodoProgress) {
            builder.setProgress(state.todoTotal, state.todoDone, false)
        } else {
            builder.setProgress(0, 0, false)
        }

        return builder.build()
    }

    companion object {
        const val CHANNEL_LIVE_UPDATES = "aa_live_updates"
        const val NOTIFICATION_ID = 3001
        private const val EVENT_NOTIFICATION_ID_BASE = 3100
    }
}
