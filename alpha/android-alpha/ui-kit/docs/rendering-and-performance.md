# 渲染管线、性能预算与回归验证（Rendering & Performance）

本指南解释 `:ui-kit` 液态玻璃的底层渲染架构、降级路径与功耗/显存约束。这些实现细节全部保持 `internal`（由 `UIKitPublicApiGuardTest` 守护），业务代码只需使用公开的三层 API 即可自动获得全部优化。

---

## 1. 场景中心架构：`GlassStage` + 按需条带金字塔

每个 `GlassStage(backdrop = BackdropPolicy.Live)` 拥有一个独立的背景捕获层与共享模糊金字塔，彻底消除早期「每个玻璃控件各自录屏 + 各自建 4 层模糊链」的冗余显存与带宽开销：

1. **物理树隔离防循环采样**：`topBar`、`bottomBar`、`floatingOverlay` 在 Compose 布局树上严格作为 `content` 录屏层的兄弟节点，结构上不可能递归录制自身。
2. **局部坐标稳定（0 抖动）**：子控件通过相对 `GlassStage` 的中心点反推未缩放局部坐标 `posInStage`，整页平移或按压缩放（`Press.Scale` / `liquidScale`）时不会触发区域重算或金字塔失效。
3. **自动按需区域收集与 0～2 条带聚类（`BackdropRegionRegistry` + `BackdropRegionPlanner`）**：
   - 每个活跃 Live 玻璃控件与活跃 `SoftEdge` 自动向所属 `GlassStage` 注册其覆盖矩形（按 64px 粗网格量化，消除微移抖动）；
   - 当活跃消费者为 **0**（例如只有 `Prominent`/`Subtle` 按钮，或 `SoftEdge` 的 `activation` 返回 `0f`）：自动跳过 `contentLayer` 录制并释放金字塔纹理（**0 录制、0 FBO、0 模糊**）；
   - 当活跃控件稀疏分布（如对话页顶栏 + 底栏、侧边栏顶柔边 + 底按钮）：聚类为 **1～2 条互不重叠的 8px 对齐条带**（每条含 `1/2 → 1/4 → 1/8` 模糊层），跳过中间 55%～95% 空白区域的降采样与模糊；
   - 当覆盖面积占比 `>= 78%`（如满屏多玻璃卡片）：自动合并为 1 份全屏金字塔，避免反复切分与穿帮。
4. **单调版本与条带变更同步**：
   - 兄弟控件挂载/卸载导致条带原点偏移时，立即通知同条带的静止观察者刷新 `opticalLayer`，避免采样错位；
   - `PyramidBand` 的 `version` 与 `resourceGeneration` 生命周期严格单调递增，0 消费者释放再恢复时永不发生版本撞车；
   - 处于 `SurfacePhase.Transitioning` 冻结态时，若条带布局发生变化仍允许按需对齐新条带原点。

---

## 2. 单 Pass 融合着色与 0-FBO 快速路径

| 渲染路径 | 触发条件 | 离屏 FBO / Stencil | 说明 |
| --- | --- | --- | --- |
| **Live（API 33+）** | `GlassStage(Live)` + `GlassMode.Blur` + `GlassStyle.Regular / Sheet` | 单控件 1 个 `opticalLayer` + 共享条带金字塔，0 `clipPath` Stencil | `FUSED_GLASS_AGSL` 单 Pass 计算 1 次 SDF/梯度，同步完成边缘折射、半尺寸细节 + `1/8` 宽模糊非线性文字柔化、色调、浅色内斜角、1.0× 极坐标高光细边与 SDF 抗锯齿。 |
| **Live 降级（API 31–32）** | `GlassStage(Live)` + API 31–32 | 复用共享 `1/8` 宽模糊层（0 RuntimeShader） | 贴图叠加标定面纱与细边，保持轻量流畅。 |
| **Static / Prominent / Subtle** | `BackdropPolicy.Static`、`GlassStyle.Prominent / Subtle` 或弹窗内 `sheetGlass = false` | **0 FBO、0 Stencil**（`punchOutInterior = false`） | 纯解析阴影 + 标定实色/半透明表面 + 单 Pass 边缘高光；彻底替代旧版 `OnGlass` 二次录屏套娃。 |
| **Off / 省电降级** | API `< 31`、`GlassMode.Off` 或系统省电 | **0 FBO、0 AGSL** | 干净不透明表面 + 细线轮廓，保证对比度与续航。 |

