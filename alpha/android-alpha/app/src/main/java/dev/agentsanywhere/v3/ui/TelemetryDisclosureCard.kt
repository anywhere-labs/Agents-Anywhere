package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import dev.anywherelabs.uikit.GlassSwitch
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.Locale

data class TelemetryDisclosureItem(
    val title: String,
    val detail: String,
)

data class TelemetryStrings(
    val sectionTitle: String,
    val appSwitchTitle: String,
    val appSwitchSubtitle: String,
    val deviceSwitchTitle: String,
    val deviceSwitchSubtitle: String,
    val statusEnabled: String,
    val statusDisabled: String,
    val statusEnvDisabled: String,
    val envLockCaption: String,
    val deviceOfflineCaption: String,
    val collectedHeading: String,
    val collectedItems: List<TelemetryDisclosureItem>,
    val neverCollectedHeading: String,
    val neverCollectedItems: List<TelemetryDisclosureItem>,
    val appScopeFooter: String,
    val deviceScopeFooter: String,
    val saveFailedFallback: String,
)

/**
 * Bilingual (`zh-CN` & `en`) Apple-style UX writing for the Product Improvement Program.
 * Follows `.agents/skills/apple-ux-writing/SKILL.md`: calm, honest, jargon-free user copy.
 */
object TelemetryCopy {
    val zh: TelemetryStrings = TelemetryStrings(
        sectionTitle = "用户体验改进计划",
        appSwitchTitle = "共享匿名使用与诊断数据",
        appSwitchSubtitle = "帮助我们改进应用稳定性、兼容性和常用功能。可随时关闭。",
        deviceSwitchTitle = "共享此设备的匿名诊断数据",
        deviceSwitchSubtitle = "帮助我们改进这台电脑的连接稳定性和 Agent 兼容性。可随时关闭。",
        statusEnabled = "已开启",
        statusDisabled = "已关闭",
        statusEnvDisabled = "环境变量已禁用",
        envLockCaption = "这台电脑已通过环境变量（AA_TELEMETRY 或 DO_NOT_TRACK）关闭诊断上报，此处开关已锁定。",
        deviceOfflineCaption = "这台电脑当前离线，联网后即可修改此设置。",
        collectedHeading = "会收集（匿名计数与运行环境）",
        collectedItems = listOf(
            TelemetryDisclosureItem(
                title = "版本与系统环境",
                detail = "应用版本、系统大版本、设备形态与 Android 系统浏览器内核大版本，用于排查不同机型的显示和滚动兼容问题。",
            ),
            TelemetryDisclosureItem(
                title = "内置 Agent 生态",
                detail = "已安装和使用的内置 Agent 分类计数，帮助优先完善热门 Agent 的适配。",
            ),
            TelemetryDisclosureItem(
                title = "核心功能频次",
                detail = "终端、文件、端口预览、导出上下文、推送通知与 Orches 等常用功能的开启次数。",
            ),
            TelemetryDisclosureItem(
                title = "稳定性与错误分类",
                detail = "连接方式与粗粒度耗时区间，以及固定分类的连接或界面异常计数。",
            ),
        ),
        neverCollectedHeading = "不会收集（自动脱敏或本地拦截）",
        neverCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = "对话与代码内容",
                detail = "绝不读取或发送你的提问、回复、代码片段、终端输出与文件内容。",
            ),
            TelemetryDisclosureItem(
                title = "路径与个人身份",
                detail = "不包含账号邮箱、设备名称、主机名、文件夹路径、仓库名或网络地址，上报请求也不携带登录态。",
            ),
            TelemetryDisclosureItem(
                title = "凭据与自定义名称",
                detail = "不包含任何密钥、令牌或命令参数；自定义 Agent 名称会自动归类为通用类别。",
            ),
            TelemetryDisclosureItem(
                title = "定期轮转匿名标识",
                detail = "仅使用按月自动更换的随机匿名编号，无法关联到你的账号或跨月追踪设备。",
            ),
        ),
        appScopeFooter = "此开关仅控制当前 Android 应用，关闭后会立即清空未发送的缓存数据。各台电脑的诊断设置可在对应的「设备设置」中单独管理。",
        deviceScopeFooter = "此开关仅控制这台电脑，与当前手机的设置相互独立。若需通过环境变量长期关闭，可在电脑上设置 AA_TELEMETRY=0 或 DO_NOT_TRACK=1。",
        saveFailedFallback = "保存用户体验改进计划设置失败，请稍后重试。",
    )

    val en: TelemetryStrings = TelemetryStrings(
        sectionTitle = "Product Improvement",
        appSwitchTitle = "Share Anonymous Diagnostics",
        appSwitchSubtitle = "Helps improve stability, compatibility, and core features. Turn off anytime.",
        deviceSwitchTitle = "Share Device Diagnostics",
        deviceSwitchSubtitle = "Helps improve connection stability and Agent compatibility on this computer.",
        statusEnabled = "On",
        statusDisabled = "Off",
        statusEnvDisabled = "Locked by Env",
        envLockCaption = "This computer turned off anonymous diagnostics via an environment variable (AA_TELEMETRY or DO_NOT_TRACK), so this switch is locked.",
        deviceOfflineCaption = "This computer is currently offline. Connect to change this setting.",
        collectedHeading = "Collected (Anonymous Counts & Environment)",
        collectedItems = listOf(
            TelemetryDisclosureItem(
                title = "App & System Environment",
                detail = "App version, major OS version, form factor, and major Android system browser engine version to fix display and scrolling issues.",
            ),
            TelemetryDisclosureItem(
                title = "Built-In Agent Ecosystem",
                detail = "Anonymous counts for built-in Agents to help prioritize compatibility improvements.",
            ),
            TelemetryDisclosureItem(
                title = "Core Feature Usage",
                detail = "Usage counts for core features such as Terminal, Files, Port Previews, Context Export, Notifications, and Orches.",
            ),
            TelemetryDisclosureItem(
                title = "Stability & Error Categories",
                detail = "Connection type, coarse latency ranges, and predefined error categories for crashes or connection failures.",
            ),
        ),
        neverCollectedHeading = "Never Collected (Redacted or Blocked Locally)",
        neverCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = "Conversations & Code",
                detail = "Never reads or sends your prompts, replies, code snippets, terminal output, or files.",
            ),
            TelemetryDisclosureItem(
                title = "Paths & Personal Identity",
                detail = "Excludes your email, account, device name, hostname, folder paths, repository names, and IP addresses. Reports carry no sign-in credentials.",
            ),
            TelemetryDisclosureItem(
                title = "Credentials & Custom Names",
                detail = "Never includes keys, tokens, or command arguments. Custom Agent names are automatically grouped as generic.",
            ),
            TelemetryDisclosureItem(
                title = "Rotating Anonymous Identifier",
                detail = "Uses a random identifier that rotates automatically each month, preventing cross-month tracking or account linking.",
            ),
        ),
        appScopeFooter = "This switch applies only to this Android app and clears unsent data immediately when turned off. Manage each computer separately in its Device Settings.",
        deviceScopeFooter = "This switch applies only to this computer and is independent of your phone's setting. To lock it off on the computer, set AA_TELEMETRY=0 or DO_NOT_TRACK=1.",
        saveFailedFallback = "Couldn't save your Product Improvement setting. Please try again.",
    )

    fun forLocale(locale: Locale = Locale.CHINA): TelemetryStrings =
        if (locale.language.equals("en", ignoreCase = true)) en else zh
}

