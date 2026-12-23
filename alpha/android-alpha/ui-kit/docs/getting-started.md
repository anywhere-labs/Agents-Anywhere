# 快速上手（Getting Started）

本指南展示如何以零产品依赖方式接入 `:ui-kit`，所有示例均与可编译的 [`:ui-kit-sample` (`SampleActivity.kt`)](../../ui-kit-sample/src/main/java/dev/anywherelabs/uikit/sample/SampleActivity.kt) 保持同步。

## 前置条件

- **Android 配置**：`minSdk 29`、`compileSdk >= 36`、JDK 17、Jetpack Compose（通过 `compose-bom`）。
- **模块依赖**：宿主模块只需要依赖 `implementation(project(":ui-kit"))`（不需要引入 `material3` 或 `kyant:backdrop`）。

## 1. 预热着色器与接入 `GlassSettings`

`:ui-kit` 不绑定任何固定 `SharedPreferences` 文件名或键名。宿主通过实现 `GlassConfigStore` 决定配置存放在哪里（独立示例使用内置 `InMemoryGlassConfigStore`，正式应用可接自己的 `SharedPreferences`）：

```kotlin
class MyApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // 可选：在后台线程预编译 API 33+ AGSL 着色器，消除首帧编译抖动
        IOSLiquidGlass.prewarmShadersAsync()
    }
}

// 在 Activity / App 容器中构造配置管理器
val glass = GlassSettings(
    context = applicationContext,
    store = InMemoryGlassConfigStore(GlassConfig()), // 正式应用替换为 SharedPreferences 实现
)
```

`GlassSettings` 默认值与范围：
- `frost`（磨砂强度）：默认 `0.5f`，范围 `[0f, 1f]`（`0f` 偏通透，`0.5f` 默认平衡，`1f` 偏色调）。
- `softEdge`：默认 `true`（滚动柔边模糊）。
- `sheetGlass`：默认 `false`（弹窗容器默认零根层 FBO，按需显式开启）。
- `overscrollBounce`：默认 `false`（可在 `UIKitRoot(rubberBandOverscroll = ...)` 开启）。
- 低版本 / 省电降级：API `< 31` 或开启系统省电模式（且未设 `ignorePowerSaver = true`）时，`glass.mode` 自动降为 `GlassMode.Off`，所有玻璃控件平滑回退至零 FBO 实色与细边。

## 2. 挂载唯一根容器 `UIKitRoot`

每个 Activity 的 Compose 内容树顶层必须包一层 `UIKitRoot`。它一次性托管主题、模态焦点隔离栈、`SheetPortalHost`、`ModalPortalHost` 与顶层悬浮宿主：

```kotlin
UIKitRoot(
    dark = isSystemInDarkTheme(),
    glassMode = glass.mode,
    glassFrost = glass.frost,
    glassSoftEdge = glass.softEdge,
    sheetGlass = glass.sheetGlass,
    rubberBandOverscroll = glass.overscrollBounce,
    overlays = {
        MenuHost(request = menuRequest, onDismiss = { menuRequest = null })
        GlassToastHost(toast = toast, onDismiss = { toast = null })
    },
) {
    // 应用主页面（NavigationPage / AdaptiveSplitShell / GlassStage）
}
```

> **为什么浮层宿主放在 `overlays`？**
> `overlays` 位于 `SheetPortalHost` 与根层 backdrop 录制层之上，确保弹出菜单（`MenuHost`）和提示气泡（`GlassToastHost`）永远不被弹窗遮挡，也不会触发 RenderNode 循环采样。

## 3. 编写第一个标准页面

业务页面优先使用 Layer 1 的 `NavigationPage` + `InsetGroupedList` + `ModalSheet`，无需手算状态栏或导航栏高度：

```kotlin
val scrollState = rememberScrollState()

NavigationPage(
    title = "Workspace",
    topEdge = SoftEdge.Custom(activation = EdgeActivation.OnScroll.from(scrollState)),
    leading = {
        GlassIconButton(symbol = "ChevronRight", label = "Open sidebar") { openDrawer() }
    },
    trailing = {
        GlassToolbarGroup {
            Action(symbol = "Plus", label = "New item") { createItem() }
            Action(symbol = "Share", label = "Share") { share() }
        }
    },
) { insets ->
    InsetGroupedList(
        scrollState = scrollState,
        contentPadding = PaddingValues(
            start = UIKitMetrics.sheetContentPadding,
            end = UIKitMetrics.sheetContentPadding,
            top = insets.topContentInset + 10.dp,
            bottom = insets.bottomContentInset + 28.dp,
        ),
    ) {
        GroupedSection(header = "Actions") {
            GroupedNavigationRow("Open Sheet", value = "Detents") { sheetOpen = true }
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow("Dark Mode", checked = dark, onCheckedChange = onDarkChange)
        }
    }
}
```

## 4. 宿主品牌定制（可选）

`UIKitRoot` 内置完整的默认配色、字体、图标与英文文案；宿主可以通过四个独立参数覆盖任意一部分，无需叉出库代码：

| 参数 | 类型 | 作用与默认回退 |
| --- | --- | --- |
| `colors` | `UIKitColors` | 覆盖强调色、背景色或语义色；默认 `UIKitDarkColors` / `UIKitLightColors`。 |
| `fontResolver` | `UiFontFamilyResolver?` | 注入品牌字体（例如 MiSans / Serif）；返回 `null` 时回退系统无衬线/等宽字体。 |
| `symbolResolver` | `SymbolResolver?` | 注入自定义矢量图标；未命中返回 `null` 时自动回退 `:ui-kit` 内置图标集。 |
| `strings` | `UIKitStrings?` | 本地化框架内置无障碍与弹窗文案（如「关闭」「返回」「取消」）；默认 `UIKitDefaultStrings`。 |

## 5. 本地验证

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 编译独立示例并跑完整单测
./gradlew :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug

# 安装并打开独立示例（支持 theme=dark|light、brand=custom、open=sheet|medium_sheet|alert）
adb install -r ui-kit-sample/build/outputs/apk/debug/ui-kit-sample-debug.apk
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity --es theme dark
```