### `SoftEdge` 管线（`Core → Halo → Scrim`）

- 在 API 33+ 上直接从所属金字塔条带的 `1/4`（Core，单 Pass 9-tap AGSL 高斯）与 `1/8`（Halo，单 Pass 13-tap 宽扩散）裁切渲染，再叠加上层渐变 `Scrim`；
- 全程 0 `RenderEffect.createBlurEffect`、0 `Offscreen saveLayer`、0 独立全屏录屏；
- `EdgeActivation.OnScroll` 在列表回到顶部时输出 `0f`，自动释放柔边对应的条带消费者。

### 按压预算（0 重组 / 0 金字塔重录）

- `GlassButton`、`GlassIconButton`、`GlassToolbarGroup` 的按压缩放、亮度与指尖跟随高光由 `GlassPressController` 在前景 Draw 阶段直接读取动画值绘制；
- 静止背景上连续长按或高频点按保持 **0 宿主重组、0 金字塔重建、0 `opticalLayer` 重录**。

---

## 3. 非 Compose 混合内容刷新

`GlassStage` 默认通过 Compose 绘制失效自动递增背景脏版本号。如果背景包含非 Compose 自绘内容（例如 `WebView` 或自定义原生 `SurfaceView`），在容器的 `dispatchDraw` 中通知框架即可实现「滚动时 120Hz 同步刷新、静止时 0 帧空转」：

```kotlin
val invalidator = LocalBackdropInvalidator.current
// 在自定义 FrameLayout.dispatchDraw(canvas) 中调用：
invalidator?.invalidateContent()
```

---

## 4. `:ui-kit-sample` 基准与回归套件

无需启动完整业务 App，直接在独立示例 `:ui-kit-sample` 中复现全部性能与渲染边界场景：

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
./gradlew :ui-kit-sample:assembleDebug
adb install -r ui-kit-sample/build/outputs/apk/debug/ui-kit-sample-debug.apk

# 1. 14 块实时玻璃持续滚动压测（深/浅色）
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode stress --es theme dark --ef frost 0.5 --ez animate true

# 2. 同几何 Static 0-FBO 基线对照
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode static_stress --es theme dark --ef frost 0.5 --ez animate true

# 3. 连续按压预算校验（核验 Host recompositions=1、Pyramid +0、Optical +0）
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode press_budget --es theme dark --ef frost 0.5 --ez animate true

# 4. 零消费者自动直通校验（仅 Prominent 按钮 -> 0 活跃条带、0 金字塔重建）
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity \
  --es mode empty_live --es theme dark --ef frost 0.5 --ez animate true

# 5. 条带边界回归探针（点击屏幕步进）：
#    probe_pair        —— 兄弟控件增删致条带原点偏移时，静止右按钮保持纯绿
#    probe_frozen_pair —— Transitioning 冻结态挂载新兄弟控件仍正确对齐新条带
#    probe_soft        —— SoftEdge 1 -> 0 -> 1 切换跨红/绿背景无黑带残影
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity --es mode probe_pair --es theme dark --ef frost 0.5
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity --es mode probe_frozen_pair --es theme dark --ef frost 0.5
adb shell am start -n dev.anywherelabs.uikit.sample/.SampleActivity --es mode probe_soft --es theme dark --ef frost 0.5
```

> **模拟器测量局限**：AVD（如 Pixel 9 API 36）运行在主机 OpenGL/SwiftShader 桥接之上，适合相对对比（显存条目数、金字塔覆盖率、重组/重录增量与视觉像素回归）；真机电池功耗与热降频特性仍需在实体设备（Adreno / Mali GPU）上单独确认。
