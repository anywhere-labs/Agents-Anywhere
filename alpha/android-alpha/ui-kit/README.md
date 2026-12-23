# Anywhere Labs Android UI Kit (`:ui-kit`)

面向 Jetpack Compose 的原生液态玻璃（Liquid Glass）与类 UIKit 分层界面框架（包名 `dev.anywherelabs.uikit`，零 Material 3 依赖、零 `kyant:backdrop` 依赖、零产品业务依赖）。

## 三层公开接口

框架按使用频率分成三层，业务页面只需描述界面与操作，金字塔、Shader、脏版本号与模态焦点栈全部内聚在框架内部：

1. **Layer 1 · 页面与导航（默认首选）**：`UIKitRoot`、`NavigationPage`（自动输出实测 `NavigationInsets`）、`ModalSheet`（`rememberSheetState` + `SheetDetent` + `SheetPresentation`）、`NavigationStack` / `SheetNavigationStack`、`AdaptiveSplitShell`、`InsetGroupedList`、`ActionFlowLayout`。
2. **Layer 2 · 组件与材质**：`GlassButton`（`style` × `role` 正交）、`GlassIconButton`（强制无障碍 `label`）、`GlassToolbarGroup { Action(...) }`、`GlassSwitch`、`GlassSlider`、`GlassTextField` / `GlassSearchField`、`GlassAlertDialog` / `GlassConfirmDialog`、`MenuHost`、`GlassToastHost`、`GlassImageViewer`。
3. **Layer 3 · 复杂场景原语（按需下沉）**：`GlassStage`、`BackdropPolicy`、`SoftEdge`（`Automatic` / `Disabled` / `Custom`）、`Modifier.glass(...)`、`Modifier.iosDropShadow(...)`、`SurfaceState` / `MutableSurfaceState`、`LocalBackdropInvalidator`。

## 依赖边界

- **只依赖**：Jetpack Compose Foundation / UI / Graphics / Animation、`activity-compose`、`core-ktx`、`io.github.kyant0:shapes:1.2.1`。
- **严禁依赖**：`:app`、`:core`、`material3`、`io.github.kyant0:backdrop`、产品字体/图标资源或 `SharedPreferences` 文件名（例如 `aa.glass`）。
- **零业务独立示例与 API 守护**：仓内 [`:ui-kit-sample`](../ui-kit-sample/) 只依赖 `project(":ui-kit")` 与 `activity-compose`，对应文档中的全部配方；`UIKitPublicApiGuardTest` 自动守护旧垫片零回归与内部渲染类零泄漏。

## 最短接入示例

```kotlin
UIKitRoot(
    dark = isSystemInDarkTheme(),
    glassMode = glass.mode,
    glassFrost = glass.frost,
    overlays = {
        MenuHost(request = menuRequest, onDismiss = { menuRequest = null })
        GlassToastHost(toast = toast, onDismiss = { toast = null })
    },
) {
    val scrollState = rememberScrollState()
    NavigationPage(
        title = "Settings",
        topEdge = SoftEdge.Custom(activation = EdgeActivation.OnScroll.from(scrollState)),
        leading = { GlassIconButton(symbol = "ChevronLeft", label = "Back") { onBack() } },
        trailing = {
            GlassToolbarGroup {
                Action(symbol = "Share", label = "Share") { onShare() }
                Action(symbol = "Plus", label = "Add") { onAdd() }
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
            GroupedSection(header = "General") {
                GroupedNavigationRow("Appearance", value = "Auto") { sheetOpen = true }
            }
        }
    }

    val sheetState = rememberSheetState(
        detents = setOf(SheetDetent.Medium, SheetDetent.Large),
        initialDetent = SheetDetent.Medium,
    )
    ModalSheet(
        visible = sheetOpen,
        onDismiss = { sheetOpen = false },
        state = sheetState,
        presentation = SheetPresentation.Automatic,
    ) {
        SheetHeader(title = "Appearance") { sheetOpen = false }
        // ...
    }
}
```

可选在 `Application.onCreate()` 预热 API 33+ AGSL 着色器：`IOSLiquidGlass.prewarmShadersAsync()`。

## 配套文档索引

| 文档 | 内容与适用场景 |
| --- | --- |
| [docs/getting-started.md](docs/getting-started.md) | 零业务依赖接入、`GlassConfigStore` 持久化与宿主品牌注入（字体、图标、配色、文案）。 |
| [docs/api-guide.md](docs/api-guide.md) | 三层公开 API 完整参考、参数默认值与防踩坑「推荐 / 避免」对照表。 |
| [docs/layout-and-insets.md](docs/layout-and-insets.md) | `NavigationPage` / `NavigationInsets` 测量契约、`WebView` + IME 安全区、`ModalSheet` 平板/折叠屏呈现规则。 |
| [docs/lifecycle-and-accessibility.md](docs/lifecycle-and-accessibility.md) | 只读 `SurfaceState`、`LaunchedWhenActive` / `RepeatOnActive` / `commitWhenActive` 取消契约、独立模态焦点栈与无障碍隔离。 |
| [docs/rendering-and-performance.md](docs/rendering-and-performance.md) | `GlassStage` 自动按需条带金字塔、0 消费者直通、单 Pass 融合 AGSL、低 API 降级与 `:ui-kit-sample` 压测回归命令。 |

## 验证命令

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 编译库、跑纯 JVM 单测（含公开 API 边界守护）、编译独立示例与主应用
./gradlew :core:test :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug :app:testDebugUnitTest :app:assembleDebug
```
