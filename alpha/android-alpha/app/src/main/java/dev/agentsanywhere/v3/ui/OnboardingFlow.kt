package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.design.AAWordmark
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.pressable

internal enum class UnauthPage {
    Welcome,
    LiquidGlass,
    Complete,
    SignIn,
}

/**
 * Page 1 — Welcome (aligned with web-v3 Onboarding Slide 0: calm editorial typography,
 * generous breathing room, single brand wordmark, primary CTA + quiet Skip).
 */
@Composable
internal fun OnboardingWelcomePage(
    canGoBack: Boolean,
    onBack: () -> Unit,
    onContinue: () -> Unit,
    onSkip: () -> Unit,
) {
    val c = UIKit.colors

    Column(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.navigationBars))
            .padding(horizontal = 24.dp)
            .padding(top = 8.dp, bottom = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        OnboardingTopBar(
            canGoBack = canGoBack,
            onBack = onBack,
            onSkip = onSkip,
        )

        Column(
            Modifier
                .widthIn(max = 440.dp)
                .fillMaxWidth()
                .weight(1f),
        ) {
            Spacer(Modifier.weight(0.85f))

            UIKitText(
                l10n("欢迎来到"),
                font = UIKitFont(34f, 42f, 600),
                weight = 600,
                color = c.label,
            )
            Spacer(Modifier.height(6.dp))
            AAWordmark(fontSize = 40f)
            Spacer(Modifier.height(20.dp))
            UIKitText(
                l10n("与 Agent 共事，更简单的方式。\n随时在手机上连接你的电脑。"),
                font = UIKitFonts.body,
                color = c.secondaryLabel,
            )

            Spacer(Modifier.weight(1.15f))
        }

        GlassButton(
            title = l10n("开始使用"),
            prominent = true,
            modifier = Modifier.widthIn(max = 440.dp).fillMaxWidth(),
            onClick = onContinue,
        )
    }
}

/**
 * Page 2 — Liquid Glass: full-bleed scrollable text & imagery with rubber-band overscroll,
 * floating top header over [TopEdge], floating Composer row over raw scrolling content, and
 * borderless intensity slider + Continue button over [BottomEdge].
 */
@Composable
internal fun OnboardingLiquidGlassPage(
    glass: GlassSettings,
    onBack: () -> Unit,
    onContinue: () -> Unit,
    onSkip: () -> Unit,
) {
    val c = UIKit.colors
    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidGlassShowcaseStage(
        glass = glass,
        topEdgeSafeInset = statusTop + 16.dp,
        bottomEdgeSafeInset = navBottom + 24.dp,
        topChrome = {
            Column(
                Modifier
                    .align(Alignment.TopCenter)
                    .widthIn(max = 460.dp)
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 24.dp)
                    .padding(top = 8.dp, bottom = 6.dp),
            ) {
                OnboardingTopBar(
                    canGoBack = true,
                    onBack = onBack,
                    onSkip = onSkip,
                )
                Column(
                    Modifier.padding(top = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    UIKitText(
                        l10n("液态玻璃"),
                        font = UIKitFont(28f, 34f, 600),
                        weight = 600,
                        color = c.label,
                    )
                    UIKitText(
                        l10n("滑动下方内容，调到你觉得舒服的强度。"),
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                    )
                }
            }
        },
        bottomChrome = {
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .widthIn(max = 460.dp)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 24.dp)
                    .padding(bottom = 20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                LiquidGlassIntensitySlider(
                    glass = glass,
                    showHeader = true,
                    showFootnote = false,
                )
                GlassButton(
                    title = l10n("继续"),
                    prominent = true,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onContinue,
                )
            }
        },
    )
}

/**
 * Page 3 — Complete ("马上就好"): calm left-aligned summary of Cloud sign-in vs local network
 * connection with borderless feature rows and one prominent CTA leading straight to Sign In.
 */
@Composable
internal fun OnboardingCompletePage(
    supportsLiquidGlass: Boolean,
    onBack: () -> Unit,
    onConnect: () -> Unit,
) {
    val c = UIKit.colors

    Column(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.navigationBars))
            .padding(horizontal = 24.dp)
            .padding(top = 8.dp, bottom = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        OnboardingTopBar(
            canGoBack = true,
            onBack = onBack,
            onSkip = null,
        )

        Column(
            Modifier
                .widthIn(max = 440.dp)
                .fillMaxWidth()
                .weight(1f),
        ) {
            Spacer(Modifier.weight(0.7f))

            UIKitText(
                l10n("马上就好"),
                font = UIKitFont(34f, 42f, 600),
                weight = 600,
                color = c.label,
            )
            Spacer(Modifier.height(10.dp))
            UIKitText(
                l10n("接下来连接你的电脑，即可开始使用。"),
                font = UIKitFonts.body,
                color = c.secondaryLabel,
            )

            Spacer(Modifier.height(32.dp))

            Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
                OnboardingFeatureRow(
                    symbol = "Cloud",
                    title = l10n("登录账号"),
                    detail = l10n("随时控制所有已登录的电脑，自动同步对话与通知。"),
                )
                OnboardingFeatureRow(
                    symbol = "Wifi",
                    title = l10n("在局域网内使用"),
                    detail = l10n("无需账号，在同一网络下扫码即可直接连接电脑。"),
                )
            }

            if (supportsLiquidGlass) {
                Spacer(Modifier.height(24.dp))
                UIKitText(
                    l10n("之后随时可在「设置」中调整液态玻璃效果。"),
                    font = UIKitFonts.footnote,
                    color = c.secondaryLabel,
                )
            }

            Spacer(Modifier.weight(1.3f))
        }

        GlassButton(
            title = l10n("连接你的电脑"),
            prominent = true,
            modifier = Modifier.widthIn(max = 440.dp).fillMaxWidth(),
            onClick = onConnect,
        )
    }
}

@Composable
private fun OnboardingTopBar(
    canGoBack: Boolean,
    onBack: () -> Unit,
    onSkip: (() -> Unit)?,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .widthIn(max = 440.dp)
            .fillMaxWidth()
            .height(48.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        if (canGoBack) {
            GlassCircleButton(
                symbol = "BackChevron",
                label = l10n("返回上一步"),
                size = 40.dp,
                iconSize = 18.dp,
                onClick = onBack,
            )
        } else {
            Spacer(Modifier.size(40.dp))
        }

        if (onSkip != null) {
            Box(
                Modifier
                    .height(40.dp)
                    .pressable(Press.Dim, onClick = onSkip)
                    .padding(horizontal = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText(l10n("跳过"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
            }
        }
    }
}

@Composable
private fun OnboardingFeatureRow(
    symbol: String,
    title: String,
    detail: String,
) {
    val c = UIKit.colors
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            Modifier.padding(top = 2.dp).size(24.dp),
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol(symbol, size = 20.dp, tint = c.label)
        }
        Column(
            Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            UIKitText(title, font = UIKitFonts.headline, weight = 600, color = c.label)
            UIKitText(detail, font = UIKitFonts.subheadline, color = c.secondaryLabel)
        }
    }
}
