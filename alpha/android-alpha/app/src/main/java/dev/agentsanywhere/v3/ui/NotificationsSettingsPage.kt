package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.core.services.NotificationPermissionState
import dev.agentsanywhere.v3.platform.BatteryOptimizationHelper
import kotlinx.coroutines.launch
import androidx.compose.runtime.rememberCoroutineScope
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
    if (!pushEnabled && !liveUpdatesEnabled) return l10n("已关闭")
    if (!pushEnabled && liveUpdatesEnabled) return l10n("仅实时更新")
    if (!isSignedInCloud) return l10n("直连可用")
    return when (availability) {
        PushAvailability.ENABLED -> l10n("已开启")
        PushAvailability.USER_DISABLED -> l10n("已关闭")
        PushAvailability.SERVER_DISABLED, PushAvailability.SDK_NOT_CONFIGURED -> l10n("仅本机")
        PushAvailability.PERMISSION_REQUIRED, PushAvailability.ERROR -> l10n("需检查")
        PushAvailability.PENDING_TOKEN -> l10n("连接中")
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
            l10n("开启后在需要审批、提问或完成时提醒")
        } else {
            l10n("关闭后不再发送横幅和声音提醒")
        }
    }
    if (!isSignedInCloud) {
        return l10n("局域网直连时在本机提醒，无需云端推送")
    }
    return when (availability) {
        PushAvailability.ENABLED -> l10n("已开启，端到端加密设备仅发不含正文的提醒")
        PushAvailability.USER_DISABLED -> l10n("开启后在需要审批、提问或完成时提醒")
        PushAvailability.PERMISSION_REQUIRED -> l10n("系统尚未授予通知权限，轻点下方开启")
        PushAvailability.SERVER_DISABLED -> l10n("服务器未开启离线推送，本机与直连提醒仍可用")
        PushAvailability.SDK_NOT_CONFIGURED -> l10n("本机与直连提醒可用，当前包未启用离线推送")
        PushAvailability.PENDING_TOKEN -> l10n("正在连接离线推送，本机提醒已就绪…")
        PushAvailability.ERROR -> l10n("离线推送连接异常，本机与直连提醒仍可用")
    }
}

