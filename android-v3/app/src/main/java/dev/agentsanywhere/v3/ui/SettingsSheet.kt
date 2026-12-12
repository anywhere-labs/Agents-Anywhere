package dev.agentsanywhere.v3.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassSettings
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable

/**
 * Layer-1 Native Settings Sheet aligned with iOS `AccountSettingsSheet` + POC Liquid Glass controls:
 * - Account summary card
 * - Liquid Glass (`液态玻璃效果`, `模糊程度` slider, `面板和菜单的玻璃`, `省电模式下保持玻璃`)
 * - New-session Composer placement (`自动` / `居中` / `底部`)
 * - Honest Push Notification status (`PushAvailability` from `GET /push/config` + `/readyz` fallback,
 *   never falsely claiming "已开启" when server JPush is disabled!)
 * - Paired E2EE Devices trust store + Privacy Policy + Clear Cache + Sign Out.
 */
@Composable
fun SettingsSheet(state: AppState, glass: GlassSettings, visible: Boolean) {
    var privacyOpen by remember { mutableStateOf(false) }

    AASheet(visible = visible, onDismiss = { state.settingsOpen = false }, allowsLarge = true) {
        val c = AA.colors
        val signedIn = state.authState as? AuthState.SignedIn
        val trusted = state.trustStore.all()
        var notifPermissionGranted by remember(visible) { mutableStateOf(state.liveUpdates.hasNotificationPermission()) }
        val notifPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            notifPermissionGranted = granted
            if (granted) state.updatePushEnabled(true)
        }

        SheetHeader(title = "设置") { state.settingsOpen = false }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // 1. Account card
            if (signedIn != null) {
                SettingsCard {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        AccountAvatar(signedIn.user.label, size = 44.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText(signedIn.user.label, font = AAFonts.headline, color = c.label, maxLines = 1)
                            signedIn.user.email?.takeIf { it != signedIn.user.label }?.let {
                                AAText(it, font = AAFonts.footnote, color = c.secondaryLabel, maxLines = 1)
                            }
                            AAText(signedIn.serverUrl, font = AAFonts.caption, color = c.tertiaryLabel, mono = true, maxLines = 1)
                        }
                    }
                }
            }

            // 2. Liquid Glass controls (POC full parity)
            SettingsCard {
                AAText("外观与液态玻璃", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                SettingsToggleRow(
                    title = "液态玻璃效果",
                    subtitle = if (glass.supported) "Android 12+ 实时模糊与边缘折射" else "当前系统低于 Android 12，已自动使用实色表面",
                    checked = glass.enabled && glass.supported,
                    enabled = glass.supported,
                    onCheckedChange = { glass.updateEnabled(it) },
                )
                if (glass.supported && glass.enabled) {
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator))
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            AAText("模糊程度", font = AAFonts.subheadline, color = c.label)
                            AAText("${(glass.frost * 100).toInt()}%", font = AAFonts.footnote, color = c.secondaryLabel, mono = true)
                        }
                        AASlider(
                            value = glass.frost,
                            onValueChange = { glass.updateFrost(it) },
                        )
                    }
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator))
                    SettingsToggleRow(
                        title = "面板和菜单的玻璃",
                        subtitle = "关闭可省电；顶栏与输入框仍保留液态玻璃",
                        checked = glass.sheetGlass,
                        enabled = true,
                        onCheckedChange = { glass.updateSheetGlass(it) },
                    )
                    if (glass.powerSave) {
                        Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator))
                        SettingsToggleRow(
                            title = "省电模式下保持玻璃",
                            subtitle = "系统已开启省电模式，默认自动降级实色",
                            checked = glass.ignorePowerSaver,
                            enabled = true,
                            onCheckedChange = { glass.updateIgnorePowerSaver(it) },
                        )
                    }
                }
            }

            // 3. New Conversation Composer placement (`自动` / `居中` / `底部`)
            SettingsCard {
                AAText("新建对话输入框位置", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for ((key, label) in listOf("auto" to "自动", "center" to "居中", "bottom" to "底部")) {
                        val active = state.composerPlacement == key
                        Box(
                            Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(50))
                                .background(if (active) c.primaryControlBackground else c.groupedFill)
                                .pressable(Press.Dim) { state.updateComposerPlacement(key) }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText(
                                label,
                                font = AAFonts.footnote,
                                weight = 500,
                                color = if (active) c.primaryControlForeground else c.label,
                            )
                        }
                    }
                }
                AAText("「自动」在手机窄屏沉底、平板/折叠屏展开态居中，与 iOS 保持一致。", font = AAFonts.caption, color = c.secondaryLabel)
            }

            // 4. Honest Push Notification Status (`PushAvailability` from `GET /push/config` + `/readyz`)
            SettingsCard {
                val availability = state.pushState.availability(
                    userEnabled = state.pushEnabled && state.privacyConsented,
                    osPermissionGranted = notifPermissionGranted,
                )
                val statusSummary = when (availability) {
                    PushAvailability.ENABLED -> "已开启极光推送（加密设备严格无正文提醒）"
                    PushAvailability.USER_DISABLED -> if (!state.privacyConsented) "尚未同意推送隐私协议（SDK 未启动）" else "已关闭消息推送"
                    PushAvailability.PERMISSION_REQUIRED -> "系统尚未授予通知权限，点击下方按钮开启"
                    PushAvailability.SERVER_DISABLED -> "当前服务器未配置 Android 推送通道，暂不可用"
                    PushAvailability.SDK_NOT_CONFIGURED -> "当前安装包未配置极光推送 AppKey，暂不可用"
                    PushAvailability.PENDING_TOKEN -> "正在等待极光推送注册设备标识…"
                    PushAvailability.ERROR -> "推送注册失败：${state.pushState.lastError ?: "未知错误"}"
                }
                SettingsToggleRow(
                    title = "消息推送通知",
                    subtitle = statusSummary,
                    checked = state.pushEnabled && state.privacyConsented && availability != PushAvailability.SERVER_DISABLED,
                    enabled = availability != PushAvailability.SERVER_DISABLED,
                    onCheckedChange = { enabled ->
                        if (enabled && !state.privacyConsented) state.grantPrivacyConsent()
                        state.updatePushEnabled(enabled)
                    },
                )
                if (!notifPermissionGranted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    GlassButton(
                        title = "授予系统通知权限",
                        height = 40.dp,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    )
                }
            }

            // 5. Paired E2EE Devices (TrustStore)
            SettingsCard {
                AAText("已配对加密设备 (${trusted.size})", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                if (trusted.isEmpty()) {
                    AAText("暂无本地钉扎的端到端加密设备", font = AAFonts.subheadline, color = c.tertiaryLabel)
                } else {
                    for (rec in trusted) {
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            AASymbol("Lock", size = 16.dp, tint = c.green)
                            Column(Modifier.weight(1f)) {
                                AAText(rec.deviceNameHint ?: rec.deviceId, font = AAFonts.subheadline, color = c.label, maxLines = 1)
                                AAText(
                                    runCatching { SasCrypto.formatKeyFingerprint(rec.devicePub) }.getOrDefault(rec.devicePub),
                                    font = AAFonts.caption2,
                                    color = c.secondaryLabel,
                                    mono = true,
                                    maxLines = 1,
                                )
                            }
                            AAText(
                                "移除",
                                font = AAFonts.footnote,
                                color = c.red,
                                modifier = Modifier.pressable(Press.Dim) { state.removeDeviceTrust(rec.deviceId) },
                            )
                        }
                    }
                }
            }

            // 6. Privacy, Cache & Sign Out
            GlassButton(
                title = "隐私政策与加密说明",
                symbol = "ShieldCheck",
                modifier = Modifier.fillMaxWidth(),
                onClick = { privacyOpen = true },
            )
            GlassButton(
                title = "清空本地列表缓存",
                modifier = Modifier.fillMaxWidth(),
                onClick = { state.clearOfflineCache() },
            )
            GlassButton(
                title = "退出登录",
                destructive = true,
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    state.settingsOpen = false
                    state.signOut()
                },
            )
            Spacer(Modifier.height(16.dp))
        }
    }

    PrivacyPolicySheet(visible = privacyOpen, onDismiss = { privacyOpen = false })
}

