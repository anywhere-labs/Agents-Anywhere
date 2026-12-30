package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import dev.anywherelabs.uikit.GlassSwitch
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.continuousRect
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.Locale

data class TelemetryDisclosureItem(
    val title: String,
    val detail: String,
)

enum class TelemetryInfoScope {
    ANDROID_APP,
    COMPUTER_DEVICE,
}

data class TelemetryStrings(
    val sectionTitle: String,
    val appSwitchTitle: String,
    val appSwitchSubtitle: String,
    val deviceSwitchTitle: String,
    val deviceSwitchSubtitle: String,
    val learnMore: String,
    val gotIt: String,
    val dialogIntro: String,
    val statusEnabled: String,
    val statusDisabled: String,
    val statusEnvDisabled: String,
    val envLockCaption: String,
    val deviceOfflineCaption: String,
    val collectedHeading: String,
    val collectedItems: List<TelemetryDisclosureItem>,
    val deviceCollectedItems: List<TelemetryDisclosureItem>,
    val neverCollectedHeading: String,
    val neverCollectedItems: List<TelemetryDisclosureItem>,
    val handlingHeading: String,
    val handlingBody: String,
    val saveFailedFallback: String,
)

/**
 * Plain-language bilingual (`zh-CN` & `en`) copy for the Product Improvement Program.
 * Follows `.agents/skills/apple-ux-writing/SKILL.md`: calm, honest, jargon-free human language.
 */