@Composable
internal fun NotificationsSettingsPage() {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val settings = LocalSettingsStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val ctx = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val uiScope = rememberCoroutineScope()
    var notifPermissionState by remember { mutableStateOf(NotificationPermissionState.UNKNOWN) }
    val notifPermissionGranted = notifPermissionState.canDeliverAlerts
    var ignoringBatteryOpt by remember { mutableStateOf(BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)) }
    val notifPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notifPermissionState = if (granted) NotificationPermissionState.AUTHORIZED else NotificationPermissionState.DENIED
        if (granted) settings.updatePushEnabled(true)
    }

    // Hydrate synced notification preferences & OS permission state whenever this page opens.
    LaunchedEffect(Unit) {
        notifPermissionState = kernel.peripherals.notification.permissionState()
        settings.syncPushPreferencesFromServer(force = true)
    }

    // Re-check OS notification & battery optimization status when returning from system Settings.
    DisposableEffect(lifecycleOwner, ctx) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                uiScope.launch {
                    notifPermissionState = kernel.peripherals.notification.permissionState()
                }
                ignoringBatteryOpt = BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val availability = settings.pushState.availability(
        userEnabled = settings.pushEnabled && settings.privacyConsented,
        osPermissionGranted = notifPermissionGranted,
    )
    val statusSummary = resolveNotificationsStatusSubtitle(
        pushEnabled = settings.pushEnabled,
        privacyConsented = settings.privacyConsented,
        isSignedInCloud = workspace.isSignedInCloud,
        availability = availability,
    )
    val liveUpdatesSubtitle = when {
        !settings.liveUpdatesEnabled -> l10n("关闭后不再在通知栏展示进行中的对话")
        Build.VERSION.SDK_INT >= 36 && assembly.liveUpdates.canPostPromotedLiveUpdates() ->
            l10n("已在通知栏与状态栏实时展示最多 3 个对话")
        else -> l10n("在通知栏集中展示最多 3 个进行中的对话")
    }
    val keepAliveSubtitle = when {
        settings.keepAliveServiceActive -> l10n("当前正在后台保持连接，空闲后自动暂停")
        settings.keepAliveTimedOut -> l10n("已达系统今日后台时长上限，切回前台后自动恢复")
        settings.backgroundKeepAliveEnabled -> l10n("有任务运行或终端打开时不易断连，耗电略增")
        else -> l10n("切出应用后将尽快释放连接，由推送提醒进度")
    }
    val prefsBusy = settings.notificationPrefsSaving

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        GroupedSection(
            header = l10n("提醒方式"),
            footer = l10n("普通通知与多任务实时更新相互独立；局域网直连设备在本机直接展示完整标题，云端端到端加密设备仅发不含正文的提醒。"),
        ) {
            GroupedToggleRow(
                title = l10n("消息通知"),
                subtitle = statusSummary,
                checked = settings.pushEnabled,
                enabled = true,
                onCheckedChange = { enabled ->
                    if (enabled && workspace.isSignedInCloud && !settings.privacyConsented) {
                        settings.grantPrivacyConsent()
                    }
                    settings.updatePushEnabled(enabled)
                },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("多任务实时更新"),
                subtitle = liveUpdatesSubtitle,
                checked = settings.liveUpdatesEnabled,
                enabled = true,
                onCheckedChange = { settings.updateLiveUpdatesEnabled(it) },
            )
            if (!notifPermissionGranted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                GroupedDivider(indent = 18.dp)
                Box(Modifier.padding(horizontal = 18.dp, vertical = 12.dp)) {
                    GlassButton(
                        title = l10n("授予系统通知权限"),
                        height = 42.dp,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    )
                }
            }
        }

        GroupedSection(
            header = l10n("提醒内容"),
            footer = l10n("选择哪些事件发送横幅提醒；Agent 提问默认静默展示，不打断正在进行的操作。"),
        ) {
            GroupedToggleRow(
                title = l10n("等待审批"),
                subtitle = l10n("需要你确认操作或权限时立即提醒"),
                checked = settings.notifyOnApproval,
                enabled = !prefsBusy,
                onCheckedChange = { settings.updateNotifyOnApproval(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("Agent 提问"),
                subtitle = l10n("Agent 向你提问时静默提醒，不打断声音"),
                checked = settings.notifyOnQuestion,
                enabled = !prefsBusy,
                onCheckedChange = { settings.updateNotifyOnQuestion(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("完成提醒"),
                subtitle = l10n("对话回复完成时发送提醒"),
                checked = settings.notifyOnComplete,
                enabled = !prefsBusy,
                onCheckedChange = { settings.updateNotifyOnComplete(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("出错提醒"),
                subtitle = l10n("任务运行遇到异常时立即提醒"),
                checked = settings.notifyOnError,
                enabled = !prefsBusy,
                onCheckedChange = { settings.updateNotifyOnError(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("提示音"),
                subtitle = l10n("关闭后所有提醒均静默展示"),
                checked = settings.notifySound,
                enabled = !prefsBusy,
                onCheckedChange = { settings.updateNotifySound(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("仅在后台提醒"),
                subtitle = l10n("在应用内查看其他对话时不弹横幅"),
                checked = settings.onlyWhenBackground,
                enabled = true,
                onCheckedChange = { settings.updateOnlyWhenBackground(it) },
            )
        }

        if (workspace.isSignedInCloud) {
            GroupedSection(header = l10n("共享与协作")) {
                GroupedToggleRow(
                    title = l10n("共享设备动态"),
                    subtitle = l10n("协作者操作你的设备或共享设备有动态时提醒"),
                    checked = settings.notifySharedActivity,
                    enabled = !prefsBusy,
                    onCheckedChange = { settings.updateNotifySharedActivity(it) },
                )
            }
        }

        GroupedSection(
            header = l10n("后台连接"),
            footer = l10n("仅在有 Agent 正在运行、等待审批或打开远程终端时生效；所有任务空闲 1 分钟后自动停止，不会全天候驻留后台。"),
        ) {
            GroupedToggleRow(
                title = l10n("任务运行期间保持连接"),
                subtitle = keepAliveSubtitle,
                checked = settings.backgroundKeepAliveEnabled,
                enabled = true,
                onCheckedChange = { assembly.keepAliveCoordinator.updateBackgroundKeepAliveEnabled(it) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedNavigationRow(
                title = l10n("电池用量设置"),
                subtitle = if (ignoringBatteryOpt) l10n("系统不会在锁屏后主动冻结连接") else l10n("设为「无限制」可减少锁屏断连，待机耗电略增"),
                value = if (ignoringBatteryOpt) l10n("已设为无限制") else l10n("去设置"),
                valueColor = if (ignoringBatteryOpt) c.green else c.secondaryLabel,
                onClick = { BatteryOptimizationHelper.openBatterySettings(ctx) },
            )
        }
    }
}
