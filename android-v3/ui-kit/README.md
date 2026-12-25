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
| Appearance / Typography / Copy | `UIKitTheme`（含 `reducedMotion`、`rubberBandOverscroll`）、`UIKit.colors`、`UIKitColors`、`UIKitFonts`、`UIKitMetrics`、`UIKitMotion`、`UIKitStrings`、`UIKitText`、`UIKitSymbol`、`UIKitSpinner`、`UIKitHairline` | `UIKitTheme.kt`、`UIKitTokens.kt`、`UIKitStrings.kt`、`UIKitIcons.kt` |
| `.glassEffect()` / `GlassEffectContainer` | `Modifier.glass(...)`（含 `pressPosition` 局部跟手高光）、`animateGlassPressGlow`、`OnGlass`、`BackdropFreezeState`、`GlassSettings`、`GlassConfig`、`GlassConfigStore`、`IOSLiquidGlass.prewarmShadersAsync()` | `Glass.kt`、`GlassSettings.kt`、`LiquidGlassShader.kt` |
| `UIScrollView` Rubber-Band Overscroll | `RubberBandPhysics`、`UIKitRubberBandOverscrollFactory`、`rememberUIKitRubberBandOverscrollFactory`、`Modifier.isolatedRubberBandOverscroll` | `RubberBandOverscroll.kt` |
| `Capsule / RoundedRectangle(.continuous)` | `ContinuousCapsule`、`continuousRect(Dp)`、`continuousRect(topStart, topEnd, bottomEnd, bottomStart)` | `UIKitShapes.kt` |
| `.scrollEdgeEffectStyle(.soft)` | `TopEdge`、`BottomEdge`、`SoftEdgeBackdrop`、`rememberSoftEdgeBackdrop`、`SidebarEdgePolicy`、`softEdgeScrimBrush` | `SoftEdge.kt` |
| `UISheetPresentationController` | `ModalSheet`、`SheetPortalHost`、`SheetPortalState`、`SheetHeader`、`SheetLargeTitleHeader`、`SheetSubpageHeader`、`SheetInlineRootHeader` | `ModalSheet.kt` |
| `UINavigationController` / `NavigationStack` | `NavigationStackState<T>`、`rememberNavigationStack`、`NavigationStack`、`SheetNavigationStack` | `NavigationStack.kt` |
| `UISplitViewController` | `AdaptiveSplitShell`、`SidebarSurface`、`LocalSidebarSurface` | `AdaptiveSplitShell.kt` |
| `UIMenu` | `MenuHost`、`MenuRequest`、`MenuItem` | `GlassMenu.kt` |
| `UIAlertController` | `GlassAlertDialog`、`GlassConfirmDialog`、`GlassAlertActionButton`、`GlassAlertTextField`、`ModalPortal`、`ModalPortalHost` | `GlassAlert.kt`、`ModalSheet.kt` |
| `UITableView(.insetGrouped)` / `Form` | `InsetGroupedList`、`GroupedSection`、`GroupedDivider`、`GroupedNavigationRow`、`GroupedValueRow`、`GroupedToggleRow`、`GroupedCheckRow`、`GroupedActionRow` | `InsetGroupedList.kt` |
| Controls & Feedback | `GlassButton`、`GlassCircleButton`、`GlassToolbarGroup`、`GlassToolbarAction`、`GlassCapsule`、`GlassSwitch`、`GlassSlider`、`GlassTextField`、`GlassSearchField`、`GlassProgressBar`、`GlassBadgePill`、`GlassToastHost`、`GlassImageViewer` | `Glass.kt`、`GlassSwitch.kt`、`GlassSlider.kt`、`GlassInput.kt`、`GlassProgress.kt`、`GlassToast.kt`、`GlassImageViewer.kt` |
| Confirmation / Onboarding Flow | `ActionFlowLayout` | `ActionFlowLayout.kt` |
| Safe Area / System Corners | `BottomSafeAreaPolicy`、`DisplayCornerRadii`、`rememberDisplayCornerRadii`、`rememberRestingBottomSafeInset`、`imeAwareBottomPadding` | `BottomSafeArea.kt` |

## 公共 API 与内部实现边界

- **对外暴露**：语义组件、布局模板、主题与注入接口（`UIKitTheme`、`UIKitColors`、`UIKitStrings`、`UiFontFamilyResolver`、`SymbolResolver`、`GlassConfigStore`）、安全区策略与手势数学。
- **收敛为 `internal`**：AGSL 光学参数与着色器构造（`IOSLiquidGlass` 除 `prewarmShadersAsync()` 外全部内部化）、`SheetPortalEntry` / `ModalPortalEntry`、`SheetDismissPolicy`、`SheetFloatingPolicy`、`MenuPlacementPolicy`、`SidebarDrawerGesturePolicy`、`IOSSoftEdge`、`UIKitBuiltinIcons` 与 `rememberSystemSheetCornerRadii`。

## 液态玻璃渲染与分级降级

- **Android 13+（API 33+，AGSL）**：
  - 内部折射与宽模糊在降采样 `GraphicsLayer` 上执行（高密默认/重磨砂与面板 `0.50×`、高清晰低磨砂 `< 0.20` 与低密设备 `0.75×`、`<= 1.25` 密度 `1.0×`）；轮廓、文字与图标始终保持 `1.0×`。
  - 折射阶段先计算 SDF 距离与位移，平直中心区（`disp <= 0.01`）跳过法线梯度求导与坐标偏移，保留原 `microSoften` 与边缘 `padding` 衰减语义。
  - 宽模糊保留在单 `RenderEffect` 图内交由 Skia 内部金字塔降采样执行（经真机/AVD 对照实测，拆出独立 `0.25×` `GraphicsLayer` 会引入 3 层录制与额外 `saveLayer` 屏障，反而抬高 RenderThread 与 RenderTarget 开销）。
  - 抗振铃锐化（CAS）仅在低磨砂透明折射区间保留，经 `0.18..0.48` 平滑衰减至默认磨砂（`0.50`）处严格归零，默认与重磨砂跳过 4 次邻域纹理读取。
  - 全分辨率 `1.0×` 高光与细边在常规/静态液态玻璃上合并为单次预乘 `SrcOver` 绘制（`rgb = m * s`，`alpha = 1 - m * (1 - s)`），并采用与 Kyant `Continuous` 轮廓肩部贴合的解析连续圆角 SDF（常规控件偏差 `≤ 0.06 dp`，`r=50 dp` 面板 `≤ 0.11 dp`，零每像素贝塞尔迭代）；按压采用三通道（触点跟手、校准形变、独立慢衰减局部高光），不重建内部 `RenderEffect` 链；`Prominent` 按钮仍按深浅色仅绘制单种边缘。
- **Android 12 / 12L（API 31–32）**：使用 `RenderEffect` 模糊 + 色彩增强 + 透明遮罩，绝不装载 `RuntimeShader`。
- **Android 10–11（API 29–30）、省电模式与高对比度/减少动效无障碍模式**：自动降级为高对比度实色表面、描边与投影，零离屏 backdrop 录制。

## 验证

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 编译库、跑组件库纯 JVM 单测、编译零 AA 独立示例 APK
./gradlew :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug

# 可选：在独立示例中启动可重复液态玻璃压力/校准场景（零 AA 依赖）
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode stress --es theme dark --ef frost 0.5 --ez animate true
```