object TelemetryCopy {
    val zh: TelemetryStrings = TelemetryStrings(
        sectionTitle = l10n("用户体验改进计划"),
        appSwitchTitle = l10n("用户体验改进计划"),
        appSwitchSubtitle = l10n("帮助改进此应用的稳定性与常用功能，可随时关闭。"),
        deviceSwitchTitle = l10n("用户体验改进计划"),
        deviceSwitchSubtitle = l10n("帮助改进这台电脑的连接稳定性与 Agent 兼容性，可随时关闭。"),
        learnMore = l10n("了解详情"),
        gotIt = l10n("知道了"),
        dialogIntro = l10n("开启后，应用会匿名告诉我们哪些功能常用、哪些地方容易卡顿或出错，帮助我们优先修问题、适配更多 Agent，并把常用体验做得更顺手。你可以随时关闭。"),
        statusEnabled = l10n("已开启"),
        statusDisabled = l10n("已关闭"),
        statusEnvDisabled = l10n("环境变量已禁用"),
        envLockCaption = l10n("这台电脑已通过环境变量关闭，无法在此修改。"),
        deviceOfflineCaption = l10n("设备当前离线，连接后可修改此设置。"),
        collectedHeading = l10n("会收集什么"),
        collectedItems = listOf(
            TelemetryDisclosureItem(
                title = l10n("版本与运行环境"),
                detail = l10n("应用版本、系统版本、设备类型，以及 Android 系统内置浏览器的大版本（用于排查页面显示和滚动兼容问题）。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("内置 Agent 使用情况"),
                detail = l10n("安装了哪些内置 Agent、启动和使用的次数，以及当前使用的连接方式。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("常用功能频次"),
                detail = l10n("终端、文件浏览、端口预览、推送通知等常用功能的打开次数。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("稳定性与出错类型"),
                detail = l10n("连接大致耗时区间，以及连接或界面出错时的粗略分类。"),
            ),
        ),
        deviceCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = l10n("版本与运行环境"),
                detail = l10n("应用版本、操作系统类型和版本、设备类型以及所处发布通道。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("内置 Agent 使用情况"),
                detail = l10n("这台电脑上安装了哪些内置 Agent、启动和使用的次数，以及当前使用的连接方式。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("常用功能频次"),
                detail = l10n("终端、文件浏览、端口预览、回退、推送通知等常用功能的打开次数。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("稳定性与出错类型"),
                detail = l10n("连接大致耗时区间，以及安装、更新、启动或界面出错时的粗略分类。"),
            ),
        ),
        neverCollectedHeading = l10n("不会收集什么"),
        neverCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = l10n("对话与代码内容"),
                detail = l10n("绝不读取或发送你的提问、回复、对话标题、源代码、文件内容或终端输出。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("路径与个人身份"),
                detail = l10n("不收集文件夹路径、仓库名、电脑名称、账号邮箱、登录状态或网络地址。"),
            ),
            TelemetryDisclosureItem(
                title = l10n("密钥与自定义信息"),
                detail = l10n("不收集模型密钥、令牌或命令行参数；自定义 Agent 统一只记为「自定义」。"),
            ),
        ),
        handlingHeading = l10n("数据如何处理"),
        handlingBody = l10n("所有信息都会先在本地去掉敏感内容，再通过每月自动更换的随机匿名编号发送，不带你的登录账号，无法关联到你本人，也无法跨月追踪设备。我们只汇总统计整体趋势；关闭开关后会立刻停止发送并清空本地未发出的缓存。"),
        saveFailedFallback = l10n("保存用户体验改进计划设置失败，请稍后重试。"),
    )

    val en: TelemetryStrings = TelemetryStrings(
        sectionTitle = "Product Improvement",
        appSwitchTitle = "Product Improvement",
        appSwitchSubtitle = "Helps improve app stability and core features. Turn off anytime.",
        deviceSwitchTitle = "Product Improvement",
        deviceSwitchSubtitle = "Helps improve connection stability and Agent compatibility on this computer. Turn off anytime.",
        learnMore = "Learn more",
        gotIt = "Got It",
        dialogIntro = "When turned on, anonymous counts and stability signals help us see which features matter most, fix bugs faster, and improve Agent compatibility. You can turn it off anytime.",
        statusEnabled = "On",
        statusDisabled = "Off",
        statusEnvDisabled = "Locked by Env",
        envLockCaption = "Turned off via environment variable on this computer.",
        deviceOfflineCaption = "This computer is offline. Connect to change this setting.",
        collectedHeading = "What's Collected",
        collectedItems = listOf(
            TelemetryDisclosureItem(
                title = "App & System Environment",
                detail = "App version, OS version, device type, and major Android system browser engine version to troubleshoot display and scrolling issues.",
            ),
            TelemetryDisclosureItem(
                title = "Built-in Agent Usage",
                detail = "Which built-in Agents are installed or used, launch and session counts, and connection type.",
            ),
            TelemetryDisclosureItem(
                title = "Core Feature Counts",
                detail = "How often features like Terminal, Files, Port Previews, and Notifications are opened.",
            ),
            TelemetryDisclosureItem(
                title = "Stability & Error Types",
                detail = "Coarse connection latency ranges and general categories when a connection or screen fails.",
            ),
        ),
        deviceCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = "App & System Environment",
                detail = "App version, operating system, device type, and release channel.",
            ),
            TelemetryDisclosureItem(
                title = "Built-in Agent Usage",
                detail = "Which built-in Agents are installed or used on this computer, launch and session counts, and connection type.",
            ),
            TelemetryDisclosureItem(
                title = "Core Feature Counts",
                detail = "How often features like Terminal, Files, Port Previews, Rewind, and Notifications are opened.",
            ),
            TelemetryDisclosureItem(
                title = "Stability & Error Types",
                detail = "Coarse connection latency ranges and general categories when an install, update, launch, or screen fails.",
            ),
        ),
        neverCollectedHeading = "What's Never Collected",
        neverCollectedItems = listOf(
            TelemetryDisclosureItem(
                title = "Conversations & Code",
                detail = "Never reads or sends your prompts, replies, conversation titles, source code, files, or terminal output.",
            ),
            TelemetryDisclosureItem(
                title = "Paths & Personal Identity",
                detail = "Never collects folder paths, repository names, computer names, emails, sign-in credentials, or IP addresses.",
            ),
            TelemetryDisclosureItem(
                title = "Keys & Custom Details",
                detail = "Never collects model keys, tokens, or command arguments; custom Agents are recorded only as \"Custom\".",
            ),
        ),
        handlingHeading = "How Data Is Handled",
        handlingBody = "Sensitive details are stripped locally before anything leaves your device. Reports use a random anonymous ID that rotates every month, carry no sign-in credentials, and can't be linked to your account or tracked across months. We only look at overall trends; turning the switch off stops reporting immediately and clears unsent local data.",
        saveFailedFallback = "Couldn't save your Product Improvement setting. Please try again.",
    )

    fun forLocale(locale: Locale = Locale.CHINA): TelemetryStrings =
        if (locale.language.equals("en", ignoreCase = true)) en else zh
}

/**
 * Plain-language modal dialog explaining what Product Improvement is, what's collected,
 * what's never collected, and how data is handled.
 */
@Composable
fun TelemetryInfoDialog(
    onDismiss: () -> Unit,
    scope: TelemetryInfoScope = TelemetryInfoScope.ANDROID_APP,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val c = UIKit.colors
    val collected = if (scope == TelemetryInfoScope.COMPUTER_DEVICE) {
        strings.deviceCollectedItems
    } else {
        strings.collectedItems
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .clip(continuousRect(24.dp))
                .background(c.sheetBackgroundOpaque)
                .padding(horizontal = 20.dp, vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            UIKitText(
                strings.sectionTitle,
                font = UIKitFonts.headline,
                weight = 600,
                color = c.label,
            )

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                UIKitText(
                    strings.dialogIntro,
                    font = UIKitFonts.footnote,
                    color = c.secondaryLabel,
                )

                TelemetryInfoGroup(
                    heading = strings.collectedHeading,
                    items = collected,
                    symbol = "Check",
                    tint = c.green,
                )

                UIKitHairline()

                TelemetryInfoGroup(
                    heading = strings.neverCollectedHeading,
                    items = strings.neverCollectedItems,
                    symbol = "Minus",
                    tint = c.secondaryLabel,
                )

                UIKitHairline()

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    UIKitText(
                        strings.handlingHeading,
                        font = UIKitFonts.subheadline,
                        weight = 600,
                        color = c.label,
                    )
                    UIKitText(
                        strings.handlingBody,
                        font = UIKitFonts.footnote,
                        color = c.secondaryLabel,
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                Box(
                    modifier = Modifier
                        .clip(continuousRect(12.dp))
                        .background(c.label)
                        .clickable(onClick = onDismiss)
                        .padding(horizontal = 18.dp, vertical = 9.dp),
                ) {
                    UIKitText(
                        strings.gotIt,
                        font = UIKitFonts.subheadline,
                        weight = 600,
                        color = c.sheetBackgroundOpaque,
                    )
                }
            }
        }
    }
}

@Composable
private fun TelemetryInfoGroup(
    heading: String,
    items: List<TelemetryDisclosureItem>,
    symbol: String,
    tint: Color,
) {
    val c = UIKit.colors
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        UIKitText(
            heading,
            font = UIKitFonts.subheadline,
            weight = 600,
            color = c.label,
        )
        items.forEach { item ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                UIKitSymbol(
                    symbol,
                    size = 13.dp,
                    tint = tint,
                    modifier = Modifier.padding(top = 3.dp),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    UIKitText(
                        item.title,
                        font = UIKitFonts.footnote,
                        weight = 600,
                        color = c.label,
                    )
                    UIKitText(
                        item.detail,
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                    )
                }
            }
        }
    }
}