/**
 * Shared Liquid Glass toggle + two-part disclosure view for both App Settings and Device Settings.
 */
@Composable
fun TelemetryDisclosureCard(
    switchTitle: String,
    switchSubtitle: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    busy: Boolean = false,
    envDisabled: Boolean = false,
    statusNotice: String? = null,
    scopeFooter: String? = null,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // 1. Master toggle card (+ optional env-lock or offline notice)
        GroupedSection {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    UIKitText(
                        switchTitle,
                        font = UIKitFonts.body,
                        color = if (enabled || busy) c.label else c.secondaryLabel,
                    )
                    UIKitText(
                        switchSubtitle,
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (busy) {
                        UIKitSpinner(size = 14.dp, color = c.secondaryLabel)
                    }
                    GlassSwitch(
                        checked = checked,
                        enabled = enabled && !busy,
                        onChange = { next ->
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCheckedChange(next)
                        },
                    )
                }
            }

            val caption = when {
                envDisabled -> strings.envLockCaption
                !statusNotice.isNullOrBlank() -> statusNotice
                else -> null
            }
            if (caption != null) {
                UIKitHairline(indent = 18.dp)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UIKitSymbol(
                        "Info",
                        size = 15.dp,
                        tint = if (envDisabled) c.orange else c.secondaryLabel,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                    UIKitText(
                        caption,
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // 2. Collected section (✓)
        TelemetryDisclosureSection(
            heading = strings.collectedHeading,
            items = strings.collectedItems,
            symbol = "Check",
            accent = c.green,
            badgeBg = c.green.copy(alpha = 0.14f),
        )

        // 3. Never collected section (✕)
        TelemetryDisclosureSection(
            heading = strings.neverCollectedHeading,
            items = strings.neverCollectedItems,
            symbol = "X",
            accent = c.red,
            badgeBg = c.red.copy(alpha = 0.12f),
        )

        if (!scopeFooter.isNullOrBlank()) {
            UIKitText(
                scopeFooter,
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
        }
    }
}

@Composable
private fun TelemetryDisclosureSection(
    heading: String,
    items: List<TelemetryDisclosureItem>,
    symbol: String,
    accent: Color,
    badgeBg: Color,
) {
    val c = UIKit.colors
    GroupedSection(header = heading) {
        items.forEachIndexed { idx, item ->
            if (idx > 0) {
                UIKitHairline(indent = 52.dp)
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 13.dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    Modifier
                        .padding(top = 1.dp)
                        .size(22.dp)
                        .clip(CircleShape)
                        .background(badgeBg),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol(symbol, size = 12.dp, tint = accent)
                }
                Column(
                    Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    UIKitText(
                        item.title,
                        font = UIKitFonts.subheadline,
                        weight = 600,
                        color = c.label,
                    )
                    UIKitText(
                        item.detail,
                        font = UIKitFonts.footnote,
                        color = c.secondaryLabel,
                    )
                }
            }
        }
    }
}

/** Entry Point 2: Android App-level Product Improvement Program page inside `SettingsSheet`. */
@Composable
internal fun SettingsTelemetryPage(
    state: AppState,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
    ) {
        TelemetryDisclosureCard(
            switchTitle = strings.appSwitchTitle,
            switchSubtitle = strings.appSwitchSubtitle,
            checked = state.telemetry.enabled,
            enabled = true,
            onCheckedChange = { next -> state.telemetry.updateEnabled(next) },
            scopeFooter = strings.appScopeFooter,
            strings = strings,
        )
        Spacer(Modifier.height(20.dp))
    }
}

/** Entry Point 1: Owner Device-level Product Improvement Program section inside `DeviceSettingsSheet`. */
@Composable
internal fun OwnerTelemetrySection(
    state: AppState,
    deviceId: String,
    deviceOnline: Boolean,
    deviceAccessible: Boolean,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val scope = rememberCoroutineScope()
    var loading by remember(deviceId) { mutableStateOf(false) }
    var saving by remember(deviceId) { mutableStateOf(false) }

    val settings = state.deviceInfoById[deviceId]?.settings
    val envDisabled = settings?.telemetryEnvDisabled == true
    val effectiveChecked = if (envDisabled) false else (settings?.telemetryEnabled ?: true)
    val canControl = !envDisabled && (state.debugDemoActive || (deviceOnline && deviceAccessible))

    LaunchedEffect(deviceId, deviceOnline, deviceAccessible) {
        if (!state.debugDemoActive && deviceOnline && deviceAccessible) {
            loading = settings == null
            runCatching { state.refreshDeviceTelemetryInfo(deviceId) }
            loading = false
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
    ) {
        TelemetryDisclosureCard(
            switchTitle = strings.deviceSwitchTitle,
            switchSubtitle = strings.deviceSwitchSubtitle,
            checked = effectiveChecked,
            enabled = canControl && !loading,
            busy = loading || saving,
            envDisabled = envDisabled,
            statusNotice = if (!envDisabled && !canControl) strings.deviceOfflineCaption else null,
            onCheckedChange = { next ->
                if (saving || envDisabled) return@TelemetryDisclosureCard
                saving = true
                scope.launch {
                    try {
                        state.updateDeviceTelemetry(deviceId, next)
                    } catch (err: CancellationException) {
                        throw err
                    } catch (err: Throwable) {
                        state.showToast(
                            UiErrorFormatter.formatUserMessage(err, strings.saveFailedFallback),
                            "danger",
                        )
                    } finally {
                        saving = false
                    }
                }
            },
            scopeFooter = strings.deviceScopeFooter,
            strings = strings,
        )
        Spacer(Modifier.height(20.dp))
    }
}
