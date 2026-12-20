package dev.agentsanywhere.v3.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.platform.BatteryOptimizationHelper
import dev.agentsanywhere.v3.platform.LiveUpdatePromotionHelper
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedNavigationRow
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedToggleRow
import dev.anywherelabs.uikit.UIKit

/** Resolves concise Settings root badge for Notifications (honoring LAN-only & local reminders). */
internal fun resolveNotificationsRootBadge(
    pushEnabled: Boolean,
    liveUpdatesEnabled: Boolean,
    isSignedInCloud: Boolean,
    availability: PushAvailability,
): String {
    if (!pushEnabled && !liveUpdatesEnabled) return "已关闭"
    if (!pushEnabled && liveUpdatesEnabled) return "仅实时更新"
    if (!isSignedInCloud) return "直连可用"
    return when (availability) {
        PushAvailability.ENABLED -> "已开启"
        PushAvailability.USER_DISABLED -> "已关闭"
        PushAvailability.SERVER_DISABLED, PushAvailability.SDK_NOT_CONFIGURED -> "仅本机"
        PushAvailability.PERMISSION_REQUIRED, PushAvailability.ERROR -> "需检查"
        PushAvailability.PENDING_TOKEN -> "连接中"
    }
}

/** Resolves Apple-UX-compliant subtitle for the primary Notifications toggle. */
internal fun resolveNotificationsStatusSubtitle(
    pushEnabled: Boolean,
    privacyConsented: Boolean,
    isSignedInCloud: Boolean,
    availability: PushAvailability,
): String {
    if (!pushEnabled) {
        return if (!privacyConsented && isSignedInCloud) {
            "开启后在需要审批、提问或完成时提醒"
        } else {
            "关闭后不再发送横幅和声音提醒"
        }
    }
    if (!isSignedInCloud) {
        return "局域网直连时在本机提醒，无需云端推送"
    }
    return when (availability) {
        PushAvailability.ENABLED -> "已开启，端到端加密设备仅发不含正文的提醒"
        PushAvailability.USER_DISABLED -> "开启后在需要审批、提问或完成时提醒"
        PushAvailability.PERMISSION_REQUIRED -> "系统尚未授予通知权限，轻点下方开启"
        PushAvailability.SERVER_DISABLED -> "服务器未开启离线推送，本机与直连提醒仍可用"
        PushAvailability.SDK_NOT_CONFIGURED -> "本机与直连提醒可用，当前包未启用离线推送"
        PushAvailability.PENDING_TOKEN -> "正在连接离线推送，本机提醒已就绪…"
        PushAvailability.ERROR -> "离线推送连接异常，本机与直连提醒仍可用"
    }
}

