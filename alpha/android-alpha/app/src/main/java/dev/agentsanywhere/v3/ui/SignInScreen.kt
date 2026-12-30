package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.auth.AuthConfigResponse
import dev.agentsanywhere.v3.core.auth.DeviceAuthStartResponse
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.stores.WorkspaceStore
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.GlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalSheetCornerMetrics
import dev.anywherelabs.uikit.LocalSheetNotifyDismissing
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.SheetInlineRootHeader
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.GlassTextField
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.NavigationStack
import dev.anywherelabs.uikit.NavigationStackState
import dev.anywherelabs.uikit.SheetNavigationStack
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

private val anywhereCloudUrl: String
    get() = AppChannelConfig.current.defaultServerUrl

/**
 * 1:1 Android counterpart to iOS `SignInView.swift`:
 * - Clean centered brand lockup (`AAWordmark(42f)` + `"将这台设备连接到你的工作区。"`)
 * - Primary prominent Liquid Glass CTA: **`扫码登录`** (`ScanQrCode`) → [QrCodeLoginSheet]
 * - Secondary Liquid Glass CTA: **`手动登录`** (`Link`) → [ManualLoginSheet] (Anywhere Cloud / Self-hosted + RFC 8628 + Local)
 * - Bottom safe-area link: **`隐私政策`** → [PrivacyPolicySheet].
 */
