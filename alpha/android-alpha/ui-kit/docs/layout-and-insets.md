# 布局、安全区与多形态适配（Layout & Insets）

本指南说明 `:ui-kit` 如何保证原生 Compose 列表、混合 `WebView` 页面、软键盘（IME）以及手机 / 折叠屏 / 平板在安全区与弹窗几何上始终使用同一套真实测量值。

---

## 1. `NavigationPage` 与 `NavigationInsets` 契约

`NavigationPage` 通过实际 `onSizeChanged` 测量顶栏、可选横幅与可选底栏，再通过纯逻辑策略 `NavigationInsetsPolicy.compute(...)` 产出不可变的 `NavigationInsets`：

| 字段 | 含义 | 说明 |
| --- | --- | --- |
| `contentPadding` | 顶部与底部内容避让内边距 | `top = max(safeTop, topBarHeight + bannerHeight)`，`bottom = max(safeBottom, bottomBarHeight)`。**永不包含 40dp 柔边延展裙摆**。 |
| `topContentInset` / `bottomContentInset` | 顶/底总避让 `Dp` | 等价于 `contentPadding.calculateTopPadding()` / `calculateBottomPadding()`。 |
| `safeTop` / `safeBottom` | 系统状态栏与静止导航栏安全区 | `safeBottom` 由 `rememberRestingBottomSafeInset()` 提供，不受 IME 弹起影响。 |
| `topBarHeight` / `bannerHeight` / `bottomBarHeight` | 各实测栏高 | `showTopBar = false` 时 `topBarHeight = 0.dp` 且 `bannerHeight = 0.dp`，`topContentInset` 自动回退为 `safeTop`。 |
| `measured` | 首帧测量完成标志 | 只要任一启用中的栏位尚未完成首帧布局（高度为 `0.dp`），即返回 `false`。 |

### 与 Compose 列表配合

```kotlin
NavigationPage(title = "Documents") { insets ->
    InsetGroupedList(
        contentPadding = PaddingValues(
            start = UIKitMetrics.sheetContentPadding,
            end = UIKitMetrics.sheetContentPadding,
            top = insets.topContentInset + 10.dp,
            bottom = insets.bottomContentInset + 28.dp,
        ),
    ) { /* sections */ }
}
```

### 与混合 `WebView` 配合（消除首帧 0dp 跳动）

向 WebView 桥接提交 CSS `--aa-inset-top` / `--aa-inset-bottom` 时，必须检查 `insets.measured`：

```kotlin
NavigationPage(showTopBar = !chromeModalOpen, banner = topBanner) { insets ->
    LaunchedEffect(dark, insets, bridge.isReady) {
        if (!insets.measured) return@LaunchedEffect
        bridge.setTheme(
            dark = dark,
            topDp = insets.topContentInset.value,
            bottomDp = insets.bottomContentInset.value,
            ...
        )
        if (bridge.isReady) {
            bridge.setSafeTop(insets.safeTop.value)
        }
    }
    WebViewHost(bridge = bridge, owner = ownerKey, modifier = Modifier.fillMaxSize())
}
```

- `topBar` 内部已处理 `WindowInsets.statusBars`，因此 `topBarHeight` 本身已含 `safeTop`，不会二次叠加。
- `SoftEdge.Automatic` 的 `40.dp` 柔边裙摆覆盖在内容上方产生模糊过渡，但绝不计入 `insets.topContentInset`，防止首行内容出现大片空白。

---

## 2. 软键盘（IME）与底部安全区归属

- **静止底部安全区**：使用 `rememberRestingBottomSafeInset()` 获取导航条高度，供页面底栏与列表底留白使用。
- **随键盘上浮的原生控件**：使用 `Modifier.imeAwareBottomPadding(restingGap = ..., imeGap = ...)`，在系统导航栏与 IME 之间取最大值平滑跟滚，不重复累加两者。
- **Android System WebView M139+ 防双扣**：从 Chromium M139 起，System WebView 会直接消费 `WindowInsets.Type.ime()` 缩放视口；当原生容器同时通过 CSS `--aa-inset-bottom` 为原生输入条留白时，宿主必须对 `WebView` 开启 `suppressWebViewImeInsets = true`（如 `WebViewHost`），否则键盘弹起会出现双倍空白。
- **Android System WebView M144+ 滚动链**：对带横向滚动子容器（如宽表格、代码块）的混合页面，外层 `AdaptiveSplitShell` 通过 `isHorizontalScrollLocked` 回调在 `PointerEventPass.Initial` 阶段主动让出左缘抽屉手势，避免右滑表格时误拉侧栏。

---

## 3. `ModalSheet` 多形态呈现矩阵

`SheetPresentationPolicy.resolve(presentation, maxWidthDp)` 完全由窗口宽度与显式 `presentation` 决定，与 `detents` 解耦：

| `SheetPresentation` | 手机 (`< 600dp`) | 紧凑平板 / 展开折叠 (`600..839dp`) | 宽屏平板 (`>= 840dp`) |
| --- | --- | --- | --- |
| `Automatic`（默认） | `BottomSheet` | `TabletForm` (`<= 660×740dp` 居中浮卡) | `TabletPage` (`<= 980×920dp` 宽浮卡) |
| `Form` | `BottomSheet` | `TabletForm` | `TabletForm` |
| `Page` | `BottomSheet` | `TabletPage` | `TabletPage` |
| `BottomSheet` | `BottomSheet` | `BottomSheet` | `BottomSheet` |

### 手机端 `.medium` ↔ `.large` 几何细节（对齐 iOS 27.2）

- **`.medium` 半屏态**：整张弹窗保持逻辑宽度并用外层 `graphicsLayer` 从底边中点等比缩放 `s = (W - 2 × 8dp) / W`，左、右、底三边各留 `8dp` 悬浮间隙，四角连续圆角可见（顶角逻辑半径 `38dp`，底角贴合屏幕物理圆角）。
- **`.large` 全高态**：顶边抵达 `statusBar + 14dp`，缩放回到 `1.0×`，三边间隙与底角收至 `0`，避免底部出现多余缝隙。
- **连续拖动与 IME 自动展开**：在 `.medium` 与 `.large` 之间上下拖动时，三边间隙、缩放比与底角半径连续插值；当支持 `.large` 的 `.medium` 弹窗内弹出软键盘时，自动平滑展开至 `.large` 使输入框紧贴键盘上方。
- **同心导航栏**：`SheetHeader`、`SheetSubpageHeader`、`SheetLargeTitleHeader` 自动读取 `LocalSheetCornerMetrics`，保证 `44dp` 左右圆钮圆心与 `38dp`（手机）/ `32dp`（平板）顶角同心，在 `60×4dp` 抓手下方不重复占高。

---

## 4. `AdaptiveSplitShell` 响应式分栏

- 当窗口宽度满足平板/展开折叠阈值（`isUnfoldedPosture` 或宽屏尺寸）时，自动切换为左右并排分栏模式，侧栏获得独立的抬升背景色 `LocalSidebarSurface`；
- 在紧凑手机宽度下自动切换为单层侧滑抽屉，手势在 `PointerEventPass.Initial` 识别并在松手时按速度与位移阈值回弹；
- 抽屉完全收起后，框架自动把侧栏 `SurfaceState` 切到 `SurfacePhase.Hidden`，立即释放侧栏的全部金字塔显存。
