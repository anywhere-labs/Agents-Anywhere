# 生命周期、取消契约与无障碍隔离（Lifecycle & Accessibility）

本指南说明 `:ui-kit` 如何用单一只读 `SurfaceState` 管理页面转场与遮挡，以及 `UIKitRoot` 如何在不干扰渲染的前提下彻底隔离模态键盘焦点与 TalkBack 遍历。

---

## 1. 只读 `SurfaceState` 与宿主 `MutableSurfaceState`

`:ui-kit` 将「观察页面阶段」与「写入阶段状态」分成两个类型：
- **`interface SurfaceState`（业务与组件消费）**：只读视图，通过 `LocalSurfaceState.current` 获取。提供 `phase`、`isActive`、`isTransitioning`、`isFrozen`、`isOccludedOrHidden`、`awaitActive()`、`commitWhenActive { ... }`。
- **`class MutableSurfaceState`（容器宿主专用）**：仅由容器宿主（`UIKitRoot`、`AdaptiveSplitShell`、`ModalSheet`、`NavigationStack` 或自定义抽屉/页面宿主）创建并更新 `ownPhase`。

### 层次化合并规则

父子 `SurfaceState` 永远取最高优先级（`Hidden(3) > Occluded(2) > Transitioning(1) > Active(0)`）：

| `SurfacePhase` | 优先级 | 语义 | 框架自动行为 |
| --- | --- | --- | --- |
| `Active` | `0` | 静止可见且可交互 | 正常按需采样背景、`UIKitSpinner` 正常旋转、`WebView` 正常渲染。 |
| `Transitioning` | `1` | 处于滑入/滑出/拖拽转场中 | 冻结背景内容重录（仍允许量化条带原点对齐），防止过场期重绘掉帧；`LaunchedWhenActive` / `commitWhenActive` 自动挂起等待落稳。 |
| `Occluded` | `2` | 被全屏弹窗或顶层遮盖 | 暂停底层 `UIKitSpinner` 与后台 `WebView`（带 150ms 宽限），停止后台录屏。 |
| `Hidden` | `3` | 离屏不可见（如收起的侧栏） | 立即释放离屏金字塔纹理与缓存显存。 |

> **弹窗表面隔离**：`ModalSheet` 内部会创建 `parent = null` 的独立 `MutableSurfaceState`，因此虽然底层工作区进入 `Occluded`，弹窗自身在进场弹簧落稳后仍为 `Active`。

---

## 2. 三个生命周期助手与取消契约

避免在页面里手写 `delay(380)` 或裸调 `surfaceState.awaitActive()` 后忘记检查协程取消。按业务语义选择对应助手：

| 助手 | 触发时机 | 离开 `Active` 时 | 组件销毁 / 键变化时 | 适用场景 |
| --- | --- | --- | --- | --- |
| `LaunchedWhenActive(vararg keys) { ... }` | 在 `keys` 首次（或变化后）等到 `SurfacePhase.Active` 后执行**一次**。 | **不取消**已开始的协程（直到完成或销毁）。 | 立即取消当前协程。 | 进页后拉一次头像/资料、预热图片缓存、首帧后初始化一次性数据。 |
| `RepeatOnActive(vararg keys) { ... }` | **每次**进入 `Active` 都重新启动块内协程。 | **立即取消**块内协程（切到 `Transitioning`/`Occluded`/`Hidden` 时暂停）。 | 立即取消当前协程。 | 定时轮询、实时订阅、活跃态才需要的流采集。 |
| `surfaceState.commitWhenActive { ... }` | 调用方立即并发拉取异步数据，结果返回后等到 `Active` 再提交 UI 状态。 | 挂起等待下一次 `Active`；等待期间若协程被取消，**保证不执行 `commit` 块**。 | 直接抛出 `CancellationException`，绝不写入脏状态。 | 进页同时并发请求网络（缩短总耗时），但严格避免在滑入弹簧中途触发大面积重组。 |

### 示例对比