/**
 * Single clean toggle row with a subtle inline `了解详情` / `Learn more` link that opens
 * `TelemetryInfoDialog`. Used directly inside Settings and Device Settings.
 */
@Composable
fun TelemetryCompactSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    infoScope: TelemetryInfoScope,
    modifier: Modifier = Modifier,
    busy: Boolean = false,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    var showInfo by remember { mutableStateOf(false) }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            UIKitText(
                title,
                font = UIKitFonts.body,
                color = if (enabled || busy) c.label else c.secondaryLabel,
            )
            UIKitText(
                subtitle,
                font = UIKitFonts.caption,
                color = c.secondaryLabel,
            )
            UIKitText(
                "${strings.learnMore} ›",
                font = UIKitFonts.caption,
                weight = 500,
                color = c.label,
                modifier = Modifier
                    .padding(top = 2.dp)
                    .clickable { showInfo = true },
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

    if (showInfo) {
        TelemetryInfoDialog(
            onDismiss = { showInfo = false },
            scope = infoScope,
            strings = strings,
        )
    }
}

/** Inline single-row Product Improvement toggle inside Android App Settings (`此应用`). */
@Composable
internal fun SettingsTelemetryInlineRow(
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val assembly = LocalAppShell.current
    TelemetryCompactSwitchRow(
        title = strings.appSwitchTitle,
        subtitle = strings.appSwitchSubtitle,
        checked = assembly.telemetry.enabled,
        enabled = true,
        onCheckedChange = { next -> assembly.telemetry.updateEnabled(next) },
        infoScope = TelemetryInfoScope.ANDROID_APP,
        strings = strings,
    )
}