@Composable
fun SignInScreen(
    glass: GlassSettings,
    debugInitialSheet: String? = null,
) {
    val assembly = LocalAppShell.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    var activeSheet by remember(debugInitialSheet) {
        mutableStateOf<ActiveSignInSheet?>(
            when (debugInitialSheet) {
                "qr" -> ActiveSignInSheet.Qr()
                "qr_confirm" -> ActiveSignInSheet.Qr(
                    debugConfirm = MobileLoginPayload(
                        serverUrl = anywhereCloudUrl,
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

    val stack = remember(debugInitialSheet) {
        val initialPages = when (debugInitialSheet) {
            "onboarding" -> listOf(UnauthPage.Welcome)
            "onboarding_glass" -> listOf(UnauthPage.Welcome, UnauthPage.LiquidGlass)
            "onboarding_complete" -> if (glass.supported) {
                listOf(UnauthPage.Welcome, UnauthPage.LiquidGlass, UnauthPage.Complete)
            } else {
                listOf(UnauthPage.Welcome, UnauthPage.Complete)
            }
            null -> if (settings.onboardingCompleted) listOf(UnauthPage.SignIn) else listOf(UnauthPage.Welcome)
            else -> listOf(UnauthPage.SignIn)
        }
        NavigationStackState(initialPages)
    }

    fun finishToSignIn() {
        settings.completeOnboarding()
        stack.pushAsRoot(UnauthPage.SignIn)
    }

    fun skipOnboarding() {
        if (stack.backStack.firstOrNull() == UnauthPage.SignIn) {
            stack.popToRoot()
        } else {
            finishToSignIn()
        }
    }

    NavigationStack(
        stack = stack,
        modifier = Modifier.fillMaxSize(),
        backgroundColor = c.background,
    ) { page ->
        when (page) {
            UnauthPage.Welcome -> OnboardingWelcomePage(
                canGoBack = stack.canPop,
                onBack = { stack.pop() },
                onContinue = {
                    stack.push(if (glass.supported) UnauthPage.LiquidGlass else UnauthPage.Complete)
                },
                onSkip = ::skipOnboarding,
            )

            UnauthPage.LiquidGlass -> OnboardingLiquidGlassPage(
                glass = glass,
                onBack = { stack.pop() },
                onContinue = { stack.push(UnauthPage.Complete) },
                onSkip = ::skipOnboarding,
            )

            UnauthPage.Complete -> OnboardingCompletePage(
                supportsLiquidGlass = glass.supported,
                onBack = { stack.pop() },
                onConnect = ::finishToSignIn,
            )

            UnauthPage.SignIn -> Box(
                Modifier
                    .fillMaxSize()
                    .background(c.background)
                    .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.navigationBars)),
            ) {
                // Centered Welcome Lockup + G2 Continuous Liquid Glass Action Capsules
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
                        UIKitText(
                            l10n("将这台设备连接到你的工作区。"),
                            font = UIKitFonts.body,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                    }

                    Column(
                        Modifier.widthIn(max = 340.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        GlassButton(
                            title = l10n("扫码登录"),
                            symbol = "ScanQrCode",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { activeSheet = ActiveSignInSheet.Qr() },
                        )
                        GlassButton(
                            title = l10n("手动登录"),
                            symbol = "Link",
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { activeSheet = ActiveSignInSheet.Manual },
                        )
                        GlassButton(
                            title = l10n("在局域网内使用"),
                            symbol = "Wifi",
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { assembly.lanUiActions.openAddLanDeviceSheet(fromSignIn = true) },
                        )
                    }
                }

                // Bottom safe-area links: Replay Onboarding + Privacy Policy
                Row(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        Modifier
                            .height(44.dp)
                            .pressable(Press.Dim) { stack.push(UnauthPage.Welcome) }
                            .padding(horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitText(l10n("新手指引"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                    }
                    Box(
                        Modifier
                            .height(44.dp)
                            .pressable(Press.Dim) { activeSheet = ActiveSignInSheet.Privacy }
                            .padding(horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitText(l10n("隐私政策"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                    }
                }
            }
        }
    }

    val qrSheet = activeSheet as? ActiveSignInSheet.Qr
    QrCodeLoginSheet(
        visible = qrSheet != null,
        initialConfirmPayload = qrSheet?.debugConfirm,
        onDismiss = { activeSheet = null },
    )

    ManualLoginSheet(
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
    visible: Boolean,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val scope = rememberCoroutineScope()
    var browserSheetUrl by remember(visible) { mutableStateOf<String?>(null) }
    val stack = remember(visible) { NavigationStackState<ManualStep>(listOf(ManualStep.Chooser)) }
    val step = stack.current

    val handleManualDismiss: () -> Unit = {
        if (step == ManualStep.Success) {
            scope.launch {
                workspace.enterSignedInWorkspace()
                onDismiss()
            }
        } else {
            onDismiss()
        }
    }

    // 1:1 iOS `SignInView.swift`: Chooser starts compact (`[.medium, .large]`), pushed steps expand to full-height only.
    ModalSheet(
        visible = visible,
        onDismiss = handleManualDismiss,
        allowsLarge = true,
        allowsMedium = step == ManualStep.Chooser,
        initialLarge = step != ManualStep.Chooser,
    ) {
        val c = UIKit.colors
        val haptics = LocalHapticFeedback.current

        var serverInput by remember(visible) { mutableStateOf("") }
        var email by remember(visible) { mutableStateOf("") }
        var password by remember(visible) { mutableStateOf("") }
        var busy by remember(visible) { mutableStateOf(false) }
        var error by remember(visible) { mutableStateOf<String?>(null) }

        fun push(next: ManualStep) {
            error = null
            stack.push(next)
        }

        fun pop() {
            if (stack.canPop) {
                error = null
                stack.pop()
            }
        }

        BackHandler(enabled = stack.canPop && browserSheetUrl == null && step != ManualStep.Success) { pop() }

        suspend fun probeAndRoute(rawUrl: String) {
            busy = true
            error = null
            try {
                val (resolvedUrl, cfg) = probeServerWithFallback(workspace, rawUrl)
                if (cfg.authMode == "oidc") {
                    val started = kernel.auth.startDeviceFlow(resolvedUrl, DeviceTopologyCoordinator.deviceLabel())
                    push(ManualStep.DeviceFlowBrowser(resolvedUrl, started))
                } else {
                    push(ManualStep.Credentials(resolvedUrl, cfg))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                error = err.message ?: l10n("无法连接到该服务器，请检查地址和网络连接后重试。")
            } finally {
                busy = false
            }
        }

        // Active Device Flow polling hoisted above `SheetNavigationStack` so credentials exchange ALWAYS
        // closes `InAppAuthBrowserSheet` immediately and pushes `ManualStep.Success`.
        val activeDeviceFlow = step as? ManualStep.DeviceFlowBrowser
        LaunchedEffect(activeDeviceFlow?.started?.deviceCode) {
            val flow = activeDeviceFlow ?: return@LaunchedEffect
            var waitSec = flow.started.interval.coerceAtLeast(2)
            while (isActive) {
                delay(waitSec * 1000L)
                try {
                    when (
                        val out = workspace.pollDeviceFlow(
                            serverUrl = flow.serverUrl,
                            deviceCode = flow.started.deviceCode,
                            activateImmediately = false,
                        )
                    ) {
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
                            error = l10n("浏览器端取消或拒绝了授权请求。")
                            return@LaunchedEffect
                        }
                        DeviceFlowPollOutcome.Expired -> {
                            browserSheetUrl = null
                            error = l10n("授权码已过期，请返回重试。")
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

        SheetNavigationStack(
            stack = stack,
            onClose = handleManualDismiss,
            handleSystemBack = false,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { cur ->
            val title = when (cur) {
                ManualStep.Chooser -> l10n("手动登录")
                ManualStep.SelfHosted -> l10n("自托管服务器")
                is ManualStep.Credentials -> l10n("登录账号")
                is ManualStep.DeviceFlowBrowser -> l10n("在浏览器中确认")
                ManualStep.Success -> ""
            }
            if (cur == ManualStep.Chooser) {
                SheetInlineRootHeader(title = title)
            } else if (cur == ManualStep.Success) {
                SheetInlineRootHeader(title = "")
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
                            UIKitText(
                                l10n("选择官方服务，或输入你的自托管服务器地址。"),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                            )
                            GlassButton(
                                title = if (busy) l10n("正在连接 Anywhere Cloud…") else l10n("连接 Anywhere Cloud"),
                                symbol = "Cloud",
                                prominent = true,
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = { scope.launch { probeAndRoute(anywhereCloudUrl) } },
                            )
                            GlassButton(
                                title = l10n("连接自托管服务器"),
                                symbol = "Server",
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = { push(ManualStep.SelfHosted) },
                            )
                            if (busy) {
                                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { UIKitSpinner(18.dp) }
                            }
                            error?.let {
                                UIKitText(it, font = UIKitFonts.footnote, color = c.red)
                            }
                        }
                    }

                    ManualStep.SelfHosted -> {
                        Column(
                            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            UIKitText(
                                l10n("输入自托管服务的访问地址，支持直接填写主域名。"),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                            )
                            GlassTextField(
                                label = l10n("服务器地址"),
                                value = serverInput,
                                onValueChange = { serverInput = it; error = null },
                                placeholder = "https://aa.example.com",
                                containerColor = c.fillTertiary,
                                borderColor = Color.Transparent,
                            )
                            error?.let { UIKitText(it, font = UIKitFonts.footnote, color = c.red) }
                            GlassButton(
                                title = if (busy) l10n("正在检测服务器…") else l10n("继续"),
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
                            UIKitText(cur.serverUrl, font = UIKitFonts.footnote, color = c.secondaryLabel, mono = true)

                            if (cur.config.oauthEnabled) {
                                GlassButton(
                                    title = cur.config.oauthProviderLabel?.let { l10n("使用 {0} 浏览器登录", it) } ?: l10n("使用浏览器单点登录"),
                                    symbol = "Globe",
                                    enabled = !busy,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = {
                                        busy = true; error = null
                                        scope.launch {
                                            try {
                                                val started = kernel.auth.startDeviceFlow(cur.serverUrl, DeviceTopologyCoordinator.deviceLabel())
                                                push(ManualStep.DeviceFlowBrowser(cur.serverUrl, started))
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (err: Throwable) {
                                                // Fallback to classic OIDC redirect inside the in-app browser Sheet
                                                try {
                                                    browserSheetUrl = navigation.prepareOidcAuthorizeUrl(cur.serverUrl)
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (oidcErr: Throwable) {
                                                    error = oidcErr.message ?: err.message ?: l10n("启动浏览器登录失败")
                                                }
                                            } finally {
                                                busy = false
                                            }
                                        }
                                    },
                                )
                            }

                            GlassTextField(
                                label = l10n("邮箱"),
                                value = email,
                                onValueChange = { email = it; error = null },
                                placeholder = "you@example.com",
                                containerColor = c.fillTertiary,
                                borderColor = Color.Transparent,
                            )
                            GlassTextField(
                                label = l10n("密码"),
                                value = password,
                                onValueChange = { password = it; error = null },
                                placeholder = l10n("输入密码"),
                                containerColor = c.fillTertiary,
                                borderColor = Color.Transparent,
                                visualTransformation = PasswordVisualTransformation(),
                            )
                            error?.let { UIKitText(it, font = UIKitFonts.footnote, color = c.red) }
                            GlassButton(
                                title = if (busy) l10n("正在登录…") else l10n("登录"),
                                prominent = true,
                                enabled = !busy && email.isNotBlank() && password.isNotBlank(),
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    busy = true; error = null
                                    scope.launch {
                                        try {
                                            workspace.signInLocal(cur.serverUrl, email.trim(), password)
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            onDismiss()
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (err: Throwable) {
                                            error = err.message ?: l10n("登录失败，请检查邮箱或密码。")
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
                            UIKitText(
                                l10n("核对下方确认码并在应用内浏览器中批准登录，换到凭据后将自动关闭浏览器并返回。"),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )

                            GroupedSection {
                                Column(
                                    Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 18.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    UIKitText(l10n("确认码"), font = UIKitFonts.subheadline, weight = 600, color = c.secondaryLabel)
                                    UIKitText(
                                        cur.started.userCode,
                                        font = UIKitFont(32f, 38f, 700),
                                        color = c.label,
                                        mono = true,
                                    )
                                }
                            }

                            GlassButton(
                                title = l10n("打开浏览器继续登录"),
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
                                    UIKitSpinner(14.dp)
                                    UIKitText(l10n("正在等待浏览器完成授权…"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                                }
                            } else {
                                UIKitText(error!!, font = UIKitFonts.footnote, color = c.red, align = TextAlign.Center)
                                GlassButton(
                                    title = l10n("重试"),
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = { scope.launch { probeAndRoute(cur.serverUrl) } },
                                )
                            }
                        }
                    }

                    ManualStep.Success -> {
                        AuthResultCard(
                            title = l10n("登录成功"),
                            message = l10n("这台设备已完成登录，进入工作台即可开始使用。"),
                            buttonTitle = l10n("进入工作台"),
                            symbol = "CircleCheck",
                            symbolTint = c.green,
                            loading = busy,
                            onAction = {
                                if (busy) return@AuthResultCard
                                busy = true
                                scope.launch {
                                    workspace.enterSignedInWorkspace()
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
            navigation.handleDeepLink(
                uri = uri,
                onOpenLanPairing = { assembly.lanUiActions.openAddLanDeviceSheet(initialUri = it) },
                onOpenShareInvite = { token, origin -> navigation.openShareInvite(token, origin, workspace.isSignedInCloud) },
            )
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
    ModalSheet(
        visible = url != null,
        onDismiss = onDismiss,
        allowsLarge = true,
        initialLarge = true,
    ) {
        val initialUrl = url ?: return@ModalSheet
        val notifyDismissing = LocalSheetNotifyDismissing.current
        val c = UIKit.colors
        val dark = LocalDark.current
        val context = LocalContext.current

        var currentUrl by remember(initialUrl) { mutableStateOf(initialUrl) }
        var loadProgress by remember(initialUrl) { mutableIntStateOf(0) }
        var isLoading by remember(initialUrl) { mutableStateOf(true) }
        var webViewRef by remember(initialUrl) { mutableStateOf<WebView?>(null) }

        val hostLabel = remember(currentUrl) {
            runCatching { URI(currentUrl).host?.takeIf { it.isNotBlank() } }.getOrNull() ?: l10n("浏览器授权")
        }
        val isHttps = currentUrl.startsWith("https://", ignoreCase = true)
        val sheetCorners = LocalSheetCornerMetrics.current

        Column(Modifier.fillMaxSize()) {
            // Native Liquid Glass Sheet Browser Bar: `[×]` | `[🔒 host]` | `[↻ | ↗]`
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(
                        top = sheetCorners.topInset,
                        start = sheetCorners.startInset,
                        end = sheetCorners.endInset,
                        bottom = 8.dp,
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GlassCircleButton(
                    symbol = "X",
                    label = l10n("关闭浏览器"),
                    iconSize = UIKitMetrics.sheetCloseIcon,
                    onClick = {
                        notifyDismissing?.invoke()
                        onDismiss()
                    },
                )
                Row(
                    Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                ) {
                    if (isHttps) {
                        UIKitSymbol("Lock", size = 12.dp, tint = c.secondaryLabel)
                    }
                    UIKitText(hostLabel, font = UIKitFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                }
                GlassToolbarGroup { interaction ->
                    GlassToolbarAction("RefreshCw", l10n("刷新页面"), interaction, iconSize = 18.dp) {
                        webViewRef?.reload()
                    }
                    GlassToolbarAction("ExternalLink", l10n("在外部浏览器打开"), interaction, iconSize = 18.dp) {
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
                                if (AppChannelConfig.current.acceptsUrlScheme(scheme) && target.host == "auth" && target.path?.startsWith("/callback") == true) {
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
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = false, initialLarge = true) {
        SheetHeader(title = l10n("隐私政策")) { onDismiss() }
        InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f), sectionSpacing = 14.dp) {
            PrivacySection(
                l10n("本地凭证与加密隔离"),
                l10n("登录凭据、本机加密密钥与已配对设备信任记录仅保存在系统安全存储中，不会同步到云端或离开这台手机。"),
            )
            PrivacySection(
                l10n("端到端加密设备"),
                l10n("开启端到端加密并完成 8 位安全码配对后，对话正文、命令与文件内容仅在你的手机和工作电脑之间加密传输，中转服务器与推送通道均无法读取正文。"),
            )
            PrivacySection(
                l10n("推送通知与权限"),
                l10n("仅在你明确授权开启推送通知且服务器支持时才初始化推送服务；相机权限仅在你主动点击「扫码登录」或拍照附件时申请，不进行后台采集。"),
            )
        }
    }
}

@Composable
private fun PrivacySection(title: String, body: String) {
    val c = UIKit.colors
    GroupedSection {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            UIKitText(title, font = UIKitFonts.headline, color = c.label)
            UIKitText(body, font = UIKitFonts.subheadline, color = c.secondaryLabel)
        }
    }
}

private suspend fun probeServerWithFallback(workspace: WorkspaceStore, rawInput: String): Pair<String, AuthConfigResponse> {
    val cleaned = rawInput.trim().trimEnd('/').let { s ->
        if (s.startsWith("http://", true) || s.startsWith("https://", true)) s else "https://$s"
    }
    val result = try {
        cleaned to workspace.kernel.auth.probeConfig(cleaned)
    } catch (firstErr: Throwable) {
        if (!cleaned.endsWith("/api/control")) {
            val alt = "$cleaned/api/control"
            runCatching { alt to workspace.kernel.auth.probeConfig(alt) }.getOrElse { throw firstErr }
        } else {
            throw firstErr
        }
    }
    workspace.recordServerWebOrigin(result.first, result.second.webOrigin)
    return result
}
