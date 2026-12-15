package dev.agentsanywhere.v3.ui

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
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
import androidx.compose.ui.viewinterop.AndroidView
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.AuthConfigResponse
import dev.agentsanywhere.v3.core.auth.DeviceAuthStartResponse
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.SheetInlineRootHeader
import dev.agentsanywhere.v3.design.SheetSubpageHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.net.URI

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

    val signInBackdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null

    Box(Modifier.fillMaxSize().background(c.background)) {
        Box(
            Modifier
                .fillMaxSize()
                .let { if (signInBackdrop != null) it.layerBackdrop(signInBackdrop) else it }
                .background(c.background),
        )
        CompositionLocalProvider(LocalWebBackdrop provides signInBackdrop) {
            Box(
                Modifier
                    .fillMaxSize()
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
                        GlassButton(
                            title = "内网直连（免登录）",
                            symbol = "Wifi",
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { state.enterLanOnlyMode(openAddIfEmpty = true) },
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
    var browserSheetUrl by remember(visible) { mutableStateOf<String?>(null) }
    val stack = remember(visible) { mutableStateListOf<ManualStep>(ManualStep.Chooser) }
    val step = stack.lastOrNull() ?: ManualStep.Chooser

    // 1:1 iOS `SignInView.swift`: Chooser starts compact (`[.medium, .large]`), pushed steps expand to full-height only.
    AASheet(
        visible = visible,
        onDismiss = onDismiss,
        allowsLarge = true,
        allowsMedium = step == ManualStep.Chooser,
        initialLarge = step != ManualStep.Chooser,
    ) {
        val c = AA.colors
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()

        var serverInput by remember(visible) { mutableStateOf("") }
        var email by remember(visible) { mutableStateOf("") }
        var password by remember(visible) { mutableStateOf("") }
        var busy by remember(visible) { mutableStateOf(false) }
        var error by remember(visible) { mutableStateOf<String?>(null) }

        fun push(next: ManualStep) {
            error = null
            stack.add(next)
        }

        fun pop() {
            if (stack.size > 1) {
                error = null
                stack.removeAt(stack.lastIndex)
            }
        }

        BackHandler(enabled = stack.size > 1 && browserSheetUrl == null && step != ManualStep.Success) { pop() }

        suspend fun probeAndRoute(rawUrl: String) {
            busy = true
            error = null
            try {
                val (resolvedUrl, cfg) = probeServerWithFallback(state, rawUrl)
                if (cfg.authMode == "oidc") {
                    val started = state.auth.startDeviceFlow(resolvedUrl, state.deviceLabel)
                    push(ManualStep.DeviceFlowBrowser(resolvedUrl, started))
                } else {
                    push(ManualStep.Credentials(resolvedUrl, cfg))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                error = err.message ?: "无法连接到该服务器，请检查地址和网络连接后重试。"
            } finally {
                busy = false
            }
        }

        // Active Device Flow polling hoisted above `AASheetNavStack` so credentials exchange ALWAYS
        // closes `InAppAuthBrowserSheet` immediately and pushes `ManualStep.Success`.
        val activeDeviceFlow = step as? ManualStep.DeviceFlowBrowser
        LaunchedEffect(activeDeviceFlow?.started?.deviceCode) {
            val flow = activeDeviceFlow ?: return@LaunchedEffect
            var waitSec = flow.started.interval.coerceAtLeast(2)
            while (isActive) {
                delay(waitSec * 1000L)
                try {
                    when (val out = state.auth.pollDeviceFlow(flow.serverUrl, flow.started.deviceCode)) {
                        is DeviceFlowPollOutcome.Pending -> waitSec = out.intervalSeconds.coerceAtLeast(2)
                        is DeviceFlowPollOutcome.Approved -> {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            if (browserSheetUrl != null) {
                                // Actively dismiss the in-app browser sheet as soon as credentials are exchanged (1:1 iOS `SignInView.swift:903`).
                                browserSheetUrl = null
                                delay(380L)
                            }
                            push(ManualStep.Success)
                            return@LaunchedEffect
                        }
                        DeviceFlowPollOutcome.Denied -> {
                            browserSheetUrl = null
                            error = "浏览器端取消或拒绝了授权请求。"
                            return@LaunchedEffect
                        }
                        DeviceFlowPollOutcome.Expired -> {
                            browserSheetUrl = null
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

        AASheetNavStack(
            currentPage = step,
            depth = stack.size - 1,
            onClose = onDismiss,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { cur ->
            val title = when (cur) {
                ManualStep.Chooser -> "手动登录"
                ManualStep.SelfHosted -> "自托管服务器"
                is ManualStep.Credentials -> "登录账号"
                is ManualStep.DeviceFlowBrowser -> "在浏览器中确认"
                ManualStep.Success -> "登录成功"
            }
            if (cur == ManualStep.Chooser || cur == ManualStep.Success) {
                SheetInlineRootHeader(title = title)
            } else {
                SheetSubpageHeader(title = title, onBack = ::pop)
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
                when (cur) {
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
                                onClick = { push(ManualStep.SelfHosted) },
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
                                                push(ManualStep.DeviceFlowBrowser(cur.serverUrl, started))
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (err: Throwable) {
                                                // Fallback to classic OIDC redirect inside the in-app browser Sheet
                                                try {
                                                    browserSheetUrl = state.prepareOidcAuthorizeUrl(cur.serverUrl)
                                                } catch (e: CancellationException) {
                                                    throw e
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
                                        } catch (e: CancellationException) {
                                            throw e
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
                        // Strictly manual browser opening inside an in-app Sheet (1:1 iOS `InAppSafariSheet`).
                        Column(
                            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(18.dp),
                        ) {
                            AAText(
                                "核对下方确认码并在应用内浏览器中批准登录，换到凭据后将自动关闭浏览器并返回。",
                                font = AAFonts.subheadline,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )

                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard)
                                    .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .padding(horizontal = 20.dp, vertical = 18.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                AAText("确认码", font = AAFonts.subheadline, weight = 600, color = c.secondaryLabel)
                                AAText(
                                    cur.started.userCode,
                                    font = AAFont(32f, 38f, 700),
                                    color = c.label,
                                    mono = true,
                                )
                            }

                            GlassButton(
                                title = "打开浏览器继续登录",
                                symbol = "Globe",
                                prominent = true,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    val target = cur.started.verificationUriComplete.ifBlank { cur.started.verificationUri }
                                    browserSheetUrl = target
                                },
                            )

                            if (error == null) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    AASpinner(14.dp)
                                    AAText("正在等待浏览器完成授权…", font = AAFonts.footnote, color = c.secondaryLabel)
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

    // In-App Auth Browser Sheet (1:1 iOS `InAppSafariSheet`): automatically dismissed as soon as
    // RFC 8628 polling exchanges credentials OR an OIDC `agents-anywhere://auth/callback` redirect arrives.
    InAppAuthBrowserSheet(
        url = browserSheetUrl,
        onOAuthCallback = { uri ->
            browserSheetUrl = null
            state.handleDeepLink(uri)
            onDismiss()
        },
        onDismiss = { browserSheetUrl = null },
    )
}

/**
 * Isolated in-app browser Sheet for browser authorization flows (RFC 8628 Device Flow & OIDC).
 * - Runs completely separate from `WebViewPool` (zero JS bridge / zero `aa.native/3` exposure).
 * - Closes automatically when credentials are obtained or when `agents-anywhere://auth/callback` fires.
 * - Includes an external Chrome Custom Tabs button (`ExternalLink`) for providers that mandate system browser / Passkeys.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun InAppAuthBrowserSheet(
    url: String?,
    onOAuthCallback: (Uri) -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(
        visible = url != null,
        onDismiss = onDismiss,
        allowsLarge = true,
        initialLarge = true,
    ) {
        val initialUrl = url ?: return@AASheet
        val c = AA.colors
        val dark = LocalDark.current
        val context = LocalContext.current

        var currentUrl by remember(initialUrl) { mutableStateOf(initialUrl) }
        var loadProgress by remember(initialUrl) { mutableIntStateOf(0) }
        var isLoading by remember(initialUrl) { mutableStateOf(true) }
        var webViewRef by remember(initialUrl) { mutableStateOf<WebView?>(null) }

        val hostLabel = remember(currentUrl) {
            runCatching { URI(currentUrl).host?.takeIf { it.isNotBlank() } }.getOrNull() ?: "浏览器授权"
        }
        val isHttps = currentUrl.startsWith("https://", ignoreCase = true)
        val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp

        Column(Modifier.fillMaxSize()) {
            // Native Liquid Glass Sheet Browser Bar: `[×]` | `[🔒 host]` | `[↻ | ↗]`
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(top = grabberTop, start = 16.dp, end = 16.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GlassCircleButton(
                    symbol = "X",
                    label = "关闭浏览器",
                    iconSize = AAMetrics.sheetCloseIcon,
                    onClick = onDismiss,
                )
                Row(
                    Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                ) {
                    if (isHttps) {
                        AASymbol("Lock", size = 12.dp, tint = c.secondaryLabel)
                    }
                    AAText(hostLabel, font = AAFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                }
                GlassToolbarGroup { interaction ->
                    GlassToolbarAction("RefreshCw", "刷新页面", interaction, iconSize = 18.dp) {
                        webViewRef?.reload()
                    }
                    GlassToolbarAction("ExternalLink", "在外部浏览器打开", interaction, iconSize = 18.dp) {
                        CustomTabsLauncher.open(context, currentUrl, darkTheme = dark)
                    }
                }
            }

            // Thin linear load progress bar
            Box(Modifier.fillMaxWidth().height(2.dp).background(c.separator)) {
                if (isLoading && loadProgress in 1..99) {
                    Box(
                        Modifier
                            .fillMaxWidth(loadProgress / 100f)
                            .height(2.dp)
                            .background(c.label.copy(alpha = 0.72f)),
                    )
                }
            }

            DisposableEffect(initialUrl) {
                onDispose {
                    webViewRef?.apply {
                        stopLoading()
                        loadUrl("about:blank")
                        destroy()
                    }
                    webViewRef = null
                }
            }

            AndroidView(
                modifier = Modifier.fillMaxWidth().weight(1f).windowInsetsPadding(WindowInsets.ime),
                factory = { ctx ->
                    WebView(ctx).apply {
                        setBackgroundColor(if (dark) 0xFF000000.toInt() else 0xFFFFFFFF.toInt())
                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = true
                        settings.useWideViewPort = true
                        settings.loadWithOverviewMode = true
                        // Strip Android `; wv)` token so standard OAuth UIs render normally inside the auth sheet
                        settings.userAgentString = settings.userAgentString.replace("; wv)", ")")
                        CookieManager.getInstance().setAcceptCookie(true)
                        CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                        webChromeClient = object : WebChromeClient() {
                            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                loadProgress = newProgress
                                isLoading = newProgress < 100
                            }
                        }
                        webViewClient = object : WebViewClient() {
                            override fun onPageStarted(view: WebView?, pageUrl: String?, favicon: Bitmap?) {
                                if (!pageUrl.isNullOrBlank()) currentUrl = pageUrl
                                isLoading = true
                            }

                            override fun onPageFinished(view: WebView?, pageUrl: String?) {
                                if (!pageUrl.isNullOrBlank()) currentUrl = pageUrl
                                isLoading = false
                            }

                            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                val target = request?.url ?: return false
                                val scheme = target.scheme?.lowercase()
                                if (scheme == "agents-anywhere" && target.host == "auth" && target.path?.startsWith("/callback") == true) {
                                    onOAuthCallback(target)
                                    return true
                                }
                                if (scheme != "http" && scheme != "https") {
                                    // Hand off external app schemes / Passkey intents safely without crashing WebView
                                    return true
                                }
                                return false
                            }
                        }
                        webViewRef = this
                        loadUrl(initialUrl)
                    }
                },
            )
        }
    }
}

@Composable
fun PrivacyPolicySheet(
    visible: Boolean,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = false, initialLarge = true) {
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
    val result = try {
        cleaned to state.auth.probeConfig(cleaned)
    } catch (firstErr: Throwable) {
        if (!cleaned.endsWith("/api/control")) {
            val alt = "$cleaned/api/control"
            runCatching { alt to state.auth.probeConfig(alt) }.getOrElse { throw firstErr }
        } else {
            throw firstErr
        }
    }
    state.recordServerWebOrigin(result.first, result.second.webOrigin)
    return result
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
