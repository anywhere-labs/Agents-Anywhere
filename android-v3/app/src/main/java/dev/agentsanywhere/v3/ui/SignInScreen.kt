package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.AuthConfigResponse
import dev.agentsanywhere.v3.core.auth.DeviceAuthStartResponse
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

private sealed interface ActiveSignInSheet {
    data class Qr(val debugConfirm: MobileLoginPayload? = null) : ActiveSignInSheet
    data object Manual : ActiveSignInSheet
    data object Privacy : ActiveSignInSheet
}

private sealed interface ManualStep {
    data object Chooser : ManualStep
    data object SelfHosted : ManualStep
    data class Credentials(val serverUrl: String, val config: AuthConfigResponse) : ManualStep
    data class DeviceFlowBrowser(val serverUrl: String, val started: DeviceAuthStartResponse) : ManualStep
    data object Success : ManualStep
}

private const val ANYWHERE_CLOUD_URL = "https://v3.agents-anywhere.com/api/control"

/**
 * 1:1 Android counterpart to iOS `SignInView.swift`:
 * - Clean centered brand lockup (`AAWordmark(42f)` + `"将这台设备连接到你的工作区。"`)
 * - Primary prominent Liquid Glass CTA: **`扫码登录`** (`ScanQrCode`) → [QrCodeLoginSheet]
 * - Secondary Liquid Glass CTA: **`手动登录`** (`Link`) → [ManualLoginSheet] (Anywhere Cloud / Self-hosted + RFC 8628 + Local)
 * - Bottom safe-area link: **`隐私政策`** → [PrivacyPolicySheet].
 */
@Composable
fun SignInScreen(
    state: AppState,
    debugInitialSheet: String? = null,
) {
    val c = AA.colors
    var activeSheet by remember(debugInitialSheet) {
        mutableStateOf<ActiveSignInSheet?>(
            when (debugInitialSheet) {
                "qr" -> ActiveSignInSheet.Qr()
                "qr_confirm" -> ActiveSignInSheet.Qr(
                    debugConfirm = MobileLoginPayload(
                        serverUrl = ANYWHERE_CLOUD_URL,
                        userId = "usr_demo",
                        userLabel = "t4wefan@gmail.com",
                        loginToken = "demo_tok",
                    ),
                )
                "manual" -> ActiveSignInSheet.Manual
                "privacy" -> ActiveSignInSheet.Privacy
                else -> null
            },
        )
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(c.background)
            .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.navigationBars)),
    ) {
        // Centered Welcome Lockup + 2 Liquid Glass Action Capsules
        Column(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(horizontal = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(28.dp),
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                AAWordmark(fontSize = 42f)
                AAText(
                    "将这台设备连接到你的工作区。",
                    font = AAFonts.body,
                    color = c.secondaryLabel,
                    align = TextAlign.Center,
                )
            }

            Column(
                Modifier.widthIn(max = 340.dp).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                GlassButton(
                    title = "扫码登录",
                    symbol = "ScanQrCode",
                    prominent = true,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = { activeSheet = ActiveSignInSheet.Qr() },
                )
                GlassButton(
                    title = "手动登录",
                    symbol = "Link",
                    modifier = Modifier.fillMaxWidth(),
                    onClick = { activeSheet = ActiveSignInSheet.Manual },
                )
            }
        }

        // Bottom safe-area Privacy Policy link
        Box(
            Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp)
                .height(44.dp)
                .pressable(Press.Dim) { activeSheet = ActiveSignInSheet.Privacy }
                .padding(horizontal = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            AAText("隐私政策", font = AAFonts.footnote, color = c.secondaryLabel)
        }
    }

    val qrSheet = activeSheet as? ActiveSignInSheet.Qr
    QrCodeLoginSheet(
        state = state,
        visible = qrSheet != null,
        initialConfirmPayload = qrSheet?.debugConfirm,
        onDismiss = { activeSheet = null },
    )

    ManualLoginSheet(
        state = state,
        visible = activeSheet == ActiveSignInSheet.Manual,
        onDismiss = { activeSheet = null },
    )

    PrivacyPolicySheet(
        visible = activeSheet == ActiveSignInSheet.Privacy,
        onDismiss = { activeSheet = null },
    )
}

