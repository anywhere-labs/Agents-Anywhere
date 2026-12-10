package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.push.AndroidPushRoute
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassSettings
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable

/**
 * Layer-1 Native Settings Sheet:
 * Account summary, Liquid Glass toggle, Push notifications (JPush + privacy consent + server route),
 * Paired E2EE devices trust records, offline cache clear, and Sign Out.
 */
@Composable
fun SettingsSheet(state: AppState, glass: GlassSettings, visible: Boolean) {
    AASheet(visible = visible, onDismiss = { state.settingsOpen = false }, allowsLarge = true) {
        val c = AA.colors
        val signedIn = state.authState as? AuthState.SignedIn
        val trusted = state.trustStore.all()

        SheetHeader(title = "设置") { state.settingsOpen = false }

        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Account section
            if (signedIn != null) {
                SettingsCard {
                    SettingsRow("账号", signedIn.user.displayName)
                    signedIn.user.email?.let { SettingsRow("邮箱", it) }
                    SettingsRow("服务器", signedIn.serverUrl)
                }
            }

            // Liquid Glass appearance section
            SettingsCard {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        AAText("液态玻璃效果", font = AAFonts.body, color = c.label)
                        AAText("Android 12+ 开启实时模糊与折射，省电模式自动降级实色", font = AAFonts.caption, color = c.secondaryLabel)
                    }
                    AASwitch(checked = glass.enabled) { glass.updateEnabled(it) }
                }
            }

            // Push Notifications (JPush)
            SettingsCard {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        AAText("推送通知 (JPush)", font = AAFonts.body, color = c.label)
                        val routeDesc = when {
                            !state.privacyConsented -> "尚未同意推送服务协议（SDK 未启动）"
                            state.pushState.activeRoute == AndroidPushRoute.JPUSH && state.pushState.registeredToken != null ->
                                "已连接极光推送（加密设备无正文提醒）"
                            state.pushState.activeRoute == AndroidPushRoute.JPUSH && !state.pushState.sdkConfigured ->
                                "服务端支持极光推送，当前安装包未配置 AppKey"
                            else -> "当前服务端未开启 Android 推送"
                        }
                        AAText(routeDesc, font = AAFonts.caption, color = c.secondaryLabel)
                    }
                    AASwitch(checked = state.pushEnabled && state.privacyConsented) { enabled ->
                        if (enabled && !state.privacyConsented) state.grantPrivacyConsent()
                        state.updatePushEnabled(enabled)
                    }
                }
            }

            // Paired E2EE Devices (TrustStore)
            SettingsCard {
                AAText("已配对加密设备 (${trusted.size})", font = AAFonts.footnote, color = c.secondaryLabel)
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

            // Cache & Sign out
            GlassButton(
                title = "清空离线只读缓存",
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
}

@Composable
private fun SettingsCard(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(20.dp))
            .background(AA.colors.sheetCard)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        content()
    }
}

@Composable
private fun SettingsRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        AAText(label, font = AAFonts.subheadline, color = AA.colors.secondaryLabel)
        AAText(value, font = AAFonts.subheadline, color = AA.colors.label, maxLines = 1)
    }
}
