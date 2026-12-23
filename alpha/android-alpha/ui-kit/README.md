# Anywhere Labs Android UI Kit (`:ui-kit` v2)

iOS 26 UIKit / SwiftUI 语义与场景中心液态玻璃（Liquid Glass）视觉框架在 Jetpack Compose 上的原生实现（零 Material 3 依赖、零 `kyant:backdrop` 依赖、零产品业务依赖，包名 `dev.anywherelabs.uikit`）。

## 依赖边界

- **只依赖**：Jetpack Compose Foundation / UI / Graphics / Animation、`activity-compose`、`core-ktx`、`io.github.kyant0:shapes:1.2.1`（G2 连续曲率轮廓）。
- **严禁依赖**：`:app`、`:core`、`material3`、`io.github.kyant0:backdrop`、产品字体/图标资源或 `SharedPreferences` 文件名（例如 `aa.glass`）。
- **独立可编译验证**：仓内提供零 AA 依赖的最小示例模块 [`:ui-kit-sample`](../ui-kit-sample/)，只依赖 `project(":ui-kit")` 与 `activity-compose`。

## v2 核心架构

1. **`UIKitRoot` + 唯一层次化状态机 `SurfaceState`**：
   - `SurfacePhase`：`Active(0)` / `Transitioning(1)` / `Occluded(2)` / `Hidden(3)`，父子按最高优先级自动合并；
   - `UIKitRoot` 统一托管 `UIKitTheme`、`SheetPortalHost`、`ModalPortalHost`、`GlobalOverlayCoordinator` 与按需根层 backdrop（仅 `sheetGlass == true` 且浮层可见时分配，默认 0 FBO）；
   - `AdaptiveSplitShell`、`ModalSheet`、`NavigationStack` 自动传播 `SurfaceState`，`UIKitSpinner` / `GlassProgressBar` / `GlassStage` 自动响应，`WebViewHost` 订阅 `isOccludedOrHidden` 自动暂停/恢复后台渲染。
2. **场景级唯一宿主 `GlassStage` + 按需条带共享模糊金字塔**：
   - 每个 `GlassStage(backdrop = BackdropPolicy.Live)` 内部通过 `BackdropRegionRegistry` + `BackdropRegionPlanner` 自动收集当前活跃的 Live 玻璃控件与柔边区域（业务零配置），按 64px 粗网格量化并聚类为 **0～2 条不重叠的 8px 对齐金字塔条带**（`1/2 → 1/4 → 1/8` 模糊）：
     - **0 活跃消费者**（例如只有 `Prominent`/`Subtle` 按钮、或柔边 `alpha == 0`）：自动跳过 `contentLayer` 录制与金字塔分配（**0 录制、0 FBO、0 模糊**）；
     - **稀疏上下分布**（如对话页顶底栏、侧边栏）：自动切为顶带 + 底带，直接跳过中间 55%～95% 无玻璃区域（实测对话页降采样金字塔处理区域覆盖率 `39%`，侧边栏静止仅 `5%`；底层 `contentLayer` 仍以整屏 DisplayList 记录，供各条带按需裁切降采样），并在消费者失活时立即裁剪释放闲置条带；
     - **密集铺满场景**（如 14 块玻璃压测页，合并面积 `≥ 78%`）：自动合并为 1 份全屏金字塔，绝不漏采或穿帮；
   - `TopEdge` / `BottomEdge` 在 API 33+ 上直接从所属条带的 `1/4`（Core，单 Pass 9-tap AGSL 高斯）与 `1/8`（Halo，单 Pass 13-tap 扩散恢复 30dp 宽柔化）裁切渲染，按 `Core → Halo → Scrim` 合成（0 `createBlurEffect`、0 `Offscreen saveLayer`、0 重复全屏录屏）；
   - `topBar` / `bottomBar` / `floatingOverlay` 在物理树上严格位于 `content` 录屏层之外，从结构上根绝 `RenderNode` 循环采样；
   - 子控件通过中心点反推未缩放相对 `GlassStage` 局部坐标 `posInStage`，整页平移与中心按压缩放（`Press.Scale` / `liquidScale`）均 0 区域抖动、0 失效。
3. **统一 `Modifier.Node` 玻璃引擎（2 条路径 + 单 Pass 融合）**：
   - **Live 路径（API 33+）**：单控件仅 1 个 `opticalLayer` + 单 Pass `FUSED_GLASS_AGSL`（SDF/梯度只算 1 遍，同时完成边缘折射、通道非线性文字柔化、色调、浅色内斜角、`1.0×` 极坐标高光细边与 SDF 边缘抗锯齿）；按压采用 `GlassPressController` + 前景 Draw 阶段绘制，实机长按与连续按压均保持 **0 Recomposition、0 金字塔重录、0 `opticalLayer` 重录**。
   - **0-FBO Static / Prominent / Subtle / 降级路径**：零离屏 `GraphicsLayer`、零 Stencil 挖空（`punchOutInterior = false`）；`GlassStyle.Subtle` 取代旧 `OnGlass` 二次录屏套娃。

## 快速接入