@Composable
private fun ManualLoginSheet(
    state: AppState,
    visible: Boolean,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        val dark = LocalDark.current
        val context = LocalContext.current
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()

        var step by remember(visible) { mutableStateOf<ManualStep>(ManualStep.Chooser) }
        var serverInput by remember(visible) { mutableStateOf("") }
        var email by remember(visible) { mutableStateOf("") }
        var password by remember(visible) { mutableStateOf("") }
        var busy by remember(visible) { mutableStateOf(false) }
        var error by remember(visible) { mutableStateOf<String?>(null) }

        suspend fun probeAndRoute(rawUrl: String) {
            busy = true
            error = null
            try {
                val (resolvedUrl, cfg) = probeServerWithFallback(state, rawUrl)
                if (cfg.authMode == "oidc") {
                    val started = state.auth.startDeviceFlow(resolvedUrl, state.deviceLabel)
                    step = ManualStep.DeviceFlowBrowser(resolvedUrl, started)
                } else {
                    step = ManualStep.Credentials(resolvedUrl, cfg)
                }
            } catch (err: Throwable) {
                error = err.message ?: "无法连接到该服务器，请检查地址和网络连接后重试。"
            } finally {
                busy = false
            }
        }

        if (step != ManualStep.Success) {
            val title = when (step) {
                ManualStep.Chooser -> "手动登录"
                ManualStep.SelfHosted -> "自托管服务器"
                is ManualStep.Credentials -> "登录账号"
                is ManualStep.DeviceFlowBrowser -> "浏览器授权"
                ManualStep.Success -> ""
            }
            SheetHeader(title = title) { onDismiss() }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .windowInsetsPadding(WindowInsets.ime)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 22.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            when (val cur = step) {
                ManualStep.Chooser -> {
                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AAText(
                            "选择要连接的控制面服务器，或输入你自己的自托管地址。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                        )
                        GlassButton(
                            title = if (busy) "正在连接 Anywhere Cloud…" else "连接 Anywhere Cloud",
                            symbol = "Cloud",
                            prominent = true,
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { scope.launch { probeAndRoute(ANYWHERE_CLOUD_URL) } },
                        )
                        GlassButton(
                            title = "连接自托管服务器",
                            symbol = "Server",
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                error = null
                                step = ManualStep.SelfHosted
                            },
                        )
                        if (busy) {
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { AASpinner(18.dp) }
                        }
                        error?.let {
                            AAText(it, font = AAFonts.footnote, color = c.red)
                        }
                    }
                }

                ManualStep.SelfHosted -> {
                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AAText(
                            "输入自托管服务的访问地址，支持直接填写主域名（自动探测 `/api/control`）。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                        )
                        NativeField("服务器地址", serverInput, "https://aa.example.com") { serverInput = it; error = null }
                        error?.let { AAText(it, font = AAFonts.footnote, color = c.red) }
                        GlassButton(
                            title = if (busy) "正在检测服务器…" else "继续",
                            symbol = "ArrowRight",
                            prominent = true,
                            enabled = !busy && serverInput.isNotBlank(),
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { scope.launch { probeAndRoute(serverInput) } },
                        )
                        GlassButton(
                            title = "返回",
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { error = null; step = ManualStep.Chooser },
                        )
                    }
                }

                is ManualStep.Credentials -> {
                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AAText(cur.serverUrl, font = AAFonts.footnote, color = c.secondaryLabel, mono = true)

                        if (cur.config.oauthEnabled) {
                            GlassButton(
                                title = cur.config.oauthProviderLabel?.let { "使用 $it 浏览器登录" } ?: "使用浏览器单点登录",
                                symbol = "Globe",
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    busy = true; error = null
                                    scope.launch {
                                        try {
                                            val started = state.auth.startDeviceFlow(cur.serverUrl, state.deviceLabel)
                                            step = ManualStep.DeviceFlowBrowser(cur.serverUrl, started)
                                        } catch (err: Throwable) {
                                            // Fallback to classic OIDC redirect if device-flow endpoint unavailable
                                            try {
                                                state.launchOidc(context, cur.serverUrl, darkTheme = dark)
                                            } catch (oidcErr: Throwable) {
                                                error = oidcErr.message ?: err.message ?: "启动浏览器登录失败"
                                            }
                                        } finally {
                                            busy = false
                                        }
                                    }
                                },
                            )
                        }

                        NativeField("邮箱", email, "you@example.com") { email = it; error = null }
                        NativeField("密码", password, "输入密码", secret = true) { password = it; error = null }
                        error?.let { AAText(it, font = AAFonts.footnote, color = c.red) }
                        GlassButton(
                            title = if (busy) "正在登录…" else "登录",
                            prominent = true,
                            enabled = !busy && email.isNotBlank() && password.isNotBlank(),
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                busy = true; error = null
                                scope.launch {
                                    try {
                                        state.signInLocal(cur.serverUrl, email.trim(), password)
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        onDismiss()
                                    } catch (err: Throwable) {
                                        error = err.message ?: "登录失败，请检查邮箱或密码。"
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                        )
                    }
                }

                is ManualStep.DeviceFlowBrowser -> {
                    // Strictly manual browser opening (NEVER auto-open Chrome Custom Tabs on appear, per playbook §5.2).
                    LaunchedEffect(cur.started.deviceCode) {
                        var waitSec = cur.started.interval.coerceAtLeast(2)
                        while (isActive) {
                            delay(waitSec * 1000L)
                            try {
                                when (val out = state.auth.pollDeviceFlow(cur.serverUrl, cur.started.deviceCode)) {
                                    is DeviceFlowPollOutcome.Pending -> waitSec = out.intervalSeconds.coerceAtLeast(2)
                                    is DeviceFlowPollOutcome.Approved -> {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        step = ManualStep.Success
                                        return@LaunchedEffect
                                    }
                                    DeviceFlowPollOutcome.Denied -> {
                                        error = "浏览器端取消或拒绝了授权请求。"
                                        return@LaunchedEffect
                                    }
                                    DeviceFlowPollOutcome.Expired -> {
                                        error = "授权码已过期，请返回重试。"
                                        return@LaunchedEffect
                                    }
                                }
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Throwable) {
                                // Keep polling smoothly across brief network hiccups while user completes browser auth.
                            }
                        }
                    }

                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AAText(
                            "点击下方按钮在浏览器中完成登录并核对授权码，完成后返回本应用即可自动进入工作台。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )

                        Box(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(20.dp))
                                .background(c.sheetCard)
                                .padding(vertical = 20.dp, horizontal = 16.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText(
                                cur.started.userCode,
                                font = AAFont(32f, 38f, 700),
                                color = c.label,
                                mono = true,
                            )
                        }

                        GlassButton(
                            title = "打开浏览器授权",
                            symbol = "ExternalLink",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                CustomTabsLauncher.open(context, cur.started.verificationUriComplete, darkTheme = dark)
                            },
                        )

                        if (error == null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                AASpinner(14.dp)
                                AAText("等待浏览器完成授权…", font = AAFonts.footnote, color = c.secondaryLabel)
                            }
                        } else {
                            AAText(error!!, font = AAFonts.footnote, color = c.red, align = TextAlign.Center)
                            GlassButton(
                                title = "重试",
                                modifier = Modifier.fillMaxWidth(),
                                onClick = { scope.launch { probeAndRoute(cur.serverUrl) } },
                            )
                        }
                    }
                }

                ManualStep.Success -> {
                    AuthResultCard(
                        title = "登录成功",
                        message = "这台设备已完成登录，进入工作台即可开始使用。",
                        buttonTitle = "进入工作台",
                        symbol = "CircleCheck",
                        symbolTint = c.green,
                        loading = busy,
                        onAction = {
                            if (busy) return@AuthResultCard
                            busy = true
                            scope.launch {
                                state.enterSignedInWorkspace()
                                busy = false
                                onDismiss()
                            }
                        },
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
fun PrivacyPolicySheet(
    visible: Boolean,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        SheetHeader(title = "隐私政策") { onDismiss() }
        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            PrivacySection(
                "本地凭证与加密隔离",
                "账号令牌、设备 X25519 私钥和公钥钉扎仅保存在本机 Android Keystore 加密存储中，绝不写入网页存储或离开设备。",
            )
            PrivacySection(
                "端到端加密设备",
                "开启端到端加密并完成 8 位安全码配对后，对话正文、命令与文件内容仅在你的手机和工作电脑之间加密传输，中转服务器与推送通道均无法读取正文。",
            )
            PrivacySection(
                "推送通知与权限",
                "仅在你明确授权开启推送通知且服务器支持时才初始化推送服务；相机权限仅在你主动点击「扫码登录」或拍照附件时申请，不进行后台采集。",
            )
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun PrivacySection(title: String, body: String) {
    val c = AA.colors
    Column(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(20.dp))
            .background(c.sheetCard)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        AAText(title, font = AAFonts.headline, color = c.label)
        AAText(body, font = AAFonts.subheadline, color = c.secondaryLabel)
    }
}

private suspend fun probeServerWithFallback(state: AppState, rawInput: String): Pair<String, AuthConfigResponse> {
    val cleaned = rawInput.trim().trimEnd('/').let { s ->
        if (s.startsWith("http://", true) || s.startsWith("https://", true)) s else "https://$s"
    }
    return try {
        cleaned to state.auth.probeConfig(cleaned)
    } catch (firstErr: Throwable) {
        if (!cleaned.endsWith("/api/control")) {
            val alt = "$cleaned/api/control"
            runCatching { alt to state.auth.probeConfig(alt) }.getOrElse { throw firstErr }
        } else {
            throw firstErr
        }
    }
}

@Composable
internal fun NativeField(
    label: String,
    value: String,
    placeholder: String,
    secret: Boolean = false,
    onChange: (String) -> Unit,
) {
    val c = AA.colors
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        AAText(label, font = AAFonts.footnote, color = c.secondaryLabel)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(14.dp))
                .background(c.fillTertiary)
                .padding(horizontal = 14.dp, vertical = 13.dp),
        ) {
            if (value.isEmpty()) {
                AAText(placeholder, font = AAFonts.body, color = c.tertiaryLabel)
            }
            BasicTextField(
                value = value,
                onValueChange = onChange,
                singleLine = true,
                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                textStyle = AAFonts.body.style(color = c.label),
                cursorBrush = SolidColor(c.label),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