@Composable
internal fun NotificationsSettingsPage(state: AppState) {
    val c = UIKit.colors
    val ctx = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var notifPermissionGranted by remember { mutableStateOf(state.liveUpdates.hasNotificationPermission()) }
    var ignoringBatteryOpt by remember { mutableStateOf(BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)) }
    var liveUpdatesPromoted by remember { mutableStateOf(LiveUpdatePromotionHelper.canPromote(ctx)) }
    val notifPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notifPermissionGranted = granted
        if (granted) state.updatePushEnabled(true)
    }

    // Hydrate synced notification preferences from server whenever this page opens while signed in.
    LaunchedEffect(Unit) {
        state.syncPushPreferencesFromServer(force = true)
    }

    // Re-check OS notification & battery optimization status when returning from system Settings.
    DisposableEffect(lifecycleOwner, ctx) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notifPermissionGranted = state.liveUpdates.hasNotificationPermission()
                ignoringBatteryOpt = BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)
                liveUpdatesPromoted = LiveUpdatePromotionHelper.canPromote(ctx)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val availability = state.pushState.availability(
        userEnabled = state.pushEnabled && state.privacyConsented,
        osPermissionGranted = notifPermissionGranted,
    )
    val statusSummary = resolveNotificationsStatusSubtitle(
        pushEnabled = state.pushEnabled,
        privacyConsented = state.privacyConsented,
        isSignedInCloud = state.isSignedInCloud,
        availability = availability,
    )
    val liveUpdatesSubtitle = when {
        !state.liveUpdatesEnabled -> "关闭后不再在通知栏展示进行中的对话"
        Build.VERSION.SDK_INT >= 36 && state.liveUpdates.canPostPromotedLiveUpdates() ->
            "已在通知栏与状态栏实时展示最多 3 个对话"
        else -> "在通知栏集中展示最多 3 个进行中的对话"
    }
    val keepAliveSubtitle = when {
        state.keepAliveServiceActive -> "当前正在后台保持连接，空闲后自动暂停"
        state.keepAliveTimedOut -> "已达系统今日后台时长上限，切回前台后自动恢复"
        state.backgroundKeepAliveEnabled -> "有任务运行或终端打开时不易断连，耗电略增"
        else -> "切出应用后将尽快释放连接，由推送提醒进度"
    }
    val prefsBusy = state.notificationPrefsSaving

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        GroupedSection(
            header = "提醒方式",
            footer = "普通通知与多任务实时更新相互独立；局域网直连设备在本机直接展示完整标题，云端端到端加密设备仅发不含正文的提醒。",
        ) {
            GroupedToggleRow(
                title = "消息通知",
                subtitle = statusSummary,
                checked = state.pushEnabled,
                enabled = true,
                onCheckedChange = { enabled ->
                    if (enabled && state.isSignedInCloud && !state.privacyConsented) {
                        state.grantPrivacyConsent()
                    }
                    state.updatePushEnabled(enabled)
                },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "多任务实时更新",
                subtitle = liveUpdatesSubtitle,
                checked = state.liveUpdatesEnabled,
                enabled = true,
                onCheckedChange = { state.updateLiveUpdatesEnabled(it) },
            )
            if (state.liveUpdatesEnabled && LiveUpdatePromotionHelper.isSupported) {
                GroupedDivider(indent = 18.dp)
                GroupedNavigationRow(
                    title = "状态栏实时更新",
                    subtitle = if (liveUpdatesPromoted) {
                        "运行或等待确认时在状态栏胶囊（ColorOS 流体云）中显示"
                    } else {
                        "在系统设置中打开「实时更新」后，可在状态栏胶囊（ColorOS 流体云）中显示"
                    },
                    value = if (liveUpdatesPromoted) "已打开" else "去设置",
                    valueColor = if (liveUpdatesPromoted) c.green else c.secondaryLabel,
                    onClick = { LiveUpdatePromotionHelper.openSettings(ctx) },
                )
            }
            if (!notifPermissionGranted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                GroupedDivider(indent = 18.dp)
                Box(Modifier.padding(horizontal = 18.dp, vertical = 12.dp)) {
                    GlassButton(
                        title = "授予系统通知权限",
                        height = 42.dp,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    )
                }
            }
        }

        GroupedSection(
            header = "提醒内容",
            footer = "选择哪些事件发送横幅提醒；Agent 提问默认静默展示，不打断正在进行的操作。",
        ) {
            GroupedToggleRow(
                title = "等待审批",
                subtitle = "需要你确认操作或权限时立即提醒",
                checked = state.notifyOnApproval,
                enabled = !prefsBusy,
                onCheckedChange = { state.updateNotifyOnApproval(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "Agent 提问",
                subtitle = "Agent 向你提问时静默提醒，不打断声音",
                checked = state.notifyOnQuestion,
                enabled = !prefsBusy,
                onCheckedChange = { state.updateNotifyOnQuestion(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "完成提醒",
                subtitle = "对话回复完成时发送提醒",
                checked = state.notifyOnComplete,
                enabled = !prefsBusy,
                onCheckedChange = { state.updateNotifyOnComplete(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "出错提醒",
                subtitle = "任务运行遇到异常时立即提醒",
                checked = state.notifyOnError,
                enabled = !prefsBusy,
                onCheckedChange = { state.updateNotifyOnError(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "提示音",
                subtitle = "关闭后所有提醒均静默展示",
                checked = state.notifySound,
                enabled = !prefsBusy,
                onCheckedChange = { state.updateNotifySound(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = "仅在后台提醒",
                subtitle = "在应用内查看其他对话时不弹横幅",
                checked = state.onlyWhenBackground,
                enabled = true,
                onCheckedChange = { state.updateOnlyWhenBackground(it) },
            )
        }

        if (state.isSignedInCloud) {
            GroupedSection(header = "共享与协作") {
                GroupedToggleRow(
                    title = "共享设备动态",
                    subtitle = "协作者操作你的设备或共享设备有动态时提醒",
                    checked = state.notifySharedActivity,
                    enabled = !prefsBusy,
                    onCheckedChange = { state.updateNotifySharedActivity(it) },
                )
            }
        }

        GroupedSection(
            header = "后台连接",
            footer = "仅在有 Agent 正在运行、等待审批或打开远程终端时生效；所有任务空闲 1 分钟后自动停止，不会全天候驻留后台。",
        ) {
            GroupedToggleRow(
                title = "任务运行期间保持连接",
                subtitle = keepAliveSubtitle,
                checked = state.backgroundKeepAliveEnabled,
                enabled = true,
                onCheckedChange = { state.updateBackgroundKeepAliveEnabled(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedNavigationRow(
                title = "电池用量设置",
                subtitle = if (ignoringBatteryOpt) "系统不会在锁屏后主动冻结连接" else "设为「无限制」可减少锁屏断连，待机耗电略增",
                value = if (ignoringBatteryOpt) "已设为无限制" else "去设置",
                valueColor = if (ignoringBatteryOpt) c.green else c.secondaryLabel,
                onClick = { BatteryOptimizationHelper.openBatterySettings(ctx) },
            )
        }
    }
}