/** Deep-link target page for `SettingsPage.Telemetry`. */
@Composable
internal fun SettingsTelemetryPage(
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
    ) {
        GroupedSection {
            SettingsTelemetryInlineRow(strings = strings)
        }
        Spacer(Modifier.height(20.dp))
    }
}

/** Inline single-row Product Improvement card inside Owner Device Settings. */
@Composable
internal fun OwnerTelemetryInlineCard(
    deviceId: String,
    deviceOnline: Boolean,
    deviceAccessible: Boolean,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    val workspace = LocalWorkspaceStore.current
    val navigation = LocalNavigationStore.current
    val scope = rememberCoroutineScope()
    var loading by remember(deviceId) { mutableStateOf(false) }
    var saving by remember(deviceId) { mutableStateOf(false) }

    val settings = workspace.deviceInfoById[deviceId]?.settings
    val envDisabled = settings?.telemetryEnvDisabled == true
    val effectiveChecked = if (envDisabled) false else (settings?.telemetryEnabled ?: true)
    val canControl = !envDisabled && (workspace.debugDemoActive || (deviceOnline && deviceAccessible))

    LaunchedEffect(deviceId, deviceOnline, deviceAccessible) {
        if (!workspace.debugDemoActive && deviceOnline && deviceAccessible) {
            loading = settings == null
            runCatching { workspace.refreshDeviceTelemetryInfo(deviceId) }
            loading = false
        }
    }

    val subtitle = when {
        envDisabled -> strings.envLockCaption
        !canControl -> strings.deviceOfflineCaption
        else -> strings.deviceSwitchSubtitle
    }

    GroupedSection {
        TelemetryCompactSwitchRow(
            title = strings.deviceSwitchTitle,
            subtitle = subtitle,
            checked = effectiveChecked,
            enabled = canControl && !loading,
            busy = loading || saving,
            infoScope = TelemetryInfoScope.COMPUTER_DEVICE,
            onCheckedChange = { next ->
                if (saving || envDisabled) return@TelemetryCompactSwitchRow
                saving = true
                scope.launch {
                    try {
                        workspace.updateDeviceTelemetry(deviceId, next)
                    } catch (err: CancellationException) {
                        throw err
                    } catch (err: Throwable) {
                        navigation.showToast(
                            UiErrorFormatter.formatUserMessage(err, strings.saveFailedFallback),
                            "danger",
                        )
                    } finally {
                        saving = false
                    }
                }
            },
            strings = strings,
        )
    }
}

/** Deep-link section target inside `DeviceSettingsSheet`. */
@Composable
internal fun OwnerTelemetrySection(
    deviceId: String,
    deviceOnline: Boolean,
    deviceAccessible: Boolean,
    strings: TelemetryStrings = TelemetryCopy.zh,
) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
    ) {
        OwnerTelemetryInlineCard(
            deviceId = deviceId,
            deviceOnline = deviceOnline,
            deviceAccessible = deviceAccessible,
            strings = strings,
        )
        Spacer(Modifier.height(20.dp))
    }
}