```kotlin
// 1. 首次落稳后执行一次（预热缓存 / 同步资料）
LaunchedWhenActive(userId) {
    state.syncAccountProfile(force = true)
}

// 2. 立即并发拉数据，等页面滑入落稳后再安全写入 UI 状态
val surfaceState = LocalSurfaceState.current
LaunchedEffect(deviceId) {
    val result = runCatching { state.fetchQuota(deviceId) }
    result.exceptionOrNull()?.let { if (it is CancellationException) throw it }
    surfaceState.commitWhenActive {
        result.onSuccess { quota = it }.onFailure { error = it.message }
        loading = false
    }
}

// 3. 仅在页面活跃时保持轮询，被弹窗遮挡或滑出时自动暂停
RepeatOnActive(deviceId) {
    while (true) {
        refreshStatus(deviceId)
        delay(10_000L)
    }
}
```

---

## 3. 独立模态焦点栈与无障碍隔离

渲染可见性与输入焦点是两个正交概念：半透明的 `GlassAlertDialog` 或 `MenuHost` 下面可能仍需要保留底层画面，但**绝不允许键盘 `Tab` / `Enter` 或 TalkBack 穿透到后面的页面或 WebView**。

### 工作机制

1. **`UIKitRoot` 维护独立的 `ModalFocusCoordinator` 栈**（与 `SurfaceState` 渲染遮挡解耦）。
2. **`ModalSheet`、`GlassAlertDialog`、`MenuHost`、`GlassImageViewer` 自动注册 `ModalFocusLayer`**；任何时刻只有**栈顶**模态层处于可聚焦态，底层工作区及所有下层叠加弹窗都会自动收到：
   - `modalFocusBarrier(blocked = true)`：通过 `focusProperties { canFocus = false; onEnter = { cancelFocusChange(); activeTopFocusRequester?.requestFocus() } }` + `focusGroup()` 阻止焦点进入被覆盖子树，并在键盘用户按 `Tab` 时把焦点直接导向栈顶模态层；同时通过 `clearAndSetSemantics { hideFromAccessibility() }` 对 TalkBack 隐藏被覆盖层。
   - `LocalModalInputBlocked = true`：`GlassButton`、`GlassIconButton` 和 `Modifier.pressable` 自动拒绝对被覆盖层响应点击与键盘焦点（不改变视觉不透明度）。
3. **顶层切换自动清焦点**：每当 `activeTopId` 变化（打开弹窗、弹窗上叠确认框、关闭弹窗回到下层）时，`UIKitRoot` 自动执行 `focusManager.clearFocus(force = true)`，防止旧焦点残留在已被覆盖的输入框或按钮上。

### 在 `AndroidView` / `WebView` 中接入（必须保存并还原原始属性）

Compose 语义屏障无法自动透传进原生 `View`（如 `WebView`）。包裹 `AndroidView` 的容器必须订阅 `LocalModalInputBlocked.current`，并在解除屏蔽时**精确恢复进入屏蔽前保存的属性值**（禁止硬编码成 `FOCUS_BEFORE_DESCENDANTS` 或 `IMPORTANT_FOR_ACCESSIBILITY_AUTO`）：

```kotlin
private class WebViewContainerFrameLayout(context: Context) : FrameLayout(context) {
    private var modalInputBlocked = false
    private var savedDescendantFocusability = descendantFocusability
    private var savedImportantForAccessibility = importantForAccessibility

    fun setModalInputBlocked(blocked: Boolean) {
        if (modalInputBlocked == blocked) return
        modalInputBlocked = blocked
        if (blocked) {
            savedDescendantFocusability = descendantFocusability
            savedImportantForAccessibility = importantForAccessibility
            descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            for (i in 0 until childCount) {
                val child = getChildAt(i)
                if (child.hasFocus()) child.clearFocus()
            }
            if (hasFocus()) clearFocus()
        } else {
            descendantFocusability = savedDescendantFocusability
            importantForAccessibility = savedImportantForAccessibility
        }
    }
}
```

---

## 4. 按钮无障碍规范

- `GlassIconButton` 与 `GlassToolbarScope.Action` 强制要求传入非空白 `label`（运行时 `require(label.isNotBlank())` 校验），自动写入 `contentDescription` 与 `Role.Button`。
- `GlassButton` 与 `GlassIconButton` 在 `enabled = false` 或 `loading = true` 时仍保留 `Role.Button` 与 `disabled()` 语义，同时阻塞重复点击提交。
