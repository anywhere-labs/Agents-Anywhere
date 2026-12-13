package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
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
    state: AppState,
    token: String?,
) {
    AASheet(
        visible = token != null,
        onDismiss = { state.dismissShareAcceptSheet() },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val currentToken = token ?: return@AASheet
        val c = AA.colors
        val scope = rememberCoroutineScope()
        val signedInUser = (state.authState as? AuthState.SignedIn)?.user

        var uiState by remember(currentToken) { mutableStateOf<ShareAcceptUiState>(ShareAcceptUiState.Checking) }
        var accepting by remember(currentToken) { mutableStateOf(false) }

        LaunchedEffect(currentToken, signedInUser?.id) {
            if (signedInUser == null) {
                uiState = ShareAcceptUiState.Invalid("请先登录账号以接受共享邀请。", allowAccountSwitch = false)
                return@LaunchedEffect
            }
            uiState = ShareAcceptUiState.Checking
            try {
                val preview = state.previewShareInvite(currentToken)
                uiState = ShareAcceptUiState.Confirm(currentToken, preview)
            } catch (err: Throwable) {
                val (msg, allowSwitch) = mapShareInviteError(err)
                uiState = ShareAcceptUiState.Invalid(msg, allowAccountSwitch = allowSwitch)
            }
        }

        SheetHeader(title = "接受设备共享") { state.dismissShareAcceptSheet() }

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
                        AASpinner(24.dp)
                        AAText("正在核验共享邀请…", font = AAFonts.subheadline, color = c.secondaryLabel)
                    }
                }

                is ShareAcceptUiState.Confirm -> {
                    val p = cur.preview
                    val owner = p.ownerDisplayName.ifBlank { "设备所有者" }
                    val isEncrypted = p.deviceModeHint == "encrypted"

                    // Hero device summary card
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.groupedFill),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol("Users", size = 24.dp, tint = c.label)
                        }
                        AAText(p.deviceName, font = AAFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        AAText("由 $owner 共享 · 邀请你协作使用这台设备", font = AAFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ShareInfoTag(formatSharePlatform(p.devicePlatform))
                            ShareInfoTag(if (p.devicePresence == "online") "在线" else "离线")
                            ShareInfoTag(if (isEncrypted) "端到端加密" else "标准保护")
                        }
                    }

                    // Collaborator scope summary
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ShareScopeBullet("Check", c.green, "查看并参与这台电脑上的对话、项目与终端")
                        ShareScopeBullet("Check", c.green, "浏览、编辑工作区文件，并创建仅自己可见的私有端口预览")
                        ShareScopeBullet("ShieldCheck", c.secondaryLabel, "无法修改设备设置、查看运行日志或更改 Agent 与模型凭据")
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
                            AASymbol("Lock", size = 16.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                            AAText(
                                "这台电脑已开启端到端加密。接受后，你需要在侧边栏点击该设备发起配对，并请对方在电脑上核对 8 位安全码。",
                                font = AAFonts.footnote,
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
                                AAText("将加入当前账号", font = AAFonts.caption, color = c.secondaryLabel)
                                AAText(
                                    signedInUser.label,
                                    font = AAFonts.subheadline,
                                    weight = 500,
                                    color = c.label,
                                    maxLines = 1,
                                )
                                signedInUser.email?.takeIf { it.isNotBlank() && it != signedInUser.label }?.let { email ->
                                    AAText(email, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                            }
                            AAText(
                                "切换账号",
                                font = AAFonts.subheadline,
                                weight = 500,
                                color = c.label,
                                modifier = Modifier.pressable(Press.Dim, enabled = !accepting) {
                                    state.switchAccountForShareInvite(cur.token)
                                },
                            )
                        }
                    }

                    // Primary Accept / Already Accepted CTA + Decline
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.primaryControlBackground)
                                .pressable(Press.Dim, enabled = !accepting) {
                                    if (p.alreadyAccepted) {
                                        state.dismissShareAcceptSheet()
                                        state.openDevice(p.deviceId)
                                        return@pressable
                                    }
                                    accepting = true
                                    scope.launch {
                                        try {
                                            val resp = state.acceptShareInvite(cur.token)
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
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (accepting) {
                                AASpinner(16.dp, color = c.primaryControlForeground)
                                AAText("正在加入…", font = AAFonts.body, weight = 600, color = c.primaryControlForeground)
                            } else {
                                AAText(
                                    if (p.alreadyAccepted) "打开设备" else "接受共享",
                                    font = AAFonts.body,
                                    weight = 600,
                                    color = c.primaryControlForeground,
                                )
                            }
                        }

                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(44.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.groupedFill)
                                .pressable(Press.Dim, enabled = !accepting) { state.dismissShareAcceptSheet() },
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText("暂不加入", font = AAFonts.subheadline, weight = 500, color = c.label)
                        }
                    }
                }

                is ShareAcceptUiState.Accepted -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.green.copy(alpha = 0.16f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol("Check", size = 24.dp, tint = c.green)
                        }
                        AAText("已加入「${cur.deviceName}」", font = AAFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        AAText(
                            if (cur.requiresHostPairing) {
                                "这台加密设备已加入侧边栏。打开设备后发起配对，请对方核对 8 位安全码即可连接。"
                            } else {
                                "这台设备已出现在侧边栏的工作设备列表中。"
                            },
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.primaryControlBackground)
                                .pressable(Press.Dim) {
                                    state.dismissShareAcceptSheet()
                                    if (cur.requiresHostPairing && !state.isDevicePaired(cur.deviceId)) {
                                        state.openDevice(cur.deviceId)
                                        state.sasPairingSheet = SasPairingUiState.Ready(cur.deviceId, cur.deviceName)
                                    } else {
                                        state.openDevice(cur.deviceId)
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText(
                                if (cur.requiresHostPairing && !state.isDevicePaired(cur.deviceId)) "打开设备并配对" else "打开设备",
                                font = AAFonts.body,
                                weight = 600,
                                color = c.primaryControlForeground,
                            )
                        }
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(44.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.groupedFill)
                                .pressable(Press.Dim) { state.dismissShareAcceptSheet() },
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText("返回工作台", font = AAFonts.subheadline, weight = 500, color = c.label)
                        }
                    }
                }

                is ShareAcceptUiState.Invalid -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).background(c.orange.copy(alpha = 0.16f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol("ShieldAlert", size = 24.dp, tint = c.orange)
                        }
                        AAText("无法使用此邀请链接", font = AAFonts.title3, weight = 600, color = c.label, align = TextAlign.Center)
                        AAText(cur.message, font = AAFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (cur.allowAccountSwitch) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                                    .clip(RoundedCornerShape(50))
                                    .background(c.primaryControlBackground)
                                    .pressable(Press.Dim) { state.switchAccountForShareInvite(currentToken) },
                                contentAlignment = Alignment.Center,
                            ) {
                                AAText("切换账号", font = AAFonts.body, weight = 600, color = c.primaryControlForeground)
                            }
                        }
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(44.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.groupedFill)
                                .pressable(Press.Dim) { state.dismissShareAcceptSheet() },
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText("关闭", font = AAFonts.subheadline, weight = 500, color = c.label)
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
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
    val c = AA.colors
    var rawLink by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(24.dp))
                .background(c.sheetBackgroundOpaque)
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            AAText("接受设备共享邀请", font = AAFonts.headline, color = c.label)
            AAText("粘贴对方发来的共享链接（/share/accept），即可核验并加入该设备。", font = AAFonts.footnote, color = c.secondaryLabel)
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(12.dp))
                    .background(c.sheetCard)
                    .border(1.dp, c.separator, continuousRect(12.dp))
                    .padding(horizontal = 12.dp, vertical = 12.dp),
            ) {
                if (rawLink.isEmpty()) {
                    AAText("https://.../share/accept#token=...", font = AAFonts.subheadline, color = c.tertiaryLabel)
                }
                BasicTextField(
                    value = rawLink,
                    onValueChange = {
                        rawLink = it
                        error = null
                    },
                    singleLine = true,
                    textStyle = AAFonts.subheadline.style(color = c.label),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (error != null) {
                AAText(error!!, font = AAFonts.caption, color = c.red)
            }
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.primaryControlBackground)
                        .pressable(Press.Dim) {
                            val parsed = ShareInviteLinkParser.parse(rawLink)
                            if (parsed != null) {
                                onParsed(parsed.token, parsed.serverOrigin)
                            } else {
                                error = "无法识别此链接，请确认已复制完整的 /share/accept 共享链接。"
                            }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    AAText("继续", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.groupedFill)
                        .pressable(Press.Dim, onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    AAText("取消", font = AAFonts.subheadline, weight = 500, color = c.label)
                }
            }
        }
    }
}

