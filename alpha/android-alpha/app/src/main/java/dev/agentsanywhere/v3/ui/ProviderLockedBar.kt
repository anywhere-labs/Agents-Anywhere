package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapProviderLock
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassStyle
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass

/**
 * Liquid Glass composer replacement when a Codex session's recorded model provider is not
 * configured in Codex. Mirrors Codex Desktop's locked input box while letting the user pick one
 * of Codex's own currently configured/active providers to continue in a writable copy.
 */
@Composable
fun ProviderLockedBar(
    agentLabel: String,
    lock: AapProviderLock,
    continuing: Boolean,
    enabled: Boolean,
    onOpenMenu: (MenuRequest) -> Unit,
    onContinue: (providerId: String, providerName: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val defaultId = remember(lock.activeProvider, lock.availableProviders) {
        lock.activeProvider?.takeIf { id -> lock.availableProviders.any { it.id == id } }
            ?: lock.availableProviders.firstOrNull()?.id
            ?: ""
    }
    var pickedId by remember(lock.threadProvider) { mutableStateOf("") }
    val selectedOption = remember(pickedId, defaultId, lock.availableProviders) {
        val targetId = pickedId.takeIf { id -> lock.availableProviders.any { it.id == id } } ?: defaultId
        lock.availableProviders.firstOrNull { it.id == targetId } ?: lock.availableProviders.firstOrNull()
    }
    var pickerAnchor by remember { mutableStateOf(Rect.Zero) }

    val title = if (!lock.threadProvider.isNullOrBlank()) {
        l10n("原供应商「{0}」当前未在 {1} 中配置", lock.threadProvider, agentLabel)
    } else {
        l10n("原供应商当前未在 {0} 中配置", agentLabel)
    }
    val description = if (lock.availableProviders.isNotEmpty()) {
        l10n("原对话已锁定输入，仅可查看。可基于当前历史，改用 {0} 中已启用的供应商创建续聊。", agentLabel)
    } else {
        l10n("原对话已锁定输入，仅可查看。请在 {0} 中恢复原供应商或启用新供应商后再继续。", agentLabel)
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .claimTouches()
            .glass(shape = continuousRect(28.dp))
            .padding(horizontal = 16.dp, vertical = 14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Box(
                    modifier = Modifier
                        .size(30.dp)
                        .background(c.orange.copy(alpha = 0.14f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol(name = "Lock", size = 14.dp, tint = c.orange)
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    UIKitText(text = title, font = UIKitFonts.subheadline, weight = 600, color = c.label, maxLines = 2)
                    UIKitText(text = description, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 3)
                }
            }

            if (selectedOption != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Spacer(Modifier.weight(1f))
                    if (lock.availableProviders.size > 1) {
                        val pickerTitle = if (selectedOption.id == lock.activeProvider) {
                            l10n("{0} · 当前激活", selectedOption.name)
                        } else {
                            selectedOption.name
                        }
                        GlassButton(
                            title = pickerTitle,
                            symbol = "ChevronsUpDown",
                            enabled = enabled && !continuing,
                            font = UIKitFonts.footnote,
                            height = 36.dp,
                            style = GlassStyle.Subtle,
                            modifier = Modifier.onGloballyPositioned { pickerAnchor = it.boundsInRoot() },
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onOpenMenu(
                                    MenuRequest(
                                        anchor = pickerAnchor,
                                        alignEnd = true,
                                        items = lock.availableProviders.map { option ->
                                            val suffix = if (option.id == lock.activeProvider) l10n("（当前激活）") else ""
                                            MenuItem(
                                                title = "${option.name}$suffix",
                                                symbol = if (option.id == selectedOption.id) "Check" else null,
                                                action = { pickedId = option.id },
                                            )
                                        },
                                    ),
                                )
                            },
                        )
                    }

                    GlassButton(
                        title = when {
                            continuing -> l10n("正在创建续聊…")
                            lock.availableProviders.size == 1 -> l10n("使用 {0} 继续", selectedOption.name)
                            else -> l10n("继续对话")
                        },
                        symbol = if (continuing) null else "ArrowRight",
                        prominent = true,
                        loading = continuing,
                        enabled = enabled && !continuing,
                        font = UIKitFonts.footnote,
                        height = 36.dp,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onContinue(selectedOption.id, selectedOption.name)
                        },
                    )
                }
            }
        }
    }
}
