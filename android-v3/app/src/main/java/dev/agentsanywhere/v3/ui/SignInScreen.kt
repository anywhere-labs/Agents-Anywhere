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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.AuthConfigResponse
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.continuousRect
import kotlinx.coroutines.launch

/**
 * Layer-1 Native Sign-In Screen:
 * - Probes `GET /auth/config` to detect `local` vs `oidc`
 * - Local email/password login + OIDC Chrome Custom Tabs login
 * - Explicit privacy consent toggle for JPush compliance.
 */
@Composable
fun SignInScreen(state: AppState) {
    val c = AA.colors
    val dark = LocalDark.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var serverUrl by remember { mutableStateOf("https://web.agents-anywhere.com") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var config by remember { mutableStateOf<AuthConfigResponse?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Box(
        Modifier
            .fillMaxSize()
            .background(c.background)
            .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.navigationBars).union(WindowInsets.ime)),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier
                .widthIn(max = 420.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp, vertical = 32.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            AAWordmark()
            AAText("连接到你的 Agents Anywhere 控制面，随时掌控远程工作设备。", font = AAFonts.subheadline, color = c.secondaryLabel)

            Spacer(Modifier.height(4.dp))
            NativeField("服务器地址", serverUrl, "https://your-server.example") { serverUrl = it; config = null }

            if (config == null) {
                GlassButton(
                    title = if (busy) "检测中…" else "继续",
                    prominent = true,
                    enabled = !busy && serverUrl.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        busy = true; error = null
                        scope.launch {
                            try {
                                config = state.auth.probeConfig(serverUrl)
                            } catch (err: Throwable) {
                                error = err.message ?: "无法连接该服务器"
                            } finally {
                                busy = false
                            }
                        }
                    },
                )
            } else {
                val cfg = config!!
                if (cfg.oauthEnabled || cfg.authMode == "oidc") {
                    GlassButton(
                        title = cfg.oauthProviderLabel?.let { "使用 $it 登录" } ?: "使用单点登录 (OIDC)",
                        symbol = "Globe",
                        prominent = cfg.authMode == "oidc",
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            busy = true; error = null
                            scope.launch {
                                try {
                                    state.launchOidc(context, serverUrl, darkTheme = dark)
                                } catch (err: Throwable) {
                                    error = err.message ?: "启动浏览器登录失败"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                    )
                }

                if (cfg.authMode != "oidc") {
                    NativeField("邮箱", email, "you@example.com") { email = it }
                    NativeField("密码", password, "输入密码", secret = true) { password = it }
                    GlassButton(
                        title = if (busy) "登录中…" else "登录",
                        prominent = true,
                        enabled = !busy && email.isNotBlank() && password.isNotBlank(),
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            busy = true; error = null
                            scope.launch {
                                try {
                                    state.signInLocal(serverUrl, email.trim(), password)
                                } catch (err: Throwable) {
                                    error = err.message ?: "登录失败"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                    )
                }
            }

            // Explicit privacy consent toggle (JPush SDK remains dormant until consented)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(16.dp))
                    .background(c.groupedFill)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    AAText("允许消息推送通知", font = AAFonts.subheadline, color = c.label)
                    AAText("同意后可接收审批与对话提醒；加密设备的通知不包含消息正文。", font = AAFonts.caption, color = c.secondaryLabel)
                }
                AASwitch(checked = state.privacyConsented) { checked ->
                    if (checked) state.grantPrivacyConsent() else state.updatePushEnabled(false)
                }
            }

            if (busy) {
                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { AASpinner(18.dp) }
            }
            error?.let {
                AAText(it, font = AAFonts.footnote, color = c.red)
            }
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
                textStyle = TextStyle(color = c.label, fontSize = 16.sp),
                cursorBrush = SolidColor(c.label),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
