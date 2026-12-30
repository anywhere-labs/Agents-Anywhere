package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassBadgePill
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.AlertButtonRole
import dev.anywherelabs.uikit.GlassAlertActionButton
import dev.anywherelabs.uikit.GlassAlertDialog
import dev.anywherelabs.uikit.GlassAlertTextField
import dev.anywherelabs.uikit.GlassConfirmDialog
import dev.anywherelabs.uikit.pressable
import kotlinx.coroutines.launch

private sealed interface ShareAcceptUiState {
    data object Checking : ShareAcceptUiState
    data class Confirm(val token: String, val preview: ShareInvitePreviewResponse) : ShareAcceptUiState
    data class Accepted(val deviceId: String, val deviceName: String, val requiresHostPairing: Boolean) : ShareAcceptUiState
    data class Invalid(val message: String, val allowAccountSwitch: Boolean) : ShareAcceptUiState
}

/**
 * 1:1 Android native Liquid Glass counterpart to `web-v3/app/share/accept/page.tsx`:
 * previews a Device Sharing invite (`/shares/invites/{token}`), displays collaborator permissions
 * & E2EE host-pairing guidance, supports account switching on `cannot_share_self` / `invite_email_mismatch`,
 * and accepts the invite (`/shares/invites/{token}/accept`).
 */