@Composable
private fun SettingsCard(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(22.dp))
            .background(AA.colors.sheetCard)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        content()
    }
}

@Composable
private fun SettingsToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            AAText(title, font = AAFonts.body, color = if (enabled) c.label else c.secondaryLabel)
            AAText(subtitle, font = AAFonts.caption, color = c.secondaryLabel)
        }
        AASwitch(checked = checked, enabled = enabled, onChange = onCheckedChange)
    }
}

/**
 * Crisp iOS-style UISlider (4dp thin pill track + 24dp circular elevated white thumb),
 * keeping Material 3 widget styling completely out of the Liquid Glass Settings sheet.
 */
@Composable
private fun AASlider(
    value: Float,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = AA.colors
    val currentOnChange by rememberUpdatedState(onValueChange)
    val clamped = value.coerceIn(0f, 1f)
    val density = LocalDensity.current
    val thumbSize = 24.dp
    val thumbPx = with(density) { thumbSize.toPx() }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .height(32.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        val totalPx = with(density) { maxWidth.toPx() }.coerceAtLeast(thumbPx + 1f)
        val travelPx = (totalPx - thumbPx).coerceAtLeast(1f)

        fun updateFromX(x: Float) {
            val next = ((x - thumbPx / 2f) / travelPx).coerceIn(0f, 1f)
            currentOnChange(next)
        }

        Box(
            Modifier
                .fillMaxWidth()
                .height(32.dp)
                .pointerInput(travelPx) {
                    detectTapGestures { offset -> updateFromX(offset.x) }
                }
                .pointerInput(travelPx) {
                    detectHorizontalDragGestures { change, _ ->
                        change.consume()
                        updateFromX(change.position.x)
                    }
                },
            contentAlignment = Alignment.CenterStart,
        ) {
            // Inactive track
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(4.dp)
                    .clip(RoundedCornerShape(50))
                    .background(c.separator.copy(alpha = 0.55f)),
            )
            // Active track
            Box(
                Modifier
                    .fillMaxWidth(fraction = ((clamped * travelPx + thumbPx / 2f) / totalPx).coerceIn(0f, 1f))
                    .height(4.dp)
                    .clip(RoundedCornerShape(50))
                    .background(c.label),
            )
            // iOS-style circular thumb
            Box(
                Modifier
                    .offset { IntOffset((clamped * travelPx).roundToInt(), 0) }
                    .size(thumbSize)
                    .shadow(elevation = 3.dp, shape = CircleShape, clip = false)
                    .clip(CircleShape)
                    .background(Color.White)
                    .border(0.5.dp, Color.Black.copy(alpha = 0.10f), CircleShape),
            )
        }
    }
}
