package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.SasPairingUiState
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.pressable

/**
 * 1:1 Android counterpart to iOS `SASPairingView.swift`:
 * Commit-Reveal 8-character Crockford Base32 SAS pairing (`XXXX-XXXX`) with 44dp green ShieldCheck
 * hero, Liquid Glass 36sp monospace code container, public-key fingerprint, handshake verification,
 * and `Paired` completion state with direct `进入设备` CTA.
 */
@Composable
fun SasPairingSheet(pairing: SasPairingUiState?) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    ModalSheet(visible = pairing != null, onDismiss = { assembly.deviceTrust.dismissSasPairing() }, allowsLarge = true) {
        val current = pairing ?: return@ModalSheet
        val c = UIKit.colors

        val deviceName = when (current) {
            is SasPairingUiState.Ready -> current.deviceName
            is SasPairingUiState.WaitingAllow -> current.deviceName
            is SasPairingUiState.ConfirmCode -> current.deviceName
            is SasPairingUiState.Paired -> current.deviceName
            is SasPairingUiState.Failed -> current.deviceName
        }

        SheetHeader(title = l10n("端到端加密配对")) { assembly.deviceTrust.dismissSasPairing() }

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
                UIKitSymbol("ShieldCheck", size = 34.dp, tint = c.green)
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    UIKitText(
                        l10n("与「{0}」建立端到端加密", deviceName),
                        font = UIKitFonts.headline,
                        weight = 700,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        l10n("核对两台屏幕上的 8 位安全码，确认一致后即可建立端到端加密连接。"),
                        font = UIKitFonts.footnote,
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
                            UIKitSymbol("ShieldAlert", size = 16.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                            UIKitText(noticeText, font = UIKitFonts.footnote, color = c.label, modifier = Modifier.weight(1f))
                        }
                    }
                    GlassButton(
                        title = l10n("发起配对请求"),
                        symbol = "KeyRound",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { assembly.deviceTrust.startSasPairing(current.deviceId, current.deviceName) },
                    )
                }

                is SasPairingUiState.WaitingAllow -> {
                    Column(
                        Modifier.padding(vertical = 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        UIKitSpinner(20.dp)
                        UIKitText(
                            l10n("已向「{0}」发起配对请求，请在电脑桌面端或终端确认响应…", current.deviceName),
                            font = UIKitFonts.subheadline,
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
                            UIKitText(
                                formatted,
                                font = UIKitFont(size = 28f, lineHeight = 34f, weight = 600),
                                color = c.secondaryLabel,
                                mono = true,
                            )
                            UIKitSpinner(20.dp)
                            UIKitText(
                                if (current.remoteStatus == "approved") {
                                    l10n("双方已确认，正在建立端到端加密连接…")
                                } else {
                                    l10n("你已确认安全码，正在等待「{0}」点击确认…", current.deviceName)
                                },
                                font = UIKitFonts.subheadline,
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
                            UIKitText(
                                if (current.remoteStatus == "approved") {
                                    l10n("目标设备已确认，核对一致后点击下方按钮即可完成连接")
                                } else {
                                    l10n("请确认电脑与手机显示的 8 位安全码完全一致")
                                },
                                font = UIKitFonts.footnote,
                                color = if (current.remoteStatus == "approved") c.green else c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard)
                                    .padding(vertical = 14.dp, horizontal = 16.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitText(
                                    formatted,
                                    font = UIKitFont(size = 32f, lineHeight = 38f, weight = 700),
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
                                    UIKitText(
                                        if (showFingerprint) l10n("收起安全指纹") else l10n("查看安全指纹"),
                                        font = UIKitFonts.caption,
                                        color = c.secondaryLabel,
                                    )
                                    UIKitSymbol(
                                        if (showFingerprint) "ChevronUp" else "ChevronDown",
                                        size = 13.dp,
                                        tint = c.secondaryLabel,
                                    )
                                }
                                AnimatedVisibility(visible = showFingerprint) {
                                    UIKitText(
                                        current.challenge.fingerprint,
                                        font = UIKitFonts.caption2,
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
                                    title = l10n("安全码一致，允许连接"),
                                    symbol = "ShieldCheck",
                                    prominent = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = { assembly.deviceTrust.confirmSasCodeMatch() },
                                )
                                GlassButton(
                                    title = l10n("不一致，拒绝"),
                                    destructive = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = {
                                        assembly.deviceTrust.dismissSasPairing()
                                        navigation.showToast(l10n("已拒绝此次配对连接"), "info")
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
                            UIKitSymbol("CircleCheck", size = 20.dp, tint = c.green)
                            UIKitText(l10n("端到端加密连接已建立"), font = UIKitFonts.headline, color = c.green)
                        }
                        GlassButton(
                            title = l10n("进入设备"),
                            symbol = "ArrowRight",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                val devId = current.deviceId
                                assembly.deviceTrust.dismissSasPairing()
                                navigation.openDevice(devId)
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
                        UIKitText(
                            current.message,
                            font = UIKitFonts.subheadline,
                            color = c.red,
                            align = TextAlign.Center,
                        )
                        GlassButton(
                            title = l10n("重新发起配对"),
                            symbol = "RefreshCw",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { assembly.deviceTrust.startSasPairing(current.deviceId, current.deviceName) },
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
