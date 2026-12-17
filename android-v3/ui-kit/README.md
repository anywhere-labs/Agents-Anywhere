# Anywhere Labs Android UI Kit (`:ui-kit`)

iOS 26 UIKit / SwiftUI 语义在 Jetpack Compose 上的原生实现（零 Material 依赖、零业务依赖，包名 `dev.anywherelabs.uikit`）。

## 依赖边界

- **只依赖**：Jetpack Compose Foundation / UI / Graphics / Animation、`activity-compose`、`core-ktx`、`io.github.kyant0:backdrop:2.0.1`、`io.github.kyant0:shapes:1.2.1`。
- **严禁依赖**：`:app`、`:core`、`material3` 或任何产品特定业务逻辑/图标包。
- **宿主注入**：通过 `UIKitTheme(dark, colors, fontResolver, symbolResolver)` 注入自定义色板、可变字体（如 `MiSans VF`）与业务图标库（同时内置 `X`、`BackChevron`、`ChevronRight`、`ChevronDown`、`Check`、`ShieldAlert` 兜底矢量图标）。

## iOS 26 ↔ Compose 接口对照

| iOS 26 (UIKit / SwiftUI) | `:ui-kit` (`dev.anywherelabs.uikit`) | 源文件 |
| --- | --- | --- |
| `.glassEffect()` / `GlassEffectContainer` | `Modifier.glass(...)`、`OnGlass`、`BackdropFreezeState`、`IOSLiquidGlass` | `Glass.kt`、`LiquidGlassShader.kt`、`GlassSettings.kt` |
| `Capsule / RoundedRectangle(.continuous)` | `ContinuousCapsule`、`continuousRect(Dp)` | `UIKitShapes.kt` |
| `.scrollEdgeEffectStyle(.soft)` | `TopEdge`、`BottomEdge`、`SoftEdgeBackdrop`、`SidebarEdgePolicy` | `SoftEdge.kt` |
| `UISheetPresentationController` | `ModalSheet`、`SheetPortalHost`、`SheetHeader`、`SheetLargeTitleHeader`、`SheetSubpageHeader` | `ModalSheet.kt` |
| `UINavigationController` / `NavigationStack` | `NavigationStackState<T>`、`rememberNavigationStack`、`SheetNavigationStack` | `NavigationStack.kt` |
| `UISplitViewController` | `AdaptiveSplitShell`、`SidebarSurface`、`LocalSidebarSurface` | `AdaptiveSplitShell.kt` |
| `UIMenu` | `MenuHost`、`MenuRequest`、`MenuItem` | `GlassMenu.kt` |
| `UIAlertController` | `GlassAlertDialog`、`GlassConfirmDialog`、`GlassAlertActionButton`、`GlassAlertTextField` | `GlassAlert.kt` |
| `UITableView(.insetGrouped)` / `Form` | `InsetGroupedList`、`GroupedSection`、`GroupedDivider`、`GroupedNavigationRow`、`GroupedValueRow`、`GroupedToggleRow`、`GroupedCheckRow`、`GroupedActionRow` | `InsetGroupedList.kt` |
| Controls | `GlassButton`、`GlassCircleButton`、`GlassToolbarGroup`、`GlassCapsule`、`GlassSwitch`、`GlassSlider` | `Glass.kt`、`GlassSwitch.kt`、`GlassSlider.kt` |
| Confirmation / Onboarding Flow | `ActionFlowLayout` | `ActionFlowLayout.kt` |
| Safe Area / System Corners | `BottomSafeAreaPolicy`、`imeAwareBottomPadding`、`rememberDisplayCornerRadii` | `BottomSafeArea.kt` |

## 验证

```bash
./gradlew :ui-kit:testDebugUnitTest
```