@Composable
fun ShareAcceptSheet(
    token: String?,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    ModalSheet(
        visible = token != null,
        onDismiss = { navigation.dismissShareAcceptSheet() },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val currentToken = token ?: return@ModalSheet
        val c = UIKit.colors
        val scope = rememberCoroutineScope()
        val signedInUser = (workspace.authState as? AuthState.SignedIn)?.user

        var uiState by remember(currentToken) { mutableStateOf<ShareAcceptUiState>(ShareAcceptUiState.Checking) }
        var accepting by remember(currentToken) { mutableStateOf(false) }
        var confirmAccountSwitchToken by remember(currentToken) { mutableStateOf<String?>(null) }

        LaunchedEffect(currentToken, signedInUser?.id) {
            if (signedInUser == null) {
                uiState = ShareAcceptUiState.Invalid(l10n("请先登录账号以接受共享邀请。"), allowAccountSwitch = false)
                return@LaunchedEffect
            }
            uiState = ShareAcceptUiState.Checking
            try {
                val preview = assembly.deviceTrust.previewShareInvite(currentToken)
                uiState = ShareAcceptUiState.Confirm(currentToken, preview)
            } catch (err: Throwable) {
                val (msg, allowSwitch) = mapShareInviteError(err)
                uiState = ShareAcceptUiState.Invalid(msg, allowAccountSwitch = allowSwitch)
            }
        }

        SheetHeader(title = l10n("接受设备共享")) { navigation.dismissShareAcceptSheet() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (val cur = uiState) {
                ShareAcceptUiState.Checking -> {
                    Column(
                        Modifier.fillMaxWidth().padding(vertical = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        UIKitSpinner(24.dp)
                        UIKitText(l10n("正在核验共享邀请…"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                    }
                }

                is ShareAcceptUiState.Confirm -> {
                    val p = cur.preview
                    val owner = p.ownerDisplayName.ifBlank { l10n("设备所有者") }
                    val isEncrypted = p.deviceModeHint == "encrypted"

                    // Hero device summary card
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.groupedFill),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol("Users", size = 24.dp, tint = c.label)
                        }
                        UIKitText(p.deviceName, font = UIKitFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        UIKitText(l10n("由 {0} 共享 · 邀请你协作使用这台设备", owner), font = UIKitFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            GlassBadgePill(formatSharePlatform(p.devicePlatform))
                            GlassBadgePill(if (p.devicePresence == "online") l10n("在线") else l10n("离线"))
                            GlassBadgePill(if (isEncrypted) l10n("端到端加密") else l10n("标准保护"))
                        }
                    }

                    // Collaborator scope summary
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ShareScopeBullet("Check", c.green, l10n("查看并参与这台电脑上的对话、项目与终端"))
                        ShareScopeBullet("Check", c.green, l10n("浏览、编辑工作区文件，并创建仅自己可见的私有端口预览"))
                        ShareScopeBullet("ShieldCheck", c.secondaryLabel, l10n("无法修改设备设置、查看运行日志或更改 Agent 与模型网关"))
                    }

                    if (p.requiresHostPairing || isEncrypted) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(16.dp))
                                .background(c.orange.copy(alpha = 0.12f))
                                .padding(14.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol("Lock", size = 16.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                            UIKitText(
                                l10n("这台电脑已开启端到端加密。接受后，你需要在侧边栏点击该设备发起配对，并请对方在电脑上核对 8 位安全码。"),
                                font = UIKitFonts.footnote,
                                color = c.label,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }

                    // Active account card + Switch Account
                    if (signedInUser != null) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(16.dp))
                                .background(c.sheetCard)
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(l10n("将加入当前账号"), font = UIKitFonts.caption, color = c.secondaryLabel)
                                UIKitText(
                                    signedInUser.label,
                                    font = UIKitFonts.subheadline,
                                    weight = 500,
                                    color = c.label,
                                    maxLines = 1,
                                )
                                signedInUser.email?.takeIf { it.isNotBlank() && it != signedInUser.label }?.let { email ->
                                    UIKitText(email, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                            }
                            Box(
                                Modifier
                                    .clip(ContinuousCapsule)
                                    .background(c.groupedFill)
                                    .pressable(Press.Dim, enabled = !accepting, label = l10n("切换账号")) {
                                        confirmAccountSwitchToken = cur.token
                                    }
                                    .padding(horizontal = 14.dp, vertical = 9.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitText(
                                    l10n("切换账号"),
                                    font = UIKitFonts.footnote,
                                    weight = 600,
                                    color = c.label,
                                )
                            }
                        }
                    }

                    // Primary Accept / Already Accepted CTA + Decline (unified G2 Liquid Glass)
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        GlassButton(
                            title = when {
                                accepting -> l10n("正在加入…")
                                p.alreadyAccepted -> l10n("打开设备")
                                else -> l10n("接受共享")
                            },
                            prominent = true,
                            loading = accepting,
                            enabled = !accepting,
                            height = 48.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                if (p.alreadyAccepted) {
                                    navigation.dismissShareAcceptSheet()
                                    navigation.openDevice(p.deviceId)
                                    return@GlassButton
                                }
                                accepting = true
                                scope.launch {
                                    try {
                                        val resp = assembly.deviceTrust.acceptShareInvite(cur.token)
                                        uiState = ShareAcceptUiState.Accepted(
                                            deviceId = resp.device.id,
                                            deviceName = resp.device.name.ifBlank { p.deviceName },
                                            requiresHostPairing = resp.requiresHostPairing,
                                        )
                                    } catch (err: Throwable) {
                                        val (msg, allowSwitch) = mapShareInviteError(err)
                                        uiState = ShareAcceptUiState.Invalid(msg, allowAccountSwitch = allowSwitch)
                                    } finally {
                                        accepting = false
                                    }
                                }
                            },
                        )
                        GlassButton(
                            title = l10n("暂不加入"),
                            enabled = !accepting,
                            height = 44.dp,
                            font = UIKitFonts.subheadline,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { navigation.dismissShareAcceptSheet() },
                        )
                    }
                }

                is ShareAcceptUiState.Accepted -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.green.copy(alpha = 0.16f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol("Check", size = 24.dp, tint = c.green)
                        }
                        UIKitText(l10n("已加入「{0}」", cur.deviceName), font = UIKitFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        UIKitText(
                            if (cur.requiresHostPairing) {
                                l10n("这台加密设备已加入侧边栏。打开设备后发起配对，请对方核对 8 位安全码即可连接。")
                            } else {
                                l10n("这台设备已出现在侧边栏的工作设备列表中。")
                            },
                            font = UIKitFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        GlassButton(
                            title = if (cur.requiresHostPairing && !assembly.deviceTopology.isDevicePaired(cur.deviceId)) l10n("打开设备并配对") else l10n("打开设备"),
                            prominent = true,
                            height = 48.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                navigation.dismissShareAcceptSheet()
                                if (cur.requiresHostPairing && !assembly.deviceTopology.isDevicePaired(cur.deviceId)) {
                                    navigation.openDevice(cur.deviceId)
                                    navigation.sasPairingSheet = SasPairingUiState.Ready(cur.deviceId, cur.deviceName)
                                } else {
                                    navigation.openDevice(cur.deviceId)
                                }
                            },
                        )
                        GlassButton(
                            title = l10n("返回工作台"),
                            height = 44.dp,
                            font = UIKitFonts.subheadline,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { navigation.dismissShareAcceptSheet() },
                        )
                    }
                }

                is ShareAcceptUiState.Invalid -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.orange.copy(alpha = 0.16f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol("ShieldAlert", size = 24.dp, tint = c.orange)
                        }
                        UIKitText(l10n("无法使用此邀请链接"), font = UIKitFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        UIKitText(cur.message, font = UIKitFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (cur.allowAccountSwitch) {
                            GlassButton(
                                title = l10n("切换账号"),
                                prominent = true,
                                height = 48.dp,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = { confirmAccountSwitchToken = currentToken },
                            )
                        }
                        GlassButton(
                            title = l10n("关闭"),
                            height = 44.dp,
                            font = UIKitFonts.subheadline,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { navigation.dismissShareAcceptSheet() },
                        )
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
        }

        confirmAccountSwitchToken?.let { switchToken ->
            GlassConfirmDialog(
                title = l10n("切换账号？"),
                message = l10n("将退出当前账号并前往登录页，以便使用其他账号接受此共享邀请。你的电脑代码和历史对话不会受影响。"),
                confirmLabel = l10n("退出并切换"),
                destructive = true,
                onDismiss = { confirmAccountSwitchToken = null },
                onConfirm = {
                    confirmAccountSwitchToken = null
                    navigation.switchAccountForShareInvite(switchToken) { workspace.signOut() }
                },
            )
        }
    }
}

