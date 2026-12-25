# 无障碍声明 / Accessibility Statement

我们致力于让 Agents Anywhere 在 Web、Desktop、iOS 与 Android 各端都尽可能清晰、易用，并持续改进无障碍体验。

## 当前支持

- **语义化控件与辅助标签**：Web 与 Desktop 工作台基于可访问的原语组件构建，关键操作按钮与弹窗提供语义角色与标签；iOS 与 Android 原生界面尽量沿用系统标准控件与无障碍标签。
- **键盘导航与全局快捷键**：Web 与 Desktop 支持键盘焦点切换与全局命令面板快捷键（macOS `⌘K` / Windows 与 Linux `Ctrl+K`），方便纯键盘检索对话、设备与操作。
- **减弱动态效果**：尊重系统的减弱动态效果设置（Web 端遵循 `prefers-reduced-motion`，移动端跟随系统减弱动态效果选项），减少非必要过渡动画。
- **深浅色对比度**：全端提供深色与浅色主题，并在正文与关键状态提示中保持清晰可读的色彩对比度，避免仅靠单一颜色传递关键状态。
- **系统字号缩放**：iOS 与 Android 原生界面支持跟随系统动态字体 / 字体缩放比例。

## 已知限制

我们仍在持续完善无障碍覆盖，目前存在以下已知局限：

- **内嵌终端画布**：基于终端模拟画布渲染的交互式终端对屏幕阅读器的朗读与光标跟踪支持有限。
- **复杂实时视图**：部分高频流式更新的对话时间线、长代码差异（Diff）及自定义画布区域在屏幕阅读器下的焦点管理与朗读体验仍有提升空间。

## 反馈无障碍问题

如果你在使用过程中遇到任何无障碍障碍或有改进建议，欢迎通过以下方式告诉我们：

- 在本仓库提交 [GitHub Issue](https://github.com/anywhere-labs/Agents-Anywhere/issues/new/choose)；
- 或发送邮件至 `t4wefan@qq.com`（请尽量注明使用的客户端、操作系统及辅助技术名称，方便我们复现与改进）。

---

## English

We are committed to making Agents Anywhere usable and accessible across Web, Desktop, iOS, and Android, and to continuously improving our accessibility support.

### What We Support

- **Semantic controls & labels**: The Web and Desktop workbench uses accessible UI primitives with semantic roles and labels for dialogs and primary actions; iOS and Android native views rely on platform-standard controls and accessibility labels where possible.
- **Keyboard navigation & shortcuts**: Web and Desktop support keyboard focus navigation and the global command palette shortcut (`⌘K` on macOS, `Ctrl+K` on Windows/Linux) to switch sessions, devices, and actions without a pointer.
- **Reduced motion**: Interfaces respect OS reduced-motion preferences (`prefers-reduced-motion` on Web/Desktop and system reduce-motion settings on mobile).
- **Light & dark contrast**: Both dark and light themes are supported with legible contrast for primary text and status indicators, avoiding color-only status cues where practical.
- **System font scaling**: Native iOS and Android interfaces follow system Dynamic Type and font-scaling settings.

### Known Limitations

We are actively working to broaden accessibility coverage. Current known limitations include:

- **Embedded terminal canvas**: Interactive terminals rendered via a terminal emulator canvas have limited screen-reader narration and cursor-tracking support.
- **Complex real-time views**: Rapidly streaming timelines, large inline code diffs, and certain custom views may still have rough edges for screen-reader announcements and focus management.

### Feedback

If you encounter an accessibility barrier or have suggestions for improvement, please let us know:

- Open a [GitHub Issue](https://github.com/anywhere-labs/Agents-Anywhere/issues/new/choose); or
- Email `t4wefan@qq.com` (please include your client, OS, and assistive technology if applicable so we can reproduce and address it).
