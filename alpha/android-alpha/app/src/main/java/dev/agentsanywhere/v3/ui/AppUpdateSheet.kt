package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassBadgePill
import dev.anywherelabs.uikit.GlassProgressBar
import dev.agentsanywhere.v3.design.resolveUiFontFamily
import dev.anywherelabs.uikit.style
import dev.agentsanywhere.v3.platform.AppUpdateManager
import dev.agentsanywhere.v3.platform.SystemBrowserLauncher
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val RESIDUAL_HTML_TAG_REGEX = Regex("""<[^>]+>""")
private val RELEASE_DATE_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd", Locale.CHINA)
private val NOTES_BODY_FONT = UIKitFont(size = 14f, lineHeight = 21f, weight = 400)

/**
 * Native Liquid Glass software update sheet (`ModalSheet`):
 * - Displays version transition (`v当前 → v最新`) and channel badges (`预览版` / `商店渠道`),
 * - Renders sanitized Markdown release notes (`### ` headings, `• ` bullets, `**加粗**`, `` `行内代码` ``) with zero raw HTML,
 * - Shows smooth tabular-numeral download progress, speed & byte counters,
 * - Guides users through Android's "Install unknown apps" permission when needed,
 * - Provides clear verb-driven actions (`立即下载` / `停止下载` / `立即安装更新` / `前往{商店名}更新` / `暂不更新` / `忽略此版本`).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AppUpdateSheet(
    visible: Boolean,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val update = assembly.appUpdateCoordinator.appUpdateState
    val onDismiss = {
        navigation.updateSheetOpen = false
    }

    ModalSheet(
        visible = visible,
        onDismiss = onDismiss,
        allowsLarge = true,
        initialLarge = true,
    ) {
        val c = UIKit.colors
        val dark = LocalDark.current
        val context = LocalContext.current
        val haptics = LocalHapticFeedback.current
        val lifecycleOwner = LocalLifecycleOwner.current
        var canInstallPackages by remember(visible) {
            mutableStateOf(AppUpdateManager.canRequestPackageInstalls(context))
        }

        DisposableEffect(lifecycleOwner, context, visible) {
            val observer = LifecycleEventObserver { _, event ->
                if (event == Lifecycle.Event.ON_RESUME) {
                    canInstallPackages = AppUpdateManager.canRequestPackageInstalls(context)
                }
            }
            lifecycleOwner.lifecycle.addObserver(observer)
            onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
        }

        val currentClean = update.currentVersion.trim().removePrefix("v").removePrefix("V")
        val latestClean = update.latestVersion?.trim()?.removePrefix("v")?.removePrefix("V")
        val isPrerelease = !latestClean.isNullOrBlank() && AppUpdateVersion.isPrerelease(latestClean)
        val isStoreChannel = update.channel == InstallChannel.APP_STORE
        val storeLabel = update.storeDisplayName?.trim()?.takeIf { it.isNotEmpty() }
        val formattedDate = remember(update.releaseDate) { formatReleaseDate(update.releaseDate) }

        val showProgressCard = update.status == AppUpdateStatus.DOWNLOADING ||
            update.status == AppUpdateStatus.VERIFYING ||
            update.status == AppUpdateStatus.INSTALLING
        val showPermissionBanner = update.supportsInAppApkUpdate &&
            (update.awaitingInstallPermission || (update.status == AppUpdateStatus.READY && !canInstallPackages))

        SheetHeader(title = l10n("软件更新"), onLeading = onDismiss)

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 1. Hero status & version transition card
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(horizontal = 20.dp, vertical = 20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                UpdateStatusBadge(update = update)

                UIKitText(
                    text = resolveSheetHeroTitle(update),
                    font = UIKitFonts.title3,
                    weight = 600,
                    color = c.label,
                    align = TextAlign.Center,
                )

                UIKitText(
                    text = resolveSheetHeroSubtitle(update),
                    font = UIKitFonts.subheadline,
                    color = c.secondaryLabel,
                    align = TextAlign.Center,
                )

                // Version transition pill: `v当前 → v最新`
                Row(
                    Modifier
                        .padding(top = 2.dp)
                        .clip(ContinuousCapsule)
                        .background(c.groupedFill)
                        .padding(horizontal = 14.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UIKitText(
                        text = "v$currentClean",
                        font = UIKitFonts.footnote,
                        weight = 500,
                        color = c.secondaryLabel,
                        tabularNums = true,
                    )
                    if (!latestClean.isNullOrBlank()) {
                        UIKitSymbol("ArrowRight", size = 13.dp, tint = c.tertiaryLabel)
                        UIKitText(
                            text = "v$latestClean",
                            font = UIKitFonts.footnote,
                            weight = 600,
                            color = c.label,
                            tabularNums = true,
                        )
                    }
                }

                // Channel & prerelease tags (`预览版` / `商店渠道`) + optional release date
                if (isPrerelease || isStoreChannel || formattedDate != null) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (isPrerelease) {
                            GlassBadgePill(
                                text = l10n("预览版"),
                                textColor = c.label,
                                backgroundColor = c.groupedFill,
                            )
                        }
                        if (isStoreChannel) {
                            GlassBadgePill(
                                text = if (storeLabel != null) l10n("商店渠道 · {0}", storeLabel) else l10n("商店渠道"),
                                textColor = c.secondaryLabel,
                                backgroundColor = c.groupedFill,
                            )
                        }
                        if (formattedDate != null) {
                            GlassBadgePill(
                                text = formattedDate,
                                textColor = c.secondaryLabel,
                                backgroundColor = c.groupedFill,
                                tabularNums = true,
                            )
                        }
                    }
                }
            }

            // 2. Download / verification progress card (tabular numerals)
            if (showProgressCard) {
                UpdateDownloadProgressCard(update = update)
            }

            // 3. Unknown app sources permission guidance banner
            if (showPermissionBanner) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(18.dp))
                        .background(c.orange.copy(alpha = if (dark) 0.15f else 0.11f))
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UIKitSymbol(
                        "ShieldCheck",
                        size = 18.dp,
                        tint = c.orange,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        UIKitText(
                            text = l10n("需要允许安装应用更新"),
                            font = UIKitFonts.subheadline,
                            weight = 600,
                            color = c.label,
                        )
                        UIKitText(
                            text = if (update.awaitingInstallPermission) {
                                l10n("在系统设置中开启「允许来自此来源的应用」后，返回此处即可自动继续安装。")
                            } else {
                                l10n("首次应用内更新前，需在系统设置中允许此应用安装更新包。")
                            },
                            font = UIKitFonts.footnote,
                            color = c.secondaryLabel,
                        )
                        UIKitText(
                            text = l10n("打开系统安装权限设置"),
                            font = UIKitFonts.footnote,
                            weight = 600,
                            color = c.orange,
                            modifier = Modifier
                                .padding(top = 2.dp)
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.installAppUpdate(context)
                                },
                        )
                    }
                }
            }

            // 4. Error banner
            val cleanError = update.errorMessage?.let(::stripAnyResidualHtml)?.takeIf { it.isNotEmpty() }
            if (cleanError != null) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(18.dp))
                        .background(c.red.copy(alpha = if (dark) 0.16f else 0.10f))
                        .padding(horizontal = 16.dp, vertical = 13.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    UIKitSymbol(
                        "CircleAlert",
                        size = 17.dp,
                        tint = c.red,
                        modifier = Modifier.padding(top = 1.dp),
                    )
                    UIKitText(
                        text = cleanError,
                        font = UIKitFonts.footnote,
                        color = c.red,
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            // 5. Formatted Markdown release notes card
            if (!latestClean.isNullOrBlank() || !update.releaseNotes.isNullOrBlank()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        UIKitText(
                            text = l10n("更新内容"),
                            font = UIKitFonts.subheadline,
                            weight = 500,
                            color = c.secondaryLabel,
                        )
                        val releaseUrl = update.releasePageUrl?.takeIf { it.isNotBlank() }
                        if (releaseUrl != null) {
                            Row(
                                Modifier.pressable(Press.Dim) {
                                    if (!SystemBrowserLauncher.open(context, releaseUrl)) {
                                        assembly.bridgeCoordinator.copyToClipboard(releaseUrl)
                                        navigation.showToast(l10n("已复制版本发布页链接"))
                                    }
                                },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                UIKitText(l10n("发布页面"), font = UIKitFonts.caption, color = c.secondaryLabel)
                                UIKitSymbol("ArrowUpRight", size = 12.dp, tint = c.tertiaryLabel)
                            }
                        }
                    }

                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(horizontal = 18.dp, vertical = 16.dp),
                    ) {
                        FormattedReleaseNotes(rawNotes = update.releaseNotes)
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
        }

        // Pinned action dock at sheet bottom
        UIKitHairline()
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when {
                !update.supportsInAppApkUpdate -> {
                    val storeActionLabel = formatStoreUpdateActionLabel(update.storeDisplayName)
                    GlassButton(
                        title = storeActionLabel,
                        symbol = "ArrowUpRight",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.openStoreUpdatePage(context)
                        },
                    )
                }

                update.status == AppUpdateStatus.READY -> {
                    GlassButton(
                        title = l10n("立即安装更新"),
                        symbol = "RotateCcw",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.installAppUpdate(context)
                        },
                    )
                }

                update.status == AppUpdateStatus.INSTALLING -> {
                    GlassButton(
                        title = l10n("正在打开安装程序…"),
                        prominent = true,
                        loading = true,
                        enabled = false,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {},
                    )
                }

                update.status == AppUpdateStatus.VERIFYING -> {
                    GlassButton(
                        title = l10n("正在校验安装包…"),
                        prominent = true,
                        loading = true,
                        enabled = false,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {},
                    )
                }

                update.status == AppUpdateStatus.DOWNLOADING -> {
                    GlassButton(
                        title = l10n("停止下载"),
                        symbol = "X",
                        prominent = false,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.cancelAppUpdateDownload()
                        },
                    )
                }

                update.status == AppUpdateStatus.PACKAGE_UNAVAILABLE -> {
                    val releaseUrl = update.releasePageUrl?.takeIf { it.isNotBlank() }
                        ?: GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL
                    GlassButton(
                        title = l10n("前往发布页面"),
                        symbol = "ArrowUpRight",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            if (!SystemBrowserLauncher.open(context, releaseUrl)) {
                                assembly.bridgeCoordinator.copyToClipboard(releaseUrl)
                                navigation.showToast(l10n("未找到可用浏览器，已复制版本发布页链接"))
                            }
                        },
                    )
                }

                !latestClean.isNullOrBlank() && update.hasVerifiedDirectApk -> {
                    GlassButton(
                        title = l10n("立即下载"),
                        symbol = "ArrowDownToLine",
                        prominent = true,
                        enabled = !update.isBusy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.downloadAppUpdate()
                        },
                    )
                }

                else -> {
                    GlassButton(
                        title = if (update.status == AppUpdateStatus.CHECKING) l10n("正在检查更新…") else l10n("检查更新"),
                        symbol = if (update.status == AppUpdateStatus.CHECKING) null else "RefreshCw",
                        prominent = true,
                        loading = update.status == AppUpdateStatus.CHECKING,
                        enabled = !update.isBusy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.checkForAppUpdates(manual = true)
                        },
                    )
                }
            }

            // Secondary `暂不更新` + optional `忽略此版本`
            val showIgnore = shouldShowIgnoreUpdateAction(update)

            if (showIgnore) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    GlassButton(
                        title = l10n("忽略此版本"),
                        enabled = !update.isBusy,
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.ignoreAppUpdate()
                        },
                    )
                    GlassButton(
                        title = l10n("暂不更新"),
                        enabled = update.status != AppUpdateStatus.INSTALLING,
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = onDismiss,
                    )
                }
            } else if (update.status == AppUpdateStatus.PACKAGE_UNAVAILABLE) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    GlassButton(
                        title = l10n("重新检查"),
                        symbol = "RefreshCw",
                        enabled = !update.isBusy,
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            assembly.appUpdateCoordinator.checkForAppUpdates(manual = true)
                        },
                    )
                    GlassButton(
                        title = l10n("关闭"),
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = onDismiss,
                    )
                }
            } else {
                val hasPendingUpdate = !latestClean.isNullOrBlank() &&
                    update.status in setOf(
                        AppUpdateStatus.AVAILABLE,
                        AppUpdateStatus.DOWNLOADING,
                        AppUpdateStatus.VERIFYING,
                        AppUpdateStatus.READY,
                        AppUpdateStatus.INSTALLING,
                    )
                GlassButton(
                    title = if (hasPendingUpdate) l10n("暂不更新") else l10n("关闭"),
                    enabled = update.status != AppUpdateStatus.INSTALLING,
                    height = 44.dp,
                    font = UIKitFonts.subheadline,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onDismiss,
                )
            }
        }
    }
}

@Composable
private fun UpdateStatusBadge(update: AppUpdateState) {
    val c = UIKit.colors
    val (bgColor, iconName, iconTint) = when {
        update.status == AppUpdateStatus.READY -> Triple(c.green.copy(alpha = 0.16f), "RotateCcw", c.green)
        update.status == AppUpdateStatus.ERROR -> Triple(c.orange.copy(alpha = 0.16f), "CircleAlert", c.orange)
        update.status == AppUpdateStatus.PACKAGE_UNAVAILABLE -> Triple(c.groupedFill, "ArrowUpRight", c.label)
        !update.supportsInAppApkUpdate -> Triple(c.groupedFill, "ArrowUpRight", c.label)
        else -> Triple(c.groupedFill, "ArrowDownToLine", c.label)
    }

    Box(
        Modifier
            .size(52.dp)
            .clip(CircleShape)
            .background(bgColor),
        contentAlignment = Alignment.Center,
    ) {
        if (update.isBusy) {
            UIKitSpinner(size = 22.dp, color = c.label)
        } else {
            UIKitSymbol(iconName, size = 23.dp, tint = iconTint)
        }
    }
}

@Composable
internal fun UpdateDownloadProgressCard(
    update: AppUpdateState,
    compact: Boolean = false,
) {
    val c = UIKit.colors
    val targetFraction = when (update.status) {
        AppUpdateStatus.VERIFYING, AppUpdateStatus.INSTALLING, AppUpdateStatus.READY -> 1f
        else -> update.progressFraction ?: 0.06f
    }
    val animatedFraction by animateFloatAsState(
        targetValue = targetFraction.coerceIn(0.03f, 1f),
        animationSpec = iosSpring(0.28f, 0.96f),
        label = "apkDownloadProgress",
    )

    val leftSummary = when (update.status) {
        AppUpdateStatus.VERIFYING -> l10n("正在核对完整性与应用签名…")
        AppUpdateStatus.INSTALLING -> l10n("正在打开系统安装程序…")
        else -> {
            val total = update.totalBytes
            if (total != null && total > 0L) {
                "${formatFileSize(update.downloadedBytes)} / ${formatFileSize(total)}"
            } else if (update.downloadedBytes > 0L) {
                l10n("已下载 {0}", formatFileSize(update.downloadedBytes))
            } else {
                l10n("正在连接下载服务…")
            }
        }
    }

    val rightSummary = when (update.status) {
        AppUpdateStatus.VERIFYING, AppUpdateStatus.INSTALLING -> "100%"
        else -> {
            val speedText = update.bytesPerSecond?.takeIf { it > 0L }?.let { "${formatFileSize(it)}/s" }
            val pctText = update.progressPercent?.let { "$it%" }
            listOfNotNull(speedText, pctText).joinToString(" · ")
        }
    }

    Column(
        modifier = if (compact) {
            Modifier.fillMaxWidth()
        } else {
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(18.dp))
                .background(c.sheetCard)
                .padding(horizontal = 18.dp, vertical = 14.dp)
        },
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        GlassProgressBar(
            progress = animatedFraction,
            indicatorColor = if (update.status == AppUpdateStatus.READY) c.green else c.label,
        )
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            UIKitText(
                text = leftSummary,
                font = UIKitFonts.caption,
                color = c.secondaryLabel,
                tabularNums = true,
                maxLines = 1,
            )
            if (rightSummary.isNotEmpty()) {
                UIKitText(
                    text = rightSummary,
                    font = UIKitFonts.caption,
                    weight = 500,
                    color = c.label,
                    tabularNums = true,
                    maxLines = 1,
                )
            }
        }
    }
}

private sealed interface ReleaseNoteBlock {
    data class Heading(val text: String) : ReleaseNoteBlock
    data class Bullet(val text: String) : ReleaseNoteBlock
    data class Paragraph(val text: String) : ReleaseNoteBlock
}

@Composable
private fun FormattedReleaseNotes(rawNotes: String?) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val blocks = remember(rawNotes) { parseReleaseNoteBlocks(rawNotes) }

    if (blocks.isEmpty()) {
        UIKitText(
            text = l10n("包含稳定性改进与细节优化。"),
            font = UIKitFonts.subheadline,
            color = c.secondaryLabel,
        )
        return
    }

    val codeBg = if (dark) Color.White.copy(alpha = 0.11f) else Color.Black.copy(alpha = 0.06f)
    val bodyColor = c.label.copy(alpha = if (dark) 0.88f else 0.86f)

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        blocks.forEachIndexed { index, block ->
            when (block) {
                is ReleaseNoteBlock.Heading -> {
                    val annotated = remember(block.text, c.label, codeBg) {
                        parseInlineMarkdown(
                            text = block.text,
                            baseColor = c.label,
                            boldColor = c.label,
                            codeBg = codeBg,
                            codeFg = c.label,
                            baseWeight = 600,
                        )
                    }
                    BasicText(
                        text = annotated,
                        style = UIKitFonts.subheadline.style(weight = 600, color = c.label),
                        modifier = Modifier.padding(top = if (index > 0) 6.dp else 0.dp),
                    )
                }

                is ReleaseNoteBlock.Bullet -> {
                    val annotated = remember(block.text, bodyColor, c.label, codeBg) {
                        parseInlineMarkdown(
                            text = block.text,
                            baseColor = bodyColor,
                            boldColor = c.label,
                            codeBg = codeBg,
                            codeFg = c.label,
                            baseWeight = 400,
                        )
                    }
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.Top,
                    ) {
                        UIKitText(
                            text = "•",
                            font = NOTES_BODY_FONT,
                            weight = 600,
                            color = c.secondaryLabel,
                            modifier = Modifier.width(16.dp),
                        )
                        BasicText(
                            text = annotated,
                            style = NOTES_BODY_FONT.style(color = bodyColor),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                is ReleaseNoteBlock.Paragraph -> {
                    val annotated = remember(block.text, bodyColor, c.label, codeBg) {
                        parseInlineMarkdown(
                            text = block.text,
                            baseColor = bodyColor,
                            boldColor = c.label,
                            codeBg = codeBg,
                            codeFg = c.label,
                            baseWeight = 400,
                        )
                    }
                    BasicText(
                        text = annotated,
                        style = NOTES_BODY_FONT.style(color = bodyColor),
                    )
                }
            }
        }
    }
}

private fun parseReleaseNoteBlocks(rawNotes: String?): List<ReleaseNoteBlock> {
    if (rawNotes.isNullOrBlank()) return emptyList()
    // Defense-in-depth: guarantee zero raw HTML tags ever reach the UI even if an upstream caller passes unsanitized input.
    val sanitized = if (rawNotes.contains('<') && rawNotes.contains('>')) {
        GitHubReleaseFeed.htmlToReadableMarkdown(rawNotes) ?: stripAnyResidualHtml(rawNotes)
    } else {
        stripAnyResidualHtml(rawNotes)
    }
    if (sanitized.isBlank()) return emptyList()

    val result = ArrayList<ReleaseNoteBlock>()
    for (rawLine in sanitized.lineSequence()) {
        val line = stripAnyResidualHtml(rawLine).trim()
        if (line.isEmpty()) continue
        when {
            line.startsWith("### ") -> line.removePrefix("### ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Heading(it)) }
            line.startsWith("## ") -> line.removePrefix("## ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Heading(it)) }
            line.startsWith("# ") -> line.removePrefix("# ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Heading(it)) }
            line.startsWith("• ") -> line.removePrefix("• ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Bullet(it)) }
            line.startsWith("- ") -> line.removePrefix("- ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Bullet(it)) }
            line.startsWith("* ") -> line.removePrefix("* ").trim().takeIf { it.isNotEmpty() }
                ?.let { result.add(ReleaseNoteBlock.Bullet(it)) }
            else -> result.add(ReleaseNoteBlock.Paragraph(line))
        }
    }
    return result
}

private fun parseInlineMarkdown(
    text: String,
    baseColor: Color,
    boldColor: Color,
    codeBg: Color,
    codeFg: Color,
    baseWeight: Int,
): AnnotatedString = buildAnnotatedString {
    val boldFamily = resolveUiFontFamily(600)
    val baseFamily = resolveUiFontFamily(baseWeight)
    var i = 0
    val len = text.length
    val plainBuf = StringBuilder()

    fun flushPlain() {
        if (plainBuf.isNotEmpty()) {
            withStyle(SpanStyle(fontFamily = baseFamily, fontWeight = FontWeight(baseWeight), color = baseColor)) {
                append(plainBuf.toString())
            }
            plainBuf.setLength(0)
        }
    }

    while (i < len) {
        if (text[i] == '`') {
            val closeIdx = text.indexOf('`', i + 1)
            if (closeIdx > i + 1) {
                flushPlain()
                val codeContent = text.substring(i + 1, closeIdx)
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight(500),
                        color = codeFg,
                        background = codeBg,
                    ),
                ) {
                    append("\u00A0$codeContent\u00A0")
                }
                i = closeIdx + 1
                continue
            }
        }
        if (i + 1 < len && text[i] == '*' && text[i + 1] == '*') {
            val closeIdx = text.indexOf("**", i + 2)
            if (closeIdx > i + 2) {
                flushPlain()
                val boldContent = text.substring(i + 2, closeIdx)
                withStyle(
                    SpanStyle(
                        fontFamily = boldFamily,
                        fontWeight = FontWeight(600),
                        color = boldColor,
                    ),
                ) {
                    append(boldContent)
                }
                i = closeIdx + 2
                continue
            }
        }
        plainBuf.append(text[i])
        i += 1
    }
    flushPlain()
}

private fun stripAnyResidualHtml(input: String): String =
    RESIDUAL_HTML_TAG_REGEX.replace(input, "").trim()

private fun formatReleaseDate(iso: String?): String? {
    if (iso.isNullOrBlank()) return null
    return runCatching {
        Instant.parse(iso.trim()).atZone(ZoneId.systemDefault()).format(RELEASE_DATE_FMT)
    }.getOrElse {
        iso.trim().take(10).takeIf { it.length == 10 && it[4] == '-' }
    }
}

internal fun resolveSheetHeroTitle(update: AppUpdateState): String = when (update.status) {
    AppUpdateStatus.READY -> l10n("新版本已准备就绪")
    AppUpdateStatus.VERIFYING -> l10n("正在校验安装包")
    AppUpdateStatus.INSTALLING -> l10n("正在打开安装程序")
    AppUpdateStatus.DOWNLOADING -> l10n("正在下载新版本")
    AppUpdateStatus.AVAILABLE -> l10n("发现新版本")
    AppUpdateStatus.PACKAGE_UNAVAILABLE -> l10n("安装包暂不可用")
    AppUpdateStatus.CHECKING -> l10n("正在检查更新")
    AppUpdateStatus.ERROR -> if (!update.latestVersion.isNullOrBlank()) l10n("更新下载未完成") else l10n("无法检查更新")
    AppUpdateStatus.UP_TO_DATE, AppUpdateStatus.IDLE -> l10n("当前已是最新版本")
}

internal fun resolveSheetHeroSubtitle(update: AppUpdateState): String = when (update.status) {
    AppUpdateStatus.READY ->
        l10n("安装包已通过完整性与签名校验，安装后不会影响已有账号与设置。")
    AppUpdateStatus.VERIFYING ->
        l10n("正在核对安装包完整性与应用签名，请稍候。")
    AppUpdateStatus.INSTALLING ->
        l10n("请在系统安装界面确认覆盖安装。")
    AppUpdateStatus.DOWNLOADING ->
        l10n("下载将在后台继续，你可以先返回继续使用工作台。")
    AppUpdateStatus.AVAILABLE ->
        if (update.supportsInAppApkUpdate) {
            l10n("新版本已发布，下载完成后将自动核验安装包签名。")
        } else {
            val storeName = update.storeDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: l10n("应用商店")
            val lead = if (storeName.first().code < 128 && storeName.first().isLetterOrDigit()) " " else ""
            val trail = if (storeName.last().code < 128 && storeName.last().isLetterOrDigit()) " " else ""
            l10n("此应用通过{0}{1}{2}安装，请前往商店获取最新更新。", lead, storeName, trail)
        }
    AppUpdateStatus.PACKAGE_UNAVAILABLE ->
        l10n("已发现新版本，但当前安装包仍在发布准备中。你可以前往发布页面查看，或稍后再试。")
    AppUpdateStatus.CHECKING ->
        l10n("正在查询最新版本信息…")
    AppUpdateStatus.ERROR ->
        l10n("请确认网络连接正常后重试。")
    AppUpdateStatus.UP_TO_DATE, AppUpdateStatus.IDLE ->
        l10n("当前运行的是最新可用版本。")
}

internal fun shouldShowIgnoreUpdateAction(update: AppUpdateState): Boolean {
    val latestClean = update.latestVersion?.trim()?.removePrefix("v")?.removePrefix("V")
    return !latestClean.isNullOrBlank() &&
        !update.isIgnored &&
        (update.status == AppUpdateStatus.AVAILABLE || update.status == AppUpdateStatus.ERROR)
}

internal fun formatStoreUpdateActionLabel(storeDisplayName: String?): String {
    val name = storeDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: l10n("应用商店")
    val leadSpace = if (name.first().code < 128 && name.first().isLetterOrDigit()) " " else ""
    val trailSpace = if (name.last().code < 128 && name.last().isLetterOrDigit()) " " else ""
    return l10n("前往{0}{1}{2}更新", leadSpace, name, trailSpace)
}
