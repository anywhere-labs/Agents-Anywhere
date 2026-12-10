package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect

/**
 * Layer-1 Native Commit-Reveal 8-Digit Crockford Base32 SAS Pairing Sheet (`XXXX-XXXX`).
 * Replaces legacy `aa-pair://v1` QR codes completely.
 */
@Composable
fun SasPairingSheet(state: AppState, pairing: SasPairingUiState?) {
    AASheet(visible = pairing != null, onDismiss = { state.dismissSasPairing() }, allowsLarge = false) {
        val current = pairing ?: return@AASheet
        val c = AA.colors

        SheetHeader(title = "加密设备配对") { state.dismissSasPairing() }

        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            when (current) {
                is SasPairingUiState.Ready -> {
                    AASymbol("Lock", size = 34.dp, tint = c.green)
                    AAText("与「${current.deviceName}」建立端到端加密", font = AAFonts.headline, align = TextAlign.Center)
                    AAText(
                        "配对后所有对话与文件仅在本机与工作电脑之间加密传输，中转服务器无法读取。发起后请在电脑端允许配对并核对 8 位安全码。",
                        font = AAFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                    Spacer(Modifier.height(6.dp))
                    GlassButton(
                        title = "发起配对请求",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { state.startSasPairing(current.deviceId, current.deviceName) },
                    )
                }

                is SasPairingUiState.WaitingAllow -> {
                    AASpinner(24.dp)
                    AAText("等待「${current.deviceName}」允许配对", font = AAFonts.headline, align = TextAlign.Center)
                    AAText(
                        "请在工作电脑的 Agents Anywhere 弹窗中点击「允许配对」，之后两端会同时显示 8 位核对码。",
                        font = AAFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                }

                is SasPairingUiState.ConfirmCode -> {
                    AAText("请核对两台设备的安全码完全一致", font = AAFonts.headline, align = TextAlign.Center)
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(20.dp))
                            .background(c.sheetCard)
                            .padding(vertical = 22.dp, horizontal = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        AAText(
                            current.challenge.sasCode,
                            font = AAFont(size = 34f, lineHeight = 40f, weight = 700),
                            color = c.label,
                            mono = true,
                        )
                    }
                    AAText(
                        "设备公钥指纹：${current.challenge.fingerprint}",
                        font = AAFonts.caption,
                        color = c.secondaryLabel,
                        mono = true,
                        align = TextAlign.Center,
                    )
                    GlassButton(
                        title = if (current.confirming) "正在验证加密隧道…" else "核对一致，确认信任",
                        prominent = true,
                        enabled = !current.confirming,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { state.confirmSasCodeMatch() },
                    )
                }

                is SasPairingUiState.Failed -> {
                    AASymbol("TriangleAlert", size = 32.dp, tint = c.orange)
                    AAText("配对未完成", font = AAFonts.headline)
                    AAText(current.message, font = AAFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                    GlassButton(
                        title = "重新发起",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { state.startSasPairing(current.deviceId, current.deviceName) },
                    )
                }
            }
        }
    }
}
