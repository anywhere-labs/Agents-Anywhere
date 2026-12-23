# 三层公开 API 参考（API Guide）

`:ui-kit` 围绕「**默认路径最难写错（Pit of Success）**」原则分层设计：90% 的页面只接触 Layer 1 和 Layer 2；只有自定义浮层编排或混合容器（如聊天输入框）才需要下沉到 Layer 3。

---

## Layer 1 · 页面与导航

### `NavigationPage`
基于 `GlassStage` 的标准导航页容器，自动处理安全区、顶栏/横幅/底栏高度测量、触控隔离（`.claimTouches()`）与柔边模糊：

```kotlin
NavigationPage(
    title = "Settings",
    subtitle = "3 devices",              // 可选副标题
    titleContent = null,                 // 可选自定义标题槽位（替代 title/subtitle）
    leading = { GlassIconButton("ChevronLeft", label = "Back") { pop() } },
    trailing = { GlassToolbarGroup { Action("Plus", "Add") { add() } } },
    banner = null,                       // 可选顶栏下方横幅，高度自动计入 NavigationInsets
    bottomBar = null,                    // 可选底部栏，高度自动计入 NavigationInsets
    floatingOverlay = null,              // 可选不计入常规流式内边距的悬浮层
    showTopBar = true,
    backdrop = BackdropPolicy.Live,
    topEdge = if (showTopBar) SoftEdge.Automatic else SoftEdge.Disabled,
    bottomEdge = if (bottomBar != null) SoftEdge.Automatic else SoftEdge.Disabled,
) { insets: NavigationInsets ->
    // 统一消费 insets.contentPadding / insets.topContentInset / insets.measured
}
```

### `ModalSheet` 与 `rememberSheetState`
将**允许的停靠高度（`detents`）**、**初始/程序化状态（`SheetState`）**与**跨尺寸设备呈现方式（`SheetPresentation`）**彻底解耦：

```kotlin
val sheetState = rememberSheetState(
    detents = setOf(SheetDetent.Medium, SheetDetent.Large),
    initialDetent = SheetDetent.Medium,
)

ModalSheet(
    visible = visible,
    onDismiss = { visible = false },
    state = sheetState,
    presentation = SheetPresentation.Automatic, // Automatic | Form | Page | BottomSheet
    opaqueCanvas = false,
    showGrabber = true,
    dismissible = true,
    onDetentChanged = { detent: SheetDetent -> /* Medium 或 Large */ },
) {
    SheetHeader(title = "Details") { visible = false }
    // 程序化切档：scope.launch { sheetState.expand() } / sheetState.collapseToMedium()
}
```

**前置约束与快速失败**：
- `detents` 不能为空集，否则立即抛出 `IllegalArgumentException`。
- `initialDetent` 和 `sheetState.animateTo(detent)` 的目标必须包含在 `detents` 中，否则立即抛出 `IllegalArgumentException`。
- 缺省 `rememberSheetState()` 等价于 `detents = setOf(SheetDetent.Medium, SheetDetent.Large), initialDetent = SheetDetent.Medium`。

### `NavigationStack` / `SheetNavigationStack` 与 `AdaptiveSplitShell`
- `rememberNavigationStack(initialPage)` 提供 `push`、`pop`、`replaceTop`、`popToRoot`、`pushAsRoot`、`reset`；`SheetNavigationStack` 自动管理大标题/子页同心导航栏与系统返回手势，并在过场期间自动把内部 `SurfaceState` 置为 `Transitioning`。
- `AdaptiveSplitShell` 在紧凑宽屏下呈现侧滑抽屉，在平板/展开折叠屏下呈现可收起侧栏，自动管理侧栏 `Hidden / Transitioning / Active` 生命周期与边缘手势仲裁（支持 `isHorizontalScrollLocked` 避让横向表格滚动）。

### `InsetGroupedList` 与 `ActionFlowLayout`
- `InsetGroupedList(scrollState, contentPadding, sectionSpacing)` 组合 `GroupedSection`、`GroupedDivider`、`GroupedNavigationRow`、`GroupedValueRow`、`GroupedToggleRow`、`GroupedCheckRow`、`GroupedActionRow`。
- `ActionFlowLayout` 提供居中图标 + 标题 + 副标题 + 底部强调/次要操作按钮的标准结果页模板。

---

## Layer 2 · 组件与材质

### `GlassButton`（视觉样式 × 语义角色正交）

```kotlin
GlassButton(
    title = "Delete Device",
    symbol = "Trash2",
    style = GlassButtonStyle.Prominent, // Regular | Prominent | Subtle
    role = GlassButtonRole.Destructive, // Normal | Destructive
    loading = isDeleting,               // true 时显示 Spinner 并自动拦截重复点击
    enabled = canDelete,                // false 时保留 Role.Button + disabled() 无障碍语义
    height = UIKitMetrics.glassButtonHeight,
) {
    deleteDevice()
}
```

| `style` \ `role` | `GlassButtonRole.Normal` | `GlassButtonRole.Destructive` |
| --- | --- | --- |
| `Regular` | 实时液态玻璃胶囊 + 前景文字 | 实时液态玻璃胶囊 + 红色警示文字/图标 |
| `Prominent` | 零 FBO 高对比实色主按钮 | 零 FBO 红色危险主按钮 + 白色前景 |
| `Subtle` | 零 FBO 浅色调辅助按钮（适合弹窗/卡片内嵌） | 零 FBO 浅色调辅助按钮 + 红色文字 |

