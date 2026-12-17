# Anywhere Labs Android UI Kit (`:ui-kit`)

iOS 26 UIKit / SwiftUI 语义与液态玻璃（Liquid Glass）视觉框架在 Jetpack Compose 上的原生实现（零 Material 3 依赖、零产品业务依赖，包名 `dev.anywherelabs.uikit`）。

## 依赖边界

- **只依赖**：Jetpack Compose Foundation / UI / Graphics / Animation、`activity-compose`、`core-ktx`、`io.github.kyant0:backdrop:2.0.1`、`io.github.kyant0:shapes:1.2.1`。
- **严禁依赖**：`:app`、`:core`、`material3`、产品字体/图标资源或 `SharedPreferences` 文件名（例如 `aa.glass`）。
- **独立可编译验证**：仓内提供零 AA 依赖的最小示例模块 [`:ui-kit-sample`](../ui-kit-sample/)，只依赖 `project(":ui-kit")` 与 `activity-compose`。

## 快速接入

### 1. 添加 Gradle 依赖

```kotlin
dependencies {
    implementation(project(":ui-kit"))
}
```

在 `Application.onCreate()` 可选预热 API 33+ AGSL 着色器：

```kotlin
IOSLiquidGlass.prewarmShadersAsync()
```

### 2. 包裹根主题（开箱即用或宿主定制）

默认主题使用内置黑白语义色板（`UIKitLightColors` / `UIKitDarkColors`）、系统字体、内置核心 chrome 矢量图标（`X`、`BackChevron`、`ChevronRight`、`ChevronDown`、`Check`、`Search`、`Share`、`ShieldAlert`）与默认英文文案（`UIKitDefaultStrings`），无需额外资源即可直接渲染：

```kotlin
UIKitTheme(dark = isSystemInDarkTheme()) {
    // 你的页面内容
}
```

宿主应用可按需覆盖任意 4 个注入点（无需分叉组件）：

```kotlin
UIKitTheme(
    dark = dark,
    colors = (if (dark) UIKitDarkColors else UIKitLightColors).copy(
        primaryControlBackground = Color(0xFF0A84FF),
        primaryControlForeground = Color.White,
    ),
    fontResolver = UiFontFamilyResolver { weight -> myFontFamily(weight) },
    symbolResolver = SymbolResolver { name -> myIconRegistry.get(name) },
    strings = UIKitStrings(
        close = "关闭",
        back = "返回",
        cancel = "取消",
        busy = "处理中…",
        searchPlaceholder = "搜索",
        clearSearch = "清空搜索",
    ),
) {
    // 你的页面内容
}
```

### 3. 挂载根层 Portal 与玻璃环境

```kotlin
val glass = remember { GlassSettings(context, myGlassConfigStore) }
val sheetPortal = remember { SheetPortalState() }
val modalPortal = remember { ModalPortalState() }
val overlayCount = remember { OverlayCount() }
val glassOverlayCount = remember { GlassOverlayCount() }

CompositionLocalProvider(
    LocalGlassMode provides glass.mode,
    LocalGlassFrost provides glass.frost,
    LocalGlassSoftEdge provides glass.softEdge,
    LocalOverlayCount provides overlayCount,
    LocalGlassOverlayCount provides glassOverlayCount,
    LocalSheetPortal provides sheetPortal,
    LocalModalPortal provides modalPortal,
) {
    Box(Modifier.fillMaxSize()) {
        // 1. 主内容层（有浮动玻璃弹窗时按需记录 rootBackdrop）
        MyAppContent()
        // 2. 根级浮层（位于 backdrop 采样层之外，避免自采样循环）
        SheetPortalHost(sheetPortal)
        ModalPortalHost(modalPortal)
        MenuHost(request = menuRequest, onDismiss = { menuRequest = null })
        GlassToastHost(toast = toast, onDismiss = { toast = null })
    }
}
```

### 4. 持久化适配（`GlassConfigStore`）

`:ui-kit` 不读写任何应用私有存储，默认使用内存实现 `InMemoryGlassConfigStore`。宿主应用实现 `GlassConfigStore` 即可对接自己的 `SharedPreferences` / `DataStore`：

```kotlin
class MyGlassConfigStore(private val prefs: SharedPreferences) : GlassConfigStore {
    override fun load(): GlassConfig = GlassConfig(
        enabled = prefs.getBoolean("enabled", true),
        frost = prefs.getFloat("frost", GlassConfig.DEFAULT_FROST),
        // ...
    ).normalized()

    override fun save(config: GlassConfig) {
        val c = config.normalized()
        prefs.edit().putBoolean("enabled", c.enabled).putFloat("frost", c.frost).apply()
    }
}
```