```kotlin
UIKitRoot(
    dark = isSystemInDarkTheme(),
    glassMode = glass.mode,
    glassFrost = glass.frost,
    glassSoftEdge = glass.softEdge,
    sheetGlass = glass.sheetGlass,
    overlays = {
        MenuHost(request = menuRequest, onDismiss = { menuRequest = null })
        GlassToastHost(toast = toast, onDismiss = { toast = null })
    },
) {
    GlassStage(
        backdrop = BackdropPolicy.Live,
        topEdge = SoftEdgeConfig(safeInset = statusTop),
        topBar = { /* GlassCircleButton / GlassToolbarGroup */ },
        bottomBar = { /* Composer / GlassButton */ },
    ) { innerPadding ->
        // 滚动列表或 WebView（非纯 Compose 内容调用 LocalBackdropInvalidator.current?.invalidateContent()）
    }
}
```

在 `Application.onCreate()` 可选预热 API 33+ AGSL 着色器：

```kotlin
IOSLiquidGlass.prewarmShadersAsync()
```

## iOS 26 ↔ Compose 接口对照

| iOS 26 (UIKit / SwiftUI) | `:ui-kit` v2 (`dev.anywherelabs.uikit`) | 源文件 |
| --- | --- | --- |
| Appearance / Typography / Copy | `UIKitRoot`、`UIKitTheme`、`UIKit.colors`、`UIKitColors`、`UIKitFonts`、`UIKitMetrics`、`UIKitMotion`、`UIKitStrings`、`UIKitText`、`UIKitSymbol`、`UIKitSpinner`、`UIKitHairline` | `SurfaceState.kt`、`UIKitTheme.kt`、`UIKitTokens.kt`、`UIKitStrings.kt`、`UIKitIcons.kt` |
| Lifecycle / Occlusion / Motion | `SurfacePhase`、`SurfaceState`、`LocalSurfaceState`、`RegisterModalOverlay`、`BackdropInvalidator`、`LocalBackdropInvalidator` | `SurfaceState.kt`、`BackdropPyramid.kt` |
| Scene Container & `.scrollEdgeEffectStyle(.soft)` | `GlassStage`、`BackdropPolicy`、`SoftEdgeConfig`、`TopEdge`、`BottomEdge`、`SidebarEdgePolicy`、`softEdgeScrimBrush` | `GlassStage.kt`、`BackdropPyramid.kt`、`SoftEdge.kt` |
| `.glassEffect()` | `GlassStyle`（`Regular` / `Prominent` / `Subtle` / `Sheet`）、`Modifier.glass(...)`、`Modifier.iosDropShadow(...)`、`GlassSettings`、`GlassConfig`、`GlassConfigStore`、`IOSLiquidGlass.prewarmShadersAsync()` | `Glass.kt`、`GlassSettings.kt`、`LiquidGlassShader.kt` |
| `UIScrollView` Rubber-Band Overscroll | `RubberBandPhysics`、`UIKitRubberBandOverscrollFactory`、`rememberUIKitRubberBandOverscrollFactory`、`Modifier.isolatedRubberBandOverscroll` | `RubberBandOverscroll.kt` |
| `Capsule / RoundedRectangle(.continuous)` | `ContinuousCapsule`、`continuousRect(Dp)`、`continuousRect(topStart, topEnd, bottomEnd, bottomStart)` | `UIKitShapes.kt` |
| `UISheetPresentationController` | `ModalSheet`、`SheetPortalHost`、`SheetPortalState`、`SheetHeader`、`SheetLargeTitleHeader`、`SheetSubpageHeader`、`SheetInlineRootHeader` | `ModalSheet.kt` |
| `UINavigationController` / `NavigationStack` | `NavigationStackState<T>`、`rememberNavigationStack`、`NavigationStack`、`SheetNavigationStack` | `NavigationStack.kt` |
| `UISplitViewController` | `AdaptiveSplitShell`、`SidebarSurface`、`LocalSidebarSurface` | `AdaptiveSplitShell.kt` |
| `UIMenu` / `UIAlertController` | `MenuHost`、`MenuRequest`、`MenuItem`、`GlassAlertDialog`、`GlassConfirmDialog`、`GlassAlertActionButton`、`GlassAlertTextField` | `GlassMenu.kt`、`GlassAlert.kt` |
| `UITableView(.insetGrouped)` / `Form` | `InsetGroupedList`、`GroupedSection`、`GroupedDivider`、`GroupedNavigationRow`、`GroupedValueRow`、`GroupedToggleRow`、`GroupedCheckRow`、`GroupedActionRow` | `InsetGroupedList.kt` |
| Controls & Feedback | `GlassButton`、`GlassCircleButton`、`GlassToolbarGroup`、`GlassToolbarAction`、`GlassCapsule`、`GlassSwitch`、`GlassSlider`、`GlassTextField`、`GlassSearchField`、`GlassProgressBar`、`GlassBadgePill`、`GlassToastHost`、`GlassImageViewer`、`ActionFlowLayout` | `Glass.kt`、`GlassSwitch.kt`、`GlassSlider.kt`、`GlassInput.kt`、`GlassProgress.kt`、`GlassToast.kt`、`GlassImageViewer.kt`、`ActionFlowLayout.kt` |

## 验证

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 编译库、跑纯 JVM 单测、编译零 AA 独立示例 APK 与主应用
./gradlew :core:test :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug :app:testDebugUnitTest :app:assembleDebug

# 可选：在独立示例中启动液态玻璃压力 / 按压预算 / 零消费者直通 / 条带缓存回归场景（零 AA 依赖）
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode stress --es theme dark --ef frost 0.5 --ez animate true
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode press_budget --es theme dark --ef frost 0.5 --ez animate true
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode empty_live --es theme dark --ef frost 0.5 --ez animate true
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode probe_pair --es theme dark --ef frost 0.5
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode probe_soft --es theme dark --ef frost 0.5
```