@Composable
private fun ShareInfoTag(text: String) {
    val c = AA.colors
    Box(
        Modifier
            .clip(RoundedCornerShape(50))
            .background(c.groupedFill)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        AAText(text, font = AAFonts.caption, weight = 500, color = c.secondaryLabel)
    }
}

@Composable
private fun ShareScopeBullet(symbol: String, tint: Color, text: String) {
    val c = AA.colors
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        AASymbol(symbol, size = 15.dp, tint = tint, modifier = Modifier.padding(top = 2.dp))
        AAText(text, font = AAFonts.footnote, color = c.label, modifier = Modifier.weight(1f))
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
            "cannot_share_self" -> "不能接受自己发出的设备共享邀请。" to true
            "invite_email_mismatch" -> "此邀请限定其他邮箱接收，请切换至对应账号后重试。" to true
            "share_invite_revoked" -> "此邀请链接已被设备所有者撤销。" to false
            "share_invite_expired" -> "此邀请链接已过期，请向设备所有者重新获取。" to false
            "share_invite_exhausted" -> "此邀请链接已达到使用上限，请向设备所有者重新获取。" to false
            "share_invite_not_found" -> "找不到此邀请链接，请检查链接是否完整。" to false
            else -> if (err.isNotFound) {
                "找不到此邀请链接，请检查链接是否完整（或确认服务端已升级至支持设备共享的版本）。" to false
            } else {
                (err.message.ifBlank { "无法使用此邀请链接。" }) to false
            }
        }
    }
    return (err.message?.takeIf { it.isNotBlank() } ?: "找不到此邀请链接，请检查链接是否完整。") to false
}
