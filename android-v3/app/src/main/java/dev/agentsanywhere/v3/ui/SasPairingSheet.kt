package dev.agentsanywhere.v3.ui

import androidx.compose.animation.AnimatedVisibility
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable

/**
 * 1:1 Android counterpart to iOS `SASPairingView.swift`:
 * Commit-Reveal 8-character Crockford Base32 SAS pairing (`XXXX-XXXX`) with 44dp green ShieldCheck
 * hero, Liquid Glass 36sp monospace code container, public-key fingerprint, handshake verification,
 * and `Paired` completion state with direct `进入设备` CTA.
 */
@Composable
fun SasPairingSheet(state: AppState, pairing: SasPairingUiState?) {
    AASheet(visible = pairing != null, onDismiss = { state.dismissSasPairing() }, allowsLarge = true) {
        val current = pairing ?: return@AASheet
        val c = AA.colors

        val deviceName = when (current) {
            is SasPairingUiState.Ready -> current.deviceName
            is SasPairingUiState.WaitingAllow -> current.deviceName
            is SasPairingUiState.ConfirmCode -> current.deviceName
            is SasPairingUiState.Paired -> current.deviceName
            is SasPairingUiState.Failed -> current.deviceName
        }

        SheetHeader(title = "端到端加密配对") { state.dismissSasPairing() }

        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp, vertical = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Persistent hero block matching `SASPairingView.swift:141-156`
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                AASymbol("ShieldCheck", size = 34.dp, tint = c.green)
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    AAText(
                        "与「$deviceName」建立端到端加密",
                        font = AAFonts.headline,
                        weight = 700,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    AAText(
                        "核对两台屏幕上的 8 位安全码，确认一致后即可建立端到端加密连接。",
                        font = AAFonts.footnote,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                }
            }

            when (current) {
                is SasPairingUiState.Ready -> {
                    current.notice?.takeIf { it.isNotBlank() }?.let { noticeText ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(c.orange.copy(alpha = 0.14f))
                                .border(0.75.dp, c.orange.copy(alpha = 0.35f), continuousRect(14.dp))
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            AASymbol("ShieldAlert", size = 16.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                            AAText(noticeText, font = AAFonts.footnote, color = c.label, modifier = Modifier.weight(1f))
                        }
                    }
                    GlassButton(
                        title = "发起配对请求",
                        symbol = "KeyRound",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { state.startSasPairing(current.deviceId, current.deviceName) },
                    )
                }

                is SasPairingUiState.WaitingAllow -> {
                    Column(
                        Modifier.padding(vertical = 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AASpinner(20.dp)
                        AAText(
                            "已向「${current.deviceName}」发起配对请求，请在电脑桌面端或终端确认响应…",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                    }
                }

                is SasPairingUiState.ConfirmCode -> {
                    val formatted = formatSasCode(current.challenge.sasCode)
                    var showFingerprint by remember(current.challenge.pairingId) { mutableStateOf(false) }
                    if (current.confirming) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            AAText(
                                formatted,
                                font = AAFont(size = 28f, lineHeight = 34f, weight = 600),
                                color = c.secondaryLabel,
                                mono = true,
                            )
                            AASpinner(20.dp)
                            AAText(
                                if (current.remoteStatus == "approved") {
                                    "双方已确认，正在建立端到端加密连接…"
                                } else {
                                    "你已确认安全码，正在等待「${current.deviceName}」点击确认…"
                                },
                                font = AAFonts.subheadline,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                        }
                    } else {
                        Column(
                            Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            AAText(
                                if (current.remoteStatus == "approved") {
                                    "目标设备已确认，核对一致后点击下方按钮即可完成连接"
                                } else {
                                    "请确认电脑与手机显示的 8 位安全码完全一致"
                                },
                                font = AAFonts.footnote,
                                color = if (current.remoteStatus == "approved") c.green else c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard)
                                    .padding(vertical = 14.dp, horizontal = 16.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                AAText(
                                    formatted,
                                    font = AAFont(size = 32f, lineHeight = 38f, weight = 700),
                                    color = c.label,
                                    mono = true,
                                    letterSpacing = 3.sp,
                                )
                            }
                            Column(
                                Modifier.fillMaxWidth(),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    Modifier
                                        .clip(CircleShape)
                                        .pressable(Press.Dim) { showFingerprint = !showFingerprint }
                                        .padding(horizontal = 10.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    AAText(
                                        if (showFingerprint) "收起安全指纹" else "查看安全指纹",
                                        font = AAFonts.caption,
                                        color = c.secondaryLabel,
                                    )
                                    AASymbol(
                                        if (showFingerprint) "ChevronUp" else "ChevronDown",
                                        size = 13.dp,
                                        tint = c.secondaryLabel,
                                    )
                                }
                                AnimatedVisibility(visible = showFingerprint) {
                                    AAText(
                                        current.challenge.fingerprint,
                                        font = AAFonts.caption2,
                                        color = c.secondaryLabel,
                                        mono = true,
                                        align = TextAlign.Center,
                                    )
                                }
                            }
                            Column(
                                Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                GlassButton(
                                    title = "安全码一致，允许连接",
                                    symbol = "ShieldCheck",
                                    prominent = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = { state.confirmSasCodeMatch() },
                                )
                                GlassButton(
                                    title = "不一致，拒绝",
                                    destructive = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = {
                                        state.dismissSasPairing()
                                        state.showToast("已拒绝此次配对连接", "info")
                                    },
                                )
                            }
                        }
                    }
                }

                is SasPairingUiState.Paired -> {
                    Column(
                        Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            AASymbol("CircleCheck", size = 20.dp, tint = c.green)
                            AAText("端到端加密连接已建立", font = AAFonts.headline, color = c.green)
                        }
                        GlassButton(
                            title = "进入设备",
                            symbol = "ArrowRight",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                val devId = current.deviceId
                                state.dismissSasPairing()
                                state.openDevice(devId)
                            },
                        )
                    }
                }

                is SasPairingUiState.Failed -> {
                    Column(
                        Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AAText(
                            current.message,
                            font = AAFonts.subheadline,
                            color = c.red,
                            align = TextAlign.Center,
                        )
                        GlassButton(
                            title = "重新发起配对",
                            symbol = "RefreshCw",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { state.startSasPairing(current.deviceId, current.deviceName) },
                        )
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

private fun formatSasCode(raw: String): String {
    val clean = raw.replace("-", "")
    return if (clean.length == 8) "${clean.substring(0, 4)}-${clean.substring(4)}" else raw
}