## iOS 26 ↔ Compose 接口对照

| iOS 26 (UIKit / SwiftUI) | `:ui-kit` (`dev.anywherelabs.uikit`) | 源文件 |
| --- | --- | --- |
| Appearance / Typography / Copy | `UIKitTheme`、`UIKit.colors`、`UIKitColors`、`UIKitFonts`、`UIKitMetrics`、`UIKitMotion`、`UIKitStrings`、`UIKitText`、`UIKitSymbol`、`UIKitSpinner`、`UIKitHairline` | `UIKitTheme.kt`、`UIKitTokens.kt`、`UIKitStrings.kt`、`UIKitIcons.kt` |
| `.glassEffect()` / `GlassEffectContainer` | `Modifier.glass(...)`、`OnGlass`、`BackdropFreezeState`、`GlassSettings`、`GlassConfig`、`GlassConfigStore`、`IOSLiquidGlass.prewarmShadersAsync()` | `Glass.kt`、`GlassSettings.kt`、`LiquidGlassShader.kt` |
| `Capsule / RoundedRectangle(.continuous)` | `ContinuousCapsule`、`continuousRect(Dp)`、`continuousRect(topStart, topEnd, bottomEnd, bottomStart)` | `UIKitShapes.kt` |
| `.scrollEdgeEffectStyle(.soft)` | `TopEdge`、`BottomEdge`、`SoftEdgeBackdrop`、`rememberSoftEdgeBackdrop`、`SidebarEdgePolicy`、`softEdgeScrimBrush` | `SoftEdge.kt` |
| `UISheetPresentationController` | `ModalSheet`、`SheetPortalHost`、`SheetPortalState`、`SheetHeader`、`SheetLargeTitleHeader`、`SheetSubpageHeader`、`SheetInlineRootHeader` | `ModalSheet.kt` |
| `UINavigationController` / `NavigationStack` | `NavigationStackState<T>`、`rememberNavigationStack`、`SheetNavigationStack` | `NavigationStack.kt` |
| `UISplitViewController` | `AdaptiveSplitShell`、`SidebarSurface`、`LocalSidebarSurface` | `AdaptiveSplitShell.kt` |
| `UIMenu` | `MenuHost`、`MenuRequest`、`MenuItem` | `GlassMenu.kt` |
| `UIAlertController` | `GlassAlertDialog`、`GlassConfirmDialog`、`GlassAlertActionButton`、`GlassAlertTextField`、`ModalPortal`、`ModalPortalHost` | `GlassAlert.kt`、`ModalSheet.kt` |
| `UITableView(.insetGrouped)` / `Form` | `InsetGroupedList`、`GroupedSection`、`GroupedDivider`、`GroupedNavigationRow`、`GroupedValueRow`、`GroupedToggleRow`、`GroupedCheckRow`、`GroupedActionRow` | `InsetGroupedList.kt` |
| Controls & Feedback | `GlassButton`、`GlassCircleButton`、`GlassToolbarGroup`、`GlassToolbarAction`、`GlassCapsule`、`GlassSwitch`、`GlassSlider`、`GlassTextField`、`GlassSearchField`、`GlassProgressBar`、`GlassBadgePill`、`GlassToastHost`、`GlassImageViewer` | `Glass.kt`、`GlassSwitch.kt`、`GlassSlider.kt`、`GlassInput.kt`、`GlassProgress.kt`、`GlassToast.kt`、`GlassImageViewer.kt` |
| Confirmation / Onboarding Flow | `ActionFlowLayout` | `ActionFlowLayout.kt` |
| Safe Area / System Corners | `BottomSafeAreaPolicy`、`DisplayCornerRadii`、`rememberDisplayCornerRadii`、`rememberRestingBottomSafeInset`、`imeAwareBottomPadding` | `BottomSafeArea.kt` |

## 公共 API 与内部实现边界

- **对外暴露**：语义组件、布局模板、主题与注入接口（`UIKitTheme`、`UIKitColors`、`UIKitStrings`、`UiFontFamilyResolver`、`SymbolResolver`、`GlassConfigStore`）、安全区策略与手势数学。
- **收敛为 `internal`**：AGSL 光学参数与着色器构造（`IOSLiquidGlass` 除 `prewarmShadersAsync()` 外全部内部化）、`SheetPortalEntry` / `ModalPortalEntry`、`SheetDismissPolicy`、`MenuPlacementPolicy`、`SidebarDrawerGesturePolicy`、`IOSSoftEdge`、`UIKitBuiltinIcons` 与 `rememberSystemSheetCornerRadii`。

## 验证

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 编译库、跑组件库纯 JVM 单测、编译零 AA 独立示例 APK
./gradlew :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug
```