> `GlassButtonStyle` 刻意不包含 `GlassStyle.Sheet`，防止把整页卡片材质误传给按钮。

### `GlassIconButton`（纯图标圆钮，强制无障碍标签）

```kotlin
GlassIconButton(
    symbol = "Plus",
    label = "Create conversation", // 必填且非空白，否则抛出 IllegalArgumentException
    size = UIKitMetrics.toolbarButtonDiameter, // 默认 44.dp
    iconSize = UIKitMetrics.toolbarIcon,
    style = GlassButtonStyle.Regular,
    role = GlassButtonRole.Normal,
    enabled = true,
    loading = false,
) {
    createConversation()
}
```

### `GlassToolbarGroup`（作用域封装共享按压态）

```kotlin
GlassToolbarGroup {
    Action(symbol = "PanelBottom", label = "Workspace panel") { openPanel() }
    Action(symbol = "Ellipsis", label = "More actions", enabled = hasMenu) { openMenu() }
}
```

- `@UIKitToolbarDsl` 防止在嵌套作用域里误调外层 `Action`。
- 组内所有 `Action` 共享一块玻璃底面、同一个按压形变弹簧与局部高光，但保持独立点击热区、键盘焦点与必填的无障碍 `label`。

### 弹窗、菜单、输入与反馈
- `GlassAlertDialog` / `GlassConfirmDialog` / `GlassAlertActionButton` / `GlassAlertTextField`
- `MenuHost(request, onDismiss)` + `MenuRequest` / `MenuItem`
- `GlassToastHost(toast, onDismiss)` + `GlassToastData` / `ToastTone`
- `GlassImageViewer`、`GlassSwitch`、`GlassSlider`、`GlassTextField`、`GlassSearchField`、`GlassProgressBar`、`GlassBadgePill`、`GlassCapsule`

---

## Layer 3 · 复杂场景原语

当页面需要完全自定义悬浮结构（例如对话页的底部 Composer + ApprovalDock + 悬浮「回到底部」胶囊）时，可以直接使用 `GlassStage`：

```kotlin
GlassStage(
    backdrop = BackdropPolicy.Live, // Live | Static
    background = UIKit.colors.background,
    topEdge = SoftEdge.Custom(
        span = EdgeSpan.BarPlusExtension(extension = 40.dp),
        intensity = 1f,
        activation = EdgeActivation.OnScroll.from(listState, distance = 12.dp),
    ),
    bottomEdge = SoftEdge.Disabled,
    topBar = { /* 位于录屏层之外 */ },
    bottomBar = { /* 位于录屏层之外 */ },
    floatingOverlay = { /* 位于录屏层之外 */ },
) { innerPadding ->
    // 唯一进入背景录屏的内容层
}
```

### `SoftEdge`（几何与激活解耦）
- `SoftEdge.Automatic`：贴合对应 `topBar` / `bottomBar` 实测高度并向外延展 `40.dp`，始终激活。
- `SoftEdge.Disabled`：关闭柔边（0 消费者开销）。
- `SoftEdge.Custom(span, safeInset, intensity, tintColor, activation)`：
  - `span` 为互斥的 `EdgeSpan.BarPlusExtension(extension = 40.dp)` 或 `EdgeSpan.Fixed(height)`，不可能同时配置两个冲突高度。
  - `activation` 在 Draw 阶段惰性求值，支持 `EdgeActivation.Always`、`EdgeActivation.OnScroll.from(scrollState / lazyListState, distance)` 与 `EdgeActivation.Custom { alpha }`。当 `alpha == 0f` 时自动从活跃区域注册表注销，触发 0 消费者直通。

---

## 防踩坑对照（Do / Don't）

| 场景 | 推荐写法（Do） | 避免写法（Don't） |
| --- | --- | --- |
| 带顶栏的滚动页 / WebView 页 | `NavigationPage { insets -> ... }`，统一消费 `insets` | 手算 `statusTop + toolbarHeight + 12.dp + 40.dp` |
| 弹窗初始高度与平板宽度 | `rememberSheetState(setOf(SheetDetent.Large))` + `SheetPresentation.Page` | 把初始高度和平板宽度耦合进同一个布尔开关 |
| 纯图标按钮 | `GlassIconButton(symbol = "X", label = "关闭") { ... }` | `GlassButton(title = "", symbol = "X")` 导致 TalkBack 读空 |
| 工具栏连体胶囊按钮 | `GlassToolbarGroup { Action(...) ; Action(...) }` | 在业务层手建并透传 `MutableInteractionSource` |
| 玻璃卡片里的次级按钮 | `GlassButton(..., style = GlassButtonStyle.Subtle)` | 在已折射玻璃表面内再嵌套实时玻璃录制 |
| 页面切入后的延迟加载 | `LaunchedWhenActive { ... }` 或 `surfaceState.commitWhenActive { ... }` | 写死 `delay(380)` 盲猜动画时长或在转场途中提交重状态 |
| 在 `GlassStage` 内放全屏底色 | 由 `GlassStage(background = ...)` 持有唯一底色 | 在子层再叠一层 `Modifier.fillMaxSize().background(...)` 造成 Overdraw |