/** Prompt dialog allowing users to paste a `/share/accept#token=...` URL directly from Sidebar `+`. */
@Composable
fun PasteShareInviteDialog(
    visible: Boolean,
    onDismiss: () -> Unit,
    onParsed: (token: String, serverOrigin: String?) -> Unit,
) {
    if (!visible) return
    val c = UIKit.colors
    var rawLink by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    GlassAlertDialog(maxWidth = 360.dp, onDismiss = onDismiss) {
        UIKitText(l10n("接受设备共享邀请"), font = UIKitFonts.headline, color = c.label)
        UIKitText(l10n("粘贴对方发来的设备共享链接，即可核验并加入该设备。"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
        GlassAlertTextField(
            value = rawLink,
            placeholder = l10n("粘贴共享邀请链接"),
            onValueChange = {
                rawLink = it
                error = null
            },
        )
        if (error != null) {
            UIKitText(error!!, font = UIKitFonts.caption, color = c.red)
        }
        Spacer(Modifier.height(2.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            GlassAlertActionButton(
                title = l10n("取消"),
                role = AlertButtonRole.Cancel,
                modifier = Modifier.weight(1f),
                onClick = onDismiss,
            )
            GlassAlertActionButton(
                title = l10n("继续"),
                role = AlertButtonRole.Primary,
                modifier = Modifier.weight(1f),
                enabled = rawLink.isNotBlank(),
                onClick = {
                    val parsed = ShareInviteLinkParser.parse(rawLink)
                    if (parsed != null) {
                        onParsed(parsed.token, parsed.serverOrigin)
                    } else {
                        error = l10n("无法识别此链接，请确认已复制完整的共享邀请链接。")
                    }
                },
            )
        }
    }
}

@Composable
private fun ShareScopeBullet(symbol: String, tint: Color, text: String) {
    val c = UIKit.colors
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        UIKitSymbol(symbol, size = 15.dp, tint = tint, modifier = Modifier.padding(top = 2.dp))
        UIKitText(text, font = UIKitFonts.footnote, color = c.label, modifier = Modifier.weight(1f))
    }
}

private fun formatSharePlatform(raw: String): String = when (raw.lowercase()) {
    "macos", "darwin" -> "macOS"
    "windows", "win32" -> "Windows"
    "linux" -> "Linux"
    else -> raw
}

private fun mapShareInviteError(err: Throwable): Pair<String, Boolean> {
    if (err is ControlHttpException) {
        return when (err.errorCode) {
            "cannot_share_self" -> l10n("不能接受自己发出的设备共享邀请。") to true
            "invite_email_mismatch" -> l10n("此邀请限定其他邮箱接收，请切换至对应账号后重试。") to true
            "share_invite_revoked" -> l10n("此邀请链接已被设备所有者撤销。") to false
            "share_invite_expired" -> l10n("此邀请链接已过期，请向设备所有者重新获取。") to false
            "share_invite_exhausted" -> l10n("此邀请链接已达到使用上限，请向设备所有者重新获取。") to false
            "share_invite_not_found" -> l10n("找不到此邀请链接，请检查链接是否完整。") to false
            else -> if (err.isNotFound) {
                l10n("找不到此邀请链接，请检查链接是否完整或向设备所有者重新获取。") to false
            } else {
                (err.message.ifBlank { l10n("无法使用此邀请链接。") }) to false
            }
        }
    }
    return (err.message?.takeIf { it.isNotBlank() } ?: l10n("找不到此邀请链接，请检查链接是否完整。")) to false
}
