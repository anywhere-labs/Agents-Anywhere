# DSH Bridge Next 验证记录

## DSH 0.2.3-alpha.4 测试基线与适配（2026-12-06）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.3-alpha.2` 升到 `0.2.3-alpha.4`，同步升级 `cordis` 4.2.0-alpha.3、`cordis-plugin-{group,include,loader}` 1.2.0-alpha.3、`schemastery` 3.20.0-alpha.3（`resolutions` 同步）以及 `react` / `react-dom` 19.3.1（`@types/react` ~19.3.2、`@types/react-dom` 19.3.0）；按 alpha.3/alpha.4 拆包将 `@deepseek-ai/dsh-tool-executor-native` 替换为 `@deepseek-ai/dsh-tool-registry-native`，并补齐测试夹具所需的 `@deepseek-ai/dsh-session-data`、`@deepseek-ai/dsh-session-data-persisted`、`@deepseek-ai/dsh-session-store`。`peerDependencies.react` 放宽为 `^18.3.1 || ^19.3.1` 以覆盖 0.2.3-alpha.3 起升级的 React 19 客户端运行时；Cordis（`~4.2.0-alpha.1`）、Schemastery（`~3.20.0-alpha.1`）与 Typert（`>=0.2.0-rc.1 <0.3.0-0`）范围已覆盖新版本，不变。

需要适配的行为与测试迁移：

- **侧边会话（`/side`，`origin: 'side'`）不扫描、不同步。** DSH 0.2.3-alpha.4 在 `SessionHeader.origin` 新增 `'side'`（`docs/persistence-changes/2026-11-20-side-session-origin`）。插件原先在 `visibility.ts`、`sessions/source.ts` 与 `native.ts` 中只按 `origin === 'subagent'` 排除子代理，会把侧边会话同步到 AA。现改为统一以 `isHiddenOrigin(origin)` 排除所有非空 `origin`（包括 `subagent` 与 `side`），并在入口层（`NativeSessionSource.refreshRecords`、`observe`、`state`、`NativeRuntime` 会话/Agent 事件监听以及 `RuntimeRouter` 非原生回退列表）直接跳过隐藏 `origin`，不保留记录、不进入 `candidates()` / `session.inventory.complete`、不读取磁盘或触发 `SyncFeed` 变更，仅保留 `visible(id)` 的轻量短路检查；普通会话分叉（无 `origin`）照常同步。新增可见性单元测试与基于真实 `readonlyView().fork(..., { meta: { origin: 'side' } })` 的集成测试，验证持久化与运行中侧边会话均不被扫描或观察，且不进入列表、同步流、状态或快照（`getSessionState` 返回 `availability: 'missing'`）。
- **DeepSeek 路由隐藏非默认 `off` 推理档位。** DSH 0.2.3-alpha.4（PR #9860）在模型选择器中对 `deepseek-account`、`deepseek-official` 隐藏 `off` 推理档位（除非该模型 `defaultEffort === 'off'`）。`catalogs.ts` 新增 `visibleReasoningEfforts` 对齐这一规则（`configuration.ts` 的校验仍沿用 `llm.resolveCallConfig`，兼容已有会话或模型默认 `off`），并补充单元测试与集成测试。
- **`apply_patch` 文件变更 Diff 卡片增强。** DSH 0.2.3-alpha.4 默认随 `edit` 开启 `apply_patch`（`apply-patch-default-on`）。`tools.ts` 的 `enrichToolResult` 现支持解析 `apply_patch` 成功提交的输出（`Success. Updated the following files:` / `Completed:` 下的 `A`/`M`/`D` 行）、`meta.diffs` 与 `*** Add File:` 新增文件内容，将其投影为 `file_change` 卡片并区分 `add`/`update`/`delete`（失败或未执行条目不变），并补充单元测试。
- **Session 拆包与测试夹具迁移。** 0.2.3-alpha.4 将 `SessionStore` 拆入 `@deepseek-ai/dsh-session-store`，会话创建统一改为 `ctx.sessionData` 配合 `ctx.sessions.prepare/enter/announce`（`session-data-package`、`session-store-package`、`session-construction-data`）。测试夹具与集成测试（`tests/fixtures/{native-runtime,command-runtime,agent-runtime,corrupt-history}.ts`、`tests/integration/{runtime-events,runtime-state}.test.ts`、`tests/benchmarks/startup.ts`）随之迁移，并修正 `native-runtime.ts` 中 `session/title` 用户标题夹具携带非空 `messageSeqs` 的旧写法（0.2.3-alpha.4 的 V4 持久化解码严格校验 `source.kind === 'user'` 的标题必须为空 `messageSeqs`），同时移除 `SessionController` 已删除的 `nativeOpen` 选项。插件 `src/**` 仅从 `@deepseek-ai/dsh-session` 运行时导入 `SessionLogOffset` 并通过 `ctx.sessions` / `ctx.sessionQuery` / `ctx.sessionController` 读写，无需改动，继续兼容 DSH `0.2.0-rc.1` 至 `0.2.3-alpha.4`。
- **`ui-primitives` 动态插件与产物检查脚本。** 0.2.3-alpha.3 起 `@deepseek-ai/dsh-client-ui-primitives` 改为 `immediately: true` 动态插件（`client-packages-dynamic-plugins`），Node 侧包根仅导出空 `apply`。DSH 明确保留浏览器 `require('@deepseek-ai/dsh-client-ui-primitives')` 与 TypeScript 包根兼容，故 `src/client/**` 维持包根导入以兼容 0.2.0–0.2.2；`scripts/test-locale.ts` 新增 `loadTestPrimitives` 按 `__ModuleLoader__` 协议加载 `./client` 多 chunk 产物，并在 `scripts/check-client.ts` 中接入，移除原先针对包根 ESM 的 CSS `registerHooks`。

结果：

- 本机 Node 24.22.3 上 `corepack yarn check`（`check:deps`、`typecheck`、`build`、`check:build`、`test`）exit 0：265 项测试中 263 项通过、0 项失败、2 项跳过（本机未启动 Docker / PostgreSQL，`AGENT_SERVER_TEST_DB_URL` 未配置，跳过两项需要后端 PostgreSQL 的探针测试）。
- 在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.3-alpha.4` 安装 `npm pack` 打出的插件包（在 profile 的 `pnpm-workspace.yaml` 中设置 `allowBuilds: { "@dataiku/uv": false }` 跳过 pnpm 11 的安装脚本拦截）：安装成功，`dsh --profile aa-024-smoke --dump-config` 包含 `agents-anywhere-bridge-next` 配置行，且 `pnpm peers check` 对本插件无 peer 不满足告警。

对照 alpha.4 比 alpha.2 新增的 52 份升级指南（另有 3 份修改）和 6 份会话持久化变更记录（另有 1 份修改），核对过、无需改动 `src/**` 的部分：

- `react-19-client-runtime`：`src/client/**` 未使用 React 19 移除的 API，在 React 19.3.1 类型与 `check:build` 挂载测试下通过。
- `models-remote`、`desktop-files-remote`、`message-feedback-live-sessions`：`catalogs.ts` 直接查 `ctx.get('llm')`，不调用已迁移的 `sessionController.modelCatalog()`、原生文件操作或消息反馈接口。
- `cordis-emit-error-isolation`、`cordis-listener-removal-snapshot`：插件 `src/**` 不调用 `ctx.emit()`。
- `invalid-tool-arguments-code`：继续生成按钮动态读取 `sessionController.projections()`，自动跟随官方可继续错误码集合。
- `tool-call-parent`、`tool-registry-roots`、`environment-protocol-1`：插件不直接执行工具或读取 `ToolExecution.parent`，历史投影照常处理工具调用与 `workspace-root/change`（含新增可选 `environment` 字段）。
- 持久化新增消息来源（`im-message-source`、`plugin-reference-source`、`session-auto-resume-source`、`todo-reminder-source`）：`source.kind` 均不为 `'user'`，自动被 `isUserMessage` 过滤，不误同步为用户消息。
- `@deepseek-ai/dsh-home-paths`（`$DSH_HOME/<category>/<plugin>` 路径分类）：`dsh-bridge-next` 不向 `$DSH_HOME` 下写入任何文件（跨进程状态、账号与缓存均位于 `~/.agents-anywhere/`）；仅用于 `< 2.0.3` 旧版 Connector 上传的只读附件兜底路径 `legacyBridgeDirectory` 已对齐 `resolveDshHome` 规则（忽略纯空白 `DSH_HOME` 并展开开头的 `~`），并同步更新 [RUNTIME_READS.md](RUNTIME_READS.md) 中过时的旧端点镜像写入描述。
- 其余指南涉及插槽/主题/响应式属性、Chat 节点 hook、会话面板活动指示、SQLite 事件行、CUA、Forge、pi-ai、Office 与 Liveshare，插件未依赖受影响接口。

未做：需要本地 PostgreSQL 的两项后端探针测试；本机 Node 22 检查（由 CI 覆盖）；在真实 DSH Desktop 与 DSH 网页版中实际加载插件并操作 `/side` 侧边会话与 React 19 弹窗；Windows 与手机端实机验收。

## DSH 0.2.3 官方组件样式顺序（2026-11-23）

在 DSH Desktop Beta/Next（0.2.3-alpha.2）中，「远程控制」弹窗变窄：「登录和连接」折成两行，底部两个按钮从并排变成上下排。原因是 0.2.3 改由渲染器在页面挂载时插入官方组件库（`@deepseek-ai/dsh-client-ui-primitives`）的样式（DSH 仓库 `docs/upgrade-guide/v0.2.2-rc.2/client-module-metadata/`），插入位置在插件自行插入的样式之后；0.2.2 及以前组件库样式在页面 CSS 文件里，最先加载。于是插件里只用一个类名、覆盖官方组件同名属性的规则，在 0.2.3 上输给了组件库：

- 弹窗宽度：Modal 自己的 `.dialog { width: min(380px, 100%) }` 盖掉了插件的 560px（未登录）、480px（已登录）和 820px（运行日志）。
- 自建服务地址输入框：Input 的 `.wrap`（32px 高、`0 8px` 内边距）盖掉了插件的 44px 高、12px 内边距和圆角。

#829 只在 jsdom 里检查插件前端：那里没有组件库样式，也不做布局，所以当时没有发现。

修复：传给官方组件的类名一律用两个类名的选择器覆盖（`.dialog.accountDialog`、`.dialog .dialogContent`、`.section .input`、`.status .stateDot`、`.panel .recover`、`.panel .input`），优先级高于组件库的单类名规则，与插入顺序无关，在 0.2.2 及更早版本上效果不变。真正冲突的只有弹窗宽度和地址输入框两处，其余几处一并改写是为了满足下面的检查。`check:build` 新增检查：扫描 `src/client` 中传给官方组件的 `className`，对应 CSS 模块里如果有只由这个类名组成的选择器就失败；拿修复前的源码运行，9 处都被报出。

验证：

- 在无头 Chrome 中按 0.2.3 的顺序摆放样式（插件样式在前，用 alpha.2 组件库的 `Modal.module.css`、`Input.module.css` 编译出的样式在后）并量尺寸：修复前三种弹窗都是 380px、输入框 32px 高，与实机一致；修复后为 560、480、820px，输入框 44px 高、`0 12px` 内边距、12px 圆角。
- Node 24.22.3 与 Node 22.23.3 上 `corepack yarn check` 都通过，259 项测试全部通过。

未做：在 DSH Desktop 和 DSH 网页版中实际打开弹窗确认。

## DSH 0.2.3-alpha.2 测试基线与适配（2026-11-23）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.2-rc.5` 升到 `0.2.3-alpha.2`。alpha 版从 DSH master 切出：alpha.1 比 rc.5 多 2343 个提交，alpha.2 再加 5 个，rc.3 以来本记录列为「master 上尚未发布」的三项变化都在其中。alpha.2 用新版本号发布了 Cordis 家族，开发依赖随之改为 `cordis` 4.2.0-alpha.1，`cordis-plugin-group`、`cordis-plugin-include`、`cordis-plugin-loader` 1.2.0-alpha.1，`schemastery` 3.20.0-alpha.1（`resolutions` 同步）。Cordis 与 Schemastery 的 peer 加上 `~4.2.0-alpha.1`、`~3.20.0-alpha.1`。DSH 判断插件兼容性时预发布版本参与范围匹配，Typert peer `>=0.2.0-rc.1 <0.3.0-0` 已经包含 `0.2.3-alpha.2`，不变。

只升依赖时，类型检查、构建和产物检查都通过，集成测试有 11 项失败：0.2.3 的 SessionQuery 新增注入 `sessionProjections`，测试夹具在挂载 SessionQuery 前没有挂载会话投影，SessionQuery 和插件 Host 都没有启动。夹具改为先挂会话投影后全部恢复。官方组合本来就带会话投影，插件 `src/**` 不需要为此改动。

需要适配的两项行为：

- **action-card 代码块。** 0.2.3 的个性化推荐（推荐官方插件、个性化页面，web-app 与 sdk-app 组合默认挂载）改由模型在最终回答末尾写一个语言为 `action-card` 的代码块提出卡片（DSH 仓库 `docs/upgrade-guide/v0.2.2-rc.3/action-card-blocks/`）。DSH 聊天界面隐藏这个代码块，在回答下方显示卡片；插件原先把它当正文同步，AA 会显示里面的 JSON。现在历史投影去掉助手回复中的这类代码块，判定规则照搬 DSH Host 读取卡片的 `actionCardFences`（`@deepseek-ai/dsh-action-cards`）；用 DSH 的实现对拍 20 万条随机拼出的文本，去掉与否和 DSH 的判定完全一致。流式输出中未闭合的代码块同样去掉，只含卡片代码块的文本块不生成消息；用户消息和思考内容不处理。AA 不显示卡片本身，启用等操作仍在 DSH 中完成。投影版本不变，以免所有会话重新完整同步：已经同步到 AA 的旧回复不会主动重发，等该会话下次完整同步时才更新。
- **插件样式。** 0.2.3 的模块系统不再删除旧预设构建的插件自己插入的样式标签（`docs/upgrade-guide/v0.2.2-rc.2/client-module-metadata/`）。插件的 factory 被替换（HMR，或在插件页更新版本）后，新 factory 看到同名标签就跳过，页面一直用旧样式，直到刷新。现在同名标签已存在时原地改写内容，`check:build` 增加了对应检查。插件仍自己插入样式，不改用 `meta.stylesheets`：0.2.2 及更早版本会忽略 `meta`，插件就没有样式。停用插件后样式保留到刷新页面，这些样式都限定在插件自己的类名下。

结果：

- 本机 Node 24.22.3（0.2.3 的最低版本）与 Node 22.23.3（CI 为 22.23.2）上 `corepack yarn check`（check:deps、typecheck、build、check:build、test）都 exit 0，259 项全部通过，没有跳过，包括需要 PostgreSQL 的探针。Node 24.22.3 第一次全量运行时机器负载约 24，`local-ownership` 的两项因 Python Connector 没在时限内启动而失败；这两项只启动 Python Connector，不涉及 DSH 的包，单独重跑 3 次、全量重跑 1 次都通过。
- 在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.3-alpha.2` 安装 `npm pack` 打出的插件包，profile 的 `bundles` 包含插件，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行且没有诊断输出。PATH 上的 pnpm 是 11 时，安装会因 `@dataiku/uv` 的安装脚本被拦下而失败（`ERR_PNPM_IGNORED_BUILDS`，rc.5 同样如此，另行修复）；这次在 profile 的 `pnpm-workspace.yaml` 中拒绝这个脚本后再安装。

对照 alpha.2 比 rc.5 新增的 56 份升级指南（另有 2 份修改）和 7 份会话持久化变更记录，核对过、无需改动的部分：

- Cordis 4.0.0-rc.12（`cordis-root-and-intercept-metadata`）：插件不读 `ctx.root`、`Service.config`，也不用 `isolate` 或拦截元数据。Loader 1.0.0-rc.9 的条目校验（`cordis-loader-entry-validation`）接受插件的 `cordis.patch.yml`。
- Connection 移除 `authenticatedUrl`、`requestRejection`，默认 Token 登录迁入 Provider 插件，WebServer 路由默认要求认证（`connection-page-peer`）：插件不注册路由；交互流使用的 `browserPeer`、`createSharedFetchHandler` 和五个参数的 `wireStream.open` 仍然可用，审批和提问的集成测试通过。
- Client 模块元信息：旧预设构建的 bundle 照常加载，`dsh.client.inject` 仍然有效，插件不匹配 primitives 生成的类名；样式见上文。
- 设置里的「内置插件」和 `settings.plugins.tab` 插槽被删除（`settings-section-plugins-page`），会话面板与会话状态迁移（`session-panel-entries`、`session-status-package`）：插件只用 `sidebar.footer.action`、`plugins.bundle.config`、`plugins.detail.actions`，三个插槽都在。
- `sessionQuery.inspectSession` 被删除（`session-query-inspect-session-removed`）：插件不用它，Host 日志仍通过 `observeSession` 读取。
- 模型工具 `working_directory` 被删除，会话目录只由 Host 移动并记为 `workspace-root/change`（`working-directory-tool-removed`、持久化记录 `2026-11-13-workspace-root-change`）：AA 新建会话时传入的目录照常是会话的原始目录；会话被 Host 移到别的目录后，插件仍上报原始目录，与 rc.5 时一样。
- 系统消息改为按章节更新并标注通知来源（`system-prompt-integrations`），以及 SDK prompt 时区、紧急优先级通知、Computer Use 活动与输入提醒的持久化变化：这些写在 `system/message`、`developer/message` 和 `agent/inbox/spliced`，插件不同步；SDK 发出的消息来源仍是 `kind: 'user'`，照常同步为用户消息。
- 新事件 `action-cards/decision` 与 `workspace-root/change` 不生成时间线条目。压缩摘要改从 `compaction/summary` 事件读取（`compaction-summary-preview`），只影响 DSH 自己的聊天视图。
- Computer Use 新增的系统输入授权（`cua-system-input`）同样用 `approval` 意图提问，形状与应用授权相同并带中文文案，插件照旧显示为单选题。
- 子智能体初始任务改为来自父智能体的消息、`list_agents` 返回容量（`subagent-initial-task-source`、`list-agents-capacity`）：子智能体会话本来就不同步，`list_agents` 仍显示为普通工具调用。
- DSH 0.2.3 要求 Node.js 24.22.3 或 26.13.1 及以上（`node-24-22-3`）：插件 `engines` 仍包含 Node 22，供 0.2.0、0.2.1 使用；CI 继续在 Node 22 上检查，0.2.3 的下限由本机检查覆盖。
- 其余指南涉及 PTC、Computer Use 提供方、代码审阅（forge）、工作树、DeepSeek 鉴权和各工具的错误码，插件没有用到相关接口，工具失败照常显示为失败。

未做：在 DSH 网页版和 DSH Desktop 中实际加载插件、Windows、手机端实机验收；action-card 代码块和系统输入授权没有在真实模型对话中验证；样式原地更新只在 jsdom 中验证。

## DSH 0.2.2-rc.5 测试基线（2026-11-18）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.2-rc.4` 升到 `0.2.2-rc.5`。rc.4 到 rc.5 各包的 `package.json` 只改了版本号：Cordis 4.1.0、Schemastery 3.19.0 不变，不需要新增开发依赖，peer 范围不变。只升依赖、不改其他文件，检查全部通过，测试和插件 `src/**` 都无需改动。

本机 Node 22.23.3（CI 为 22.23.2）上 `corepack yarn check`（check:deps、typecheck、build、check:build、test）exit 0，251 项全部通过，没有跳过，包括需要 PostgreSQL 的探针；Node 24.14.0 上 `corepack yarn test` 同样 251 项全部通过。在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.2-rc.5` 执行 `dsh plugin --profile aa-025-smoke add "link:$PWD"` 成功，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行，`web` 行只剩 `fetchProvider: http`（即 rc.5 的新默认）；除 pnpm 对 `link:` 依赖的通用 peer 提示外没有报错。

rc.4 到 rc.5 只有 3 个提交，核对过、无需改动：

- 网页搜索不再固定使用 DeepSeek Search API（DSH 仓库 `docs/upgrade-guide/v0.2.2-rc.4/web-search-deepseek-model-default/`）：基础组合去掉了 `web.searchProvider`，由 `dsh-web` 按模型路由选择。使用 DeepSeek 模型的会话改用旧版 Messages 搜索，每次搜索向会话日志追加一条 `web/deepseek-search-llm-request` 事件。这个事件类型从会话格式的初始基线起就有，插件的历史投影不为它生成时间线条目；同步队列按字节计入它，超过上限时与其他事件一样折叠为一次重新校准。插件不引用任何网页搜索相关的包。
- 实验性 liveshare 的一个测试改用真实时钟，不影响运行时。

上一节记下的三项 master 变化（Client 模块改由 renderer 安装样式、Cordis 4.0.0-rc.12、Connection 默认 Token 登录迁入 Provider 插件）都还没有进入 rc.5。

未做：DSH Desktop、Windows、手机端实机验收。

## DSH 0.2.2-rc.4 测试基线（2026-11-18）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.2-rc.3` 升到 `0.2.2-rc.4`。rc.3 到 rc.4 各包的 `package.json` 只改了版本号：Cordis 4.1.0、Schemastery 3.19.0 不变，不需要新增开发依赖，peer 范围不变。只升依赖、不改其他文件，检查全部通过，测试和插件 `src/**` 都无需改动。

本机 Node 22.23.3（CI 为 22.23.2）上 `corepack yarn check`（check:deps、typecheck、build、check:build、test）exit 0，251 项全部通过，没有跳过，包括需要 PostgreSQL 的探针；Node 24.14.0 上 `corepack yarn test` 同样 251 项全部通过。Node 24 第一次全量运行时，`local-ownership` 的「CLI ownership blocks both RPC launchers」失败了一次：并发负载下 Python CLI Connector 没在约 6 秒内打印 `backend-ready`。这项测试只启动 Python Connector，不涉及 DSH 的包；单独重跑 5 次、全量重跑 1 次都通过。在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.2-rc.4` 执行 `dsh plugin --profile aa-024-smoke add "link:$PWD"` 成功，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行；除 pnpm 对 `link:` 依赖的通用 peer 提示外没有报错。

rc.3 到 rc.4 只有 6 个提交，核对过、无需改动：

- DeepSeek 以内容安全拒答（`stop_reason: "refusal"`）结束回复时，错误码从 `MALFORMED_RESPONSE` 改为新增的 `CONTENT_REFUSED`（DSH 仓库 `docs/upgrade-guide/v0.2.2-rc.3/deepseek-refusal-code/`），已经流式输出的回复只记在 `assistant/attempt` 里。用 rc.4 自带的拒答会话快照（`snapshots/session/deepseek-content-refusal/`）回放插件的历史投影：流式期间的草稿在 `assistant/attempt` 到达时删除，重新读取历史也不包含它；回合结束后 AA 收到「DSH 本轮执行失败」卡片，内容是 DSH 的英文原文。DSH 的可继续判断不包含 `CONTENT_REFUSED`，卡片上没有「继续」。
- 实验性 liveshare 的隧道进程改在 Host 的 Electron Node 模式下启动，插件不使用 liveshare。

上一节记下的两项 master 变化（Client 模块改由 renderer 安装样式、Cordis 4.0.0-rc.12），以及 Connection 默认 Token 登录迁入 Provider 插件，都还没有进入 rc.4。

未做：DSH Desktop、Windows、手机端实机验收。

## DSH 0.2.2-rc.3 测试基线（2026-11-13）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.2-rc.1` 升到 `0.2.2-rc.3`。rc.3 自带的 Cordis 4.1.0（`cordis-plugin-group`、`cordis-plugin-include`、`cordis-plugin-loader` 1.1.0）和 Schemastery 3.19.0 与 rc.1 相同，peer 范围不变。新增开发依赖 `@deepseek-ai/dsh-error`：rc.3 把 `HarnessError` 拆到这个包，`dsh-llm`、`dsh-attachment`、`dsh-sandbox` 只把它列为 peer 依赖。

只升依赖、不改其他文件时：

- 类型检查报 3 处 `Cannot find module '@deepseek-ai/dsh-error'`，都来自上面三个包的类型声明。补上开发依赖后通过。
- `check:build` 渲染设置面板时抛出 `ReferenceError: HTMLButtonElement is not defined`：rc.3 的 `dsh-client-ui-primitives` 在 `Menu` 里用 `instanceof HTMLButtonElement` 处理焦点，产物检查的 jsdom 环境原先没有暴露这个全局。`scripts/check-client.ts` 补上后通过，真实浏览器不受影响。
- 测试和插件 `src/**` 都无需改动。

修正后：本机 Node 22.23.3（CI 为 22.23.2）上 `corepack yarn check`（check:deps、typecheck、build、check:build、test）exit 0，250 项全部通过，没有跳过，包括需要 PostgreSQL 的探针；Node 24.14.0 上 `corepack yarn test` 同样 250 项全部通过。在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.2-rc.3` 执行 `dsh plugin --profile aa-023-smoke add "link:$PWD"` 成功，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行；除 pnpm 对 `link:` 依赖的通用 peer 提示外没有报错。

`0.2.2-rc.3` 于 2026-11-13 发布，发布后 24 小时内在本地安装同样需要设置 `YARN_NPM_MINIMAL_AGE_GATE=0`（CI 已设置）。本机如果沿用旧的 `server/uv.lock`，两个 Python 探针会因为 SQLAlchemy 2.0 没有 `await_` 而失败（Server 自 #559 起用到 SQLAlchemy 2.1）；执行 `uv lock --project server --upgrade-package sqlalchemy` 后通过。CI 每次重新解析依赖，不受影响。

对照 rc.1 之后的升级指南（DSH 仓库 `docs/upgrade-guide/v0.2.2-rc.1/`）和会话持久化变更记录，核对过、无需改动的部分：

- 空 prompt 继续生成：rc.3 的 SessionController 接受空内容的 prompt，在可重试的失败之后继续生成，并写入一条 `source.kind: 'retry'` 的空 `user/message`。插件只把 `source.kind: 'user'` 的消息同步为用户消息，自己也不发空内容，所以 AA 不会出现空气泡，也不会误触发继续生成。AA 目前没有这个入口。
- `Session.append` 新增批量写入，整批提交后再逐个通知。插件只读取回调传入的事件，后续处理都是异步的。
- 子 Agent 的判定改为只看 `header.origin === 'subagent'`（移除了运行时归属 `roots()`、`isOwnedBy`），与插件一直使用的判定一致。
- 运行时上下文消息改用 `<system-reminder>` 包装，新增 `team/mode` 事件、`subagent/catalog` 第 3 版和 Team 任务的 `ownerName`：插件不同步这几类记录。
- 审批拒绝、附件读取等工具失败现在带 `error.name` 与 `error.code`，插件照常显示为失败。
- 实验性 Computer Use 新增「移动鼠标指针」授权，同样使用 `approval` 意图，自带中文文案，没有对象名。AA 显示为标题「授权请求」、选项「本会话允许」「拒绝」的单选题，现有单元测试覆盖这种形状。
- 侧栏与插件管理页的插槽契约（`sidebar.footer.action`、`plugins.bundle.config`、`plugins.detail.actions`），以及 Connection 的 `browserPeer`、`createSharedFetchHandler` 和五个参数的 `wireStream.open` 都没有变化。macOS 窗口拖动区域的新规则只影响自定义浮层，插件使用官方 `Modal` 与 `Menu`。

rc.3 之后 DSH master 上尚未发布、下次升级要复核的变化：

- Client 模块改由 renderer 安装样式。插件仍自己插入样式标签，可以正常加载，但热更新或停用插件后，旧样式要刷新页面才会消失；改用 `meta.stylesheets` 会让旧版 DSH 加载不到样式，需要保留回退。
- master 上的 `@deepseek-ai/cordis` 已合入上游 Cordis 4.0.0-rc.12（`ctx.root`、`Service.config` 等改名），插件没有用到这些接口；如果发布的版本超出 4.1.x，需要放宽 peer。

未做：DSH Desktop、Windows、手机端实机验收。

## DSH 0.2.2-rc.1 测试基线（2026-11-04）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.1-rc.2` 升到 `0.2.2-rc.1`；Cordis 对齐 0.2.2 线（`cordis` 4.1.0，`cordis-plugin-group`、`cordis-plugin-include`、`cordis-plugin-loader` 1.1.0），`schemastery` 升到 3.19.0。Cordis 与 Schemastery 的 peer 从 `~4.0.4`、`~3.18.4` 放宽为 `~4.0.4 || ~4.1.0`、`~3.18.4 || ~3.19.0`，否则在 0.2.2 profile 中安装会提示 peer 不满足。DSH 0.2.2 仍只按 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` peer 判断插件兼容性（预发布版本参与匹配），Typert peer `>=0.2.0-rc.1 <0.3.0-0` 不变，`0.2.2-rc.1` 在范围内。新增开发依赖 `@deepseek-ai/dsh-util-file-drag`（`dsh-client-ui-primitives` 的类型声明引用它，但只把它列在自己的 devDependencies 里）和 `@deepseek-ai/dsh-tool-executor-native`（测试夹具使用）。

只升依赖、不改其他文件时：

- Client 类型检查有 2 处错误：一是 `Cannot find module '@deepseek-ai/dsh-util-file-drag'`；二是 `@shikijs/types` 用到 `Symbol.dispose`，因为 0.2.2 的 `dsh-client-ui-primitives` 类型新引用了 `@shikijs/langs/typescript`。补上开发依赖，并在 `tsconfig.client.json` 的 `lib` 中加入 `ESNext.Disposable` 后通过。
- 224 项测试中 13 项失败，都是 Agent 收到消息后没有进展。0.2.2 把工具执行从 AgentLoop 中拆成按作用域选择的执行器插件；夹具没有加载执行器时，回合直接以 `The selected tool executor is unavailable. Load an executor in this composition before running the agent.` 结束。`tests/fixtures/agent-runtime.ts` 在 `dsh-tools` 旁加载 `dsh-tool-executor-native` 后恢复。官方 0.2.2 组合自带 `tool-executor-native`（见下方 `--dump-config`），插件 `src/**` 无需改动。

修正后（含下面 approval 意图的两项新测试）：本机 Node 22.23.3（CI 为 22.23.2）上 `corepack yarn check`（typecheck、build、check:build、test）exit 0，226 项全部通过，没有跳过，包括需要 PostgreSQL 的探针；Node 24.14.0 上 `corepack yarn test` 同样 226 项全部通过。在全新临时 `DSH_HOME` 中，用官方 `@deepseek-ai/dsh@0.2.2-rc.1` 执行 `dsh plugin --profile aa-022-smoke add "link:$PWD"` 成功，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行；除 pnpm 对 `link:` 依赖的通用 peer 提示外没有报错。

`0.2.2-rc.1` 于 2026-11-04 发布。Yarn 默认的最短发布时间（`npmMinimalAgeGate`，24 小时）会隔离刚发布的版本，CI 的 DSH plugin job 已设置 `YARN_NPM_MINIMAL_AGE_GATE=0`；发布后 24 小时内在本地安装需要同样设置。

对照 0.2.2 发布说明核对过、无需改动的部分：

- 模型选择走官方 SessionController 的 `selectModel`，不依赖已被禁止的 `agent/request` 改路由。
- 会话投影只用 `snapshot(session, keys)` 和 `restore`，没有用到弃用的 `stateOf`、`cachedSnapshot`。
- 子 Agent 仍按 `header.origin === 'subagent'` 隐藏。0.2.2 起普通分支不再被标成子 Agent，会照常同步到 AA。
- 原生 Plan 服务的 `get`、`set` 接口不变；PTC 子调用事件名不变；会话日志格式迁移包与 0.2.1 相同，没有新增迁移。
- 图片数量和大小上限读取 DSH 的 `imageLimits`，0.2.2 把单张上限提高到 50 MiB 后自动生效。
- DSH 0.2.2 要求 Node.js 24.9 及以上；插件 `engines` 仍兼容 Node 22，供 0.2.0、0.2.1 使用。

需要适配的行为变化：0.2.2 的提问新增 `approval` 意图，实验性 Computer Use（`@deepseek-ai/dsh-cua`）的应用授权改用这种意图提问（0.2.1 是普通单选题）。插件原先把不认识的意图留给官方客户端，这类授权就不会出现在 AA 里。现在插件按 DSH 文档允许的方式，把它当普通单选题显示：选项就是 DSH 给出的允许、拒绝和可选的始终允许，`allowCustom: false`。Computer Use 把任何自填答案都当作拒绝，并记住这次拒绝，所以插件拒收这类问题的自填内容。原生问题和选项是英文，插件改用意图 `display` 里的中文问题、说明和允许文案，拒绝和始终允许由插件显示为「拒绝」「始终允许」，回答仍提交原始选项；没有中文文案时显示原文。其他不认识的意图仍留给官方客户端。单元测试覆盖表单与校验；集成测试用官方 `userQuestions.ask()` 提出 approval 问题，确认 AA 收到单选题、自填内容被拒、选择后 `ask()` 得到原始选项。

未做：DSH Desktop、Windows、手机端实机验收；Computer Use 授权的实机表现。

## DSH 0.2.1-rc.2 测试基线（2026-10-21）

`@deepseek-ai/dsh-*` 开发依赖从 `0.2.0-rc.2` 升到 `0.2.1-rc.2`；Cordis 插件对齐 0.2.1 线（`cordis-plugin-group` 1.0.5、`cordis-plugin-include` 1.0.10、`cordis-plugin-loader` 1.0.6）；新增 `@deepseek-ai/dsh-api-remote-access`；删除 `@deepseek-ai/dsh-invariants`（0.2.1 线没有发布版本，仓库内零引用）。peer 范围 `>=0.2.0-rc.1 <0.3.0-0` 不变，但自动化检查只覆盖 `0.2.1-rc.2`，范围内其他版本只做声明。安装时 `@deepseek-ai/dsh-working-directory` 的 peer 未满足提示来自官方 `dsh-api-session-controller`，不影响检查。

只升依赖、不改测试时，按 CI 的 DSH plugin job 配置（Linux、Node 22.23.2、uv 0.12.3、Python 3.12、PostgreSQL 17）运行 `corepack yarn check`：196 项中 5 项失败，原因都是 0.2.1 的接口变化，插件 `src/**` 无需改动：

- `@deepseek-ai/dsh-session-persistence-jsonl` 不再提供默认导出：`SyntaxError: The requested module '@deepseek-ai/dsh-session-persistence-jsonl' does not provide an export named 'default'`，`runtime-commands.test.ts` 整个文件无法加载。
- Gateway 与 SessionController 注入 `remoteAccess`，夹具没有加载时 Gateway 不会启用：`Cannot read properties of undefined (reading 'invoke')`。
- 进程内 Gateway 调用必须带上存活的 owner Peer：`Cannot read properties of undefined (reading 'signal')`（`gateway`、`runtime-startup` 中的两个用例）。不带 Peer 时，原本断言“应当拒绝”的调用也会因为这个 TypeError 通过，补上 Peer 后这些断言才恢复原意。
- Connection 共享 fetch 的签名变为 `fetch(request, peer)`。测试里远程客户端提交 `$events/result` 时没有传 Peer，回答被拒（`result.ok === false`）。插件源码在 #339 已改为传入 owner Peer。

修正后，同一配置下 `corepack yarn check` exit 0：204 项全部通过，没有跳过（包括两条 PostgreSQL 探针）。

已排除：`typert gateway: forwarded Remote event source was removed` 不是官方 Gateway 的缺陷。它出现在上面最后一项失败之后：用例在 `await first` 之前就已失败，teardown 时 Gateway 注销事件源，拒绝了还没有被等待的 `ask()`，形成未处理拒绝，node:test 把它报告为该用例的错误，原始的断言失败反而看不到。修好回答路径后，这条用例无需跳过。

Windows 本地另有一批失败与 0.2.1 无关，CI 不受影响，不在本次范围：`Include` 收到裸 Windows 路径（`ERR_INVALID_URL_SCHEME: The URL must be of scheme file`）；uv 的 venv 启动器使 spawn 得到的 pid 不是持有租约的解释器 pid；`TEMP` 为 8.3 短路径时 `machine-state` 路径断言不等；未开启开发者模式时创建符号链接报 `EPERM`；环境变量名不区分大小写，`NO_PROXY` 与 `no_proxy` 无法分开测试；在普通文件下读取路径时 Windows 返回 `ENOENT` 而不是 `ENOTDIR`。

未做：DSH Desktop、手机端实机验收。

## DSH 0.2.0-rc.2 与版本声明统一（2026-09-30）

DSH 开发依赖统一升级到 `0.2.0-rc.2`；Typert peer 从精确的 `0.2.0-rc.1` 改为范围 `>=0.2.0-rc.1 <0.3.0-0`。DSH 0.2.0-rc.2 起在安装和 profile 启动时按 DSH peer 检查插件，精确版本会让后续 rc 拒绝加载插件。握手上报的 `runtimeVersion` 与 `bridgeVersion` 改为运行时读取，不再写死。兼容旧版 DSH 的代码分支不变。

rc.2 实机可用由维护者实测确认。`corepack yarn check` 在 rc.2 依赖下完成类型检查、构建、产物检查和 **180 项插件测试**，全部通过；新增断言确认握手上报的版本与 Host 的 Typert 包及插件 `package.json` 一致。按 DSH 的规则（`semver.satisfies`，`includePrerelease: true`）核对范围：`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.x` 正式版及其 rc 满足，`0.1.x` 和 `0.3.0-rc.1` 起不满足。本次没有重新做 DSH Desktop、Windows 或手机实机验收。

## DSH 0.2.0-rc.1 适配（2026-09-28）

插件源码版本保持 `2.0.1`，DSH 依赖和 Typert peer 锁定到 `0.2.0-rc.1`，运行时上报的 DSH 版本与技术说明同步更新。`corepack yarn check` 完成类型检查、Host/Client 构建、产物检查和 **174 项插件测试**，全部通过；测试使用新版官方 Gateway、SessionQuery、AgentLoop 和 Python Connector 链路。

在全新临时 `DSH_HOME` 中，使用官方 `@deepseek-ai/dsh@0.2.0-rc.1` 的 `dsh plugin --profile aa-rc1-smoke add "link:$PWD"` 安装成功，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行。未进行 DSH Desktop、Windows、付费模型或手机实机验收。当前源码仍使用已发布的 `2.0.1` 版本号；此记录只验证本地源码。

## DSH 0.1.7-rc.2 适配（2026-09-25）

开发依赖切换到 npm 发布的 `0.1.7-rc.2`，按新版包元数据更新 Cordis、Loader 和 Schemastery。历史投影读取新版顶层 tool-role 结果及 `tool/ptc-dispatch*` 事件，同时保留旧日志格式；投影版本升为 3，旧检查点触发快照重建，Connector 同时接受版本 2 和 3。预设测试组合迁移到官方 preset registry / preset 插件，补齐新版文件系统和模型目录要求。

类型检查、构建、发布产物及真实官方 Client primitives 的 DOM 交互检查通过，插件 **167 项测试全部通过**；Connector 的 provider、契约、bridge client、事件同步、检查点和 live transport 共 **60 项通过**。新增回归覆盖工具结果的多块内容、空内容、错误状态、调用身份、PTC 父子关系、冷历史与实时结果一致，以及旧投影检查点重建。

使用已安装的 DSH `0.1.7-rc.2`，在全新临时 `DSH_HOME` 下执行 `dsh plugin --profile aa-rc7-smoke add "link:$PWD"`；profile manifest 正确记录依赖与 bundle，`--dump-config` 包含 `agents-anywhere-bridge-next` 配置行。真实 Loader/patch、官方会话与持久化、Python Connector → AA Server 链路由集成测试覆盖。没有进行付费模型或手机实机验收；使用外部 CLI Connector 时需与插件一起更新。

## PR #73 主线集成复核（2026-09-14）

与 `287fc57a` 主线合并时，保留主线的 OS 管理租约与 `unlink` 接管实现：它已覆盖存活 PID 的陈旧 endpoint，且能处理损坏的描述文件。本 PR 保留贡献者新增的独立存活进程 PID 回归测试，不恢复旧的 PID 判断或 JSON 读取前置条件。

macOS 本地重新构建插件后，`runtime.test.ts` 与 `runtime-ownership.test.ts` 共 8 项全部通过，覆盖 PID 复用、崩溃释放租约、并发独占、错误凭据、清理归属和真实 Python adapter 工作流。`tsc -p tsconfig.host.json` 通过。本轮没有执行 Windows 实机测试，也不代表全项目 CI 已通过。

## 陈旧 endpoint 的 pid 复用误判（2026-09-12）

Windows 实机报告「本机连接被占用，无法启动」。`<DSH_HOME>/agents-anywhere/bridge/endpoint.json` 残留了当天 15:03 首次启动写入的记录（`pid 7444`），该 pid 随后被系统复用为无关系统进程；`processExists()` 只执行 `process.kill(pid, 0)`，因此每次重试都在 `RuntimeServer.open` 抛 `Another DSH bridge owns this DSH_HOME endpoint`（`BRIDGE_IN_USE`），只有手工删除该文件后重启才恢复。删除后 18:45 重新发布端点，Connector 随后接入并完成 10 个会话的首次同步。

管理租约（由 endpoint 目录 realpath 推导的确定性回环端口）才是归属权威：活着的桥接会持有该端口，因此能进入 `open()` 就已证明本路径没有活着的桥接，文件里记录的 pid 不构成证据。现已移除该存活门并始终接管陈旧发布；`dispose()` 仍按 token 与 pid 匹配后才删除端点。

新增回归用例：以另一个存活但无关的进程 pid 伪造陈旧 endpoint，断言桥接仍能启动、端点被替换且可完成 RPC。该用例在未修改的 `b4133309` 上以与实机相同的错误失败，修复后通过。

插件全量 133 项、通过 112 项（含新增 1 项）；未修改的 main 为 132 项、通过 111 项，两边失败集合完全相同（21 项，均为 Windows 本地的 `ERR_INVALID_URL_SCHEME` 等既有环境问题，CI 在 ubuntu 上运行）。类型检查的三处错误（TS2344、两处 TS2717）在未修改的 `b4133309` 上同样复现，与本改动无关。

## 桥接日志页与实机定位（2026-09-08）

插件新增「手机连接 → 桥接日志」：固定读取本插件两份运行日志，最近 200 条，每两秒刷新，可暂停；不依赖 Connector 所有权、账号或安装检测成功。DSH 日志分类与文件均记录错误码、读取阶段、会话 ID 和去除异常正文后的堆栈，Python 同时记录插件发出的 `runtime.error`。

类型检查、构建、产物及真实 Client factory 的 DOM 交互检查通过；插件 94 项测试通过，Connector 相关 24 项通过。首次本地全量运行遇到一个临时管理端口占用，重跑 94 项通过。上一轮回退 CI 的 endpoint 等待超时已延长；后续远程状态单独核对。

用户重启后的真实日志显示：历史会话读取报 `SESSION_QUERY_PERSISTENCE_FAILED`，cause 在 DSH `SessionLogScanner.consumeEventLine`；插件首次 inventory 尚未完成就关闭事件连接，重连后在同一会话再次失败。日志页已在真实环境显示这些错误，故障修复与恢复验收另行记录。

## 单会话读取失败隔离（2026-09-08）

生产读取始终使用 `ctx.sessionQuery.readSession`。对实机日志指向的会话，用已安装 DSH 官方读取实现进行只读复核，确认原生序号校验在第 730 条事件记录预期 9044、实际 9041；不是插件自行解析 JSON 失败，也没有改写该原生文件。

插件现在将单个会话的读取错误记录为 `unavailable / read_failed`，继续其他会话的 inventory、快照和实时事件。已存在的 AA 历史保留，不用空或部分快照覆盖；显式刷新、重新扫描或新的原生事件允许重试。列表本身无法读取和传输/ACK 失败仍通过原有断连校准处理，不能伪装成成功同步。

类型、构建、发布产物及 Client factory DOM 检查通过；插件 **95 项通过**。新增官方持久化序号错误回归，覆盖初始 inventory、已同步会话后续读取失败、健康实时事件、原生文件不被修改及修复后的重试。完整 Python → 已认证 AA Server 探针也包含坏历史会话，确认 AA 新建、重复提交去重、两轮消息的生成中增量和最终结果到达后端，过程中保持同一桥接连接；后续 lost ACK 与重连校准继续通过。

用户重启后，15:36 的真实插件进程完成 51 个会话的首次同步；检查时 207 个批次均收到 Connector ACK，坏会话记录为读取失败，未导致同步流关闭。真实模型新回复和用户随后提出的页面现象继续单独确认。日志页提交 `87679039` 的 [Linux CI](https://github.com/anywhere-labs/Agents-Anywhere/actions/runs/34199519011) 三个任务全部通过；本节隔离修复的远程检查另行更新。

## 当前分支：恢复 DSH 图片与配置，保留读取隔离

2026-09-08，分支 `codex/dsh-features-with-sync-fix`。用户确认恢复图片及模型/effort/权限、Agent 模式配置。以回退前实现为基础恢复完整协议链，保留独立桥接日志、单会话读取失败隔离、Python 启动互斥和 ID 历史、Desktop 安装信息职责。配置状态读取复用已捕获的官方快照；后续读取失败也按会话处理。

本地完整插件检查 **105 项通过**，包括类型、构建、产物和真实 Client factory 的 DOM 检查；Connector DSH/生命周期 **85 项通过**；Server 相关及全部迁移 **175 项通过**，有一条 TestClient 弃用提示。图片端到端测试加入坏历史会话，继续覆盖真实 Python Connector、已认证 AA Server、图片发送与纯文本续聊、持久化回执和冷重启。测试使用受控模型适配器，不能替代真实模型及手机验收。

图片与配置恢复提交 `0d54cb3e` 的 [Linux CI](https://github.com/anywhere-labs/Agents-Anywhere/actions/runs/34201788031) 三个任务全部通过。后续 RPC 恢复和服务端能力修复的远程结果另行记录，不能用此 run 代替。

后续补齐通用 RPC 错误边界：取消及超时释放请求槽位，未知异常返回 `INTERNAL_ERROR`，过大请求/响应不关闭已鉴权连接。同步的读取、投影、回执和配置错误按会话隔离；超大条目撤销该快照，其他历史及实时事件继续。全局同步/交付失败只替换订阅，保留同一 RPC 连接；ACK 等待有上限，模型目录失败不关闭消息发送，启动占用失败解除后可在原 Server 对象重试。

用户随后提供会话能力三项均为 true，但第二条消息仍被拒绝的证据。服务端页面读取实时能力，操作入口读取持久化缓存，存在不同判断来源。现已共用实时读取逻辑；回归覆盖旧缓存拒绝/实时允许、旧缓存允许/实时拒绝、连续两条消息，以及能力读取超时后恢复。同样保留附件 MIME 元数据，避免从 Runtime 投影为 Session 能力时丢失限制。

本轮完整插件检查 **110 项通过**；Connector DSH/生命周期 **86 项通过**；Server 相关与迁移 **186 项通过**，会话能力及操作回归 **42 项通过、4 项跳过**。跳过项是已有的废弃通知持久化测试；Server 仍有一条 TestClient 弃用提示。完整 Python/AA Server 探针验证后端交付失败后的重新校准保留同一个桥接客户端。

用户在 16:19 重启 DSH 和 CLI 后确认 DSH 已可用；CLI 后续记录两次 PNG 下载。随后出现的后端 WebSocket `1012` 与 Server 的 `StatReload` 日志一致：修改 Server 测试文件触发开发服务器重启，Connector 随后自动重连。该现象来自开发启动器的热重载，不应作为 DSH 桥接故障处理。手机、Windows 和长期运行仍保留独立验收范围。

## 历史排查：回退 DSH 图片与配置扩展

2026-09-08，分支 `codex/dsh-before-images`。用户报告：CLI 已连接 AA，AA 发往 DSH 的 RPC 能产生效果，但 DSH session 没有自动同步、数据没有正确回传。因此按要求撤回 `742d09be` 的 DSH 图片与同期模型/effort/权限、模式配置实现，回到 `65ad5d9f` 的文本运行时。

`8535885b` 已提前将新配置模块调用加入 `sync.ts`，而旧 NativeRuntime 并没有这些模块；回退时也撤回这组依赖。保留 `1e923c9a` 的 Host 实时发布通道、测试传输取消修复、Python 启动互斥与 ID 历史，以及 Desktop 安装信息职责。通用客户端功能和 AA 新会话偏好没有回退。

实际回传验证包含：原生已保存 session 自动进入 AA；原生新会话首条用户消息触发导入；AA 发起创建和续聊后，模型保持运行时 AA 已收到部分文本；最终结果持久化；响应丢失与重连后恢复完整历史。使用官方 DSH AgentLoop、真实 Python 适配器和原有 AA ASGI app 的临时测试环境。保留流式结果验证，没有退回只检查 RPC 成功的测试。

本地检查：插件 92 项、Connector 81 项、Server 相关 76 项通过；插件类型检查、构建和产物检查通过。远程结果见 [回退分支的 CI](https://github.com/anywhere-labs/Agents-Anywhere/actions/workflows/ci.yml?query=branch%3Acodex%2Fdsh-before-images)。本地未自动重启用户的 DSH、CLI 或开发服务，真实环境是否恢复仍需加载回退构建后确认。

当时的手动验收顺序：重新加载 DSH Host 和 CLI（已有配对用 `uv run anywhere-cli start`），确认原生 session 自动出现在 AA，再从 AA 新建/续聊，检查运行中增量及结束状态，最后检查断线重连。当时图片、AA 侧 DSH 模型/effort/权限切换暂停提供，现已恢复。

以下保留前两轮的历史检查记录；当前功能及检查范围以上面的恢复记录为准。

## 历史基线：图片与配置扩展

日期：2026-09-08。基线：`feat/benson-0905` 的 `5c99b42d`，官方 DSH `0.1.2-rc.1`，macOS、Node 22.23.2、uv 0.12.3、Python 3.12。

## 已执行的自动化检查

| 范围 | 结果 | 附加检查 |
| --- | --- | --- |
| 插件 | 105 项通过 | Host/Client/脚本类型、构建、官方 UI headless 导入与生命周期、Connector 源码打包 |
| Connector | 68 项通过 | DSH、Runtime 归属、控制进程与测试传输取消 |
| Server | 76 项通过 | 图片 MIME、会话锁、设备/Runtime 删除、配置、插件 OAuth、设备存储 |
| Web | 219 项通过 | TypeScript、协议生成一致性 |
| Desktop renderer | 205 项通过 | TypeScript、协议生成一致性 |
| Desktop 主进程 | 90 项通过 | TypeScript 编译后运行 Node 测试，未启动 Electron |

合计 763 项测试。Server 测试有一条 Starlette/httpx TestClient 弃用提示，不影响本次结果。此记录是上述提交的验证快照；后续职责调整需要重新检查，不能沿用本表宣称新代码已经通过。

插件事件与问答探针通过 ASGI 调用原有 Server，各自从 `AGENT_SERVER_TEST_DB_URL` 派生一个一次性 PostgreSQL 数据库（2.1.0 起 Server 不再支持 SQLite）；正常启动 Server 同样要求 PostgreSQL。测试请求一旦进入后端，不随客户端取消而被直接取消，测试关闭时等待后端请求完成。生产数据库和连接池没有因本轮测试修复而修改。

## Python Connector 职责调整

分支：`codex/connector-owned-lifecycle`。`cf058b32` 建立 Python RPC 占用检查；`70a60905` 完成入口适配与职责收敛：Python 检查实际 Connector PID、写启动来源和 ID 历史，Desktop 只写安装信息，插件只读共享文件。安装信息的校验和发布没有移入 Python。

后续本地检查：插件 102 项、Connector 84 项、Desktop 主进程 85 项通过，包含插件类型/构建/打包与主进程 TypeScript。原先测试 Host 自持启动锁、写 ID 的用例已替换为真实 Python CLI/RPC 进程竞争和入口错误处理，所以测试数量不直接对应旧基线。

覆盖 CLI、Desktop、插件互相拒绝；冲突返回 `-32009` 后 RPC 查询和重试仍可用；进程异常退出后允许新启动；无关 PID 不形成占用；ID 顺序去重；Desktop 写安装信息不覆盖 Python 的运行记录和历史；插件检测不写文件；失败保留私有绑定且重试不重复注册。`connector.stop` 停止后端连接后，仍存活的 RPC 进程继续占用。

首次 Linux CI [34192099034](https://github.com/anywhere-labs/Agents-Anywhere/actions/runs/34192099034) 针对 `7c841c2e`：Web/Desktop 通过，插件/Python 任务失败，原因是旧共享写锁测试竞争和 SQLite 测试迁移使用 `ALTER COLUMN`。前者已由 Python 进程测试替代；后者改用 Alembic batch 迁移，并检查迁移后 `runtime_id` 非空及原数据保留。Server 的 76 项相关测试加完整迁移测试，共 175 项本地通过，仍有一条 TestClient 弃用提示。生产运行继续要求 PostgreSQL。

当前分支的 Linux CI 将上述新范围纳入检查，同时重新检查 Web 219 项和 Desktop renderer 205 项。远程结论以 [该分支的工作流记录](https://github.com/anywhere-labs/Agents-Anywhere/actions/workflows/ci.yml?query=branch%3Acodex%2Fconnector-owned-lifecycle)为准；本地通过不代表远程已经通过。

## 复现命令

先在仓库根目录准备 `uv sync --project connector` 和 `uv sync --project server`，并在三个 JavaScript 项目各执行一次 `corepack yarn install`。仓库忽略依赖锁文件，干净环境安装时生成自己的本地锁；CI 明确关闭 immutable install。

在 `dsh-bridge-next/`：

```bash
corepack yarn check
```

在 `connector/`：

```bash
uv run --frozen pytest tests/test_dsh*.py tests/test_runtime_owner.py tests/test_connector_control.py tests/test_connector_ownership_rpc.py -q
```

在 `server/`：

```bash
uv run --frozen pytest \
  tests/test_attachment_mime_policy.py tests/test_session_refresh_lock.py \
  tests/test_connector_deletion.py tests/test_runtime_deletion.py \
  tests/test_runtime_config.py tests/test_plugin_onboarding.py \
  tests/test_device_data_storage.py tests/test_device_runtime_repository.py \
  tests/test_effective_capabilities.py \
  tests/test_database_migrations.py -q
uv run --frozen pytest tests/test_backend_mvp.py \
  -k 'capabilit or send_message or running_tool_item or patch_session_selections or steer or interrupt or runtime_command or interaction_respond' -q
```

在 `web-next/`：

```bash
corepack yarn test
corepack yarn typecheck
corepack yarn protocol:check
```

在 `desktop-workbench/`：

```bash
corepack yarn workspace agents-anywhere-desktop-renderer test
corepack yarn renderer:typecheck
corepack yarn workspace agents-anywhere-desktop-renderer protocol:check
corepack yarn test:main
```

[CI](../.github/workflows/ci.yml) 在 Linux 上运行这些检查，不启动真实 DSH、开发服务器、Docker 或 Electron。GitHub 中的对应 run 才是远程检查结果，不能用本地通过代替。

## 图片与配置扩展的手动验收清单

启动方法见 [README](./README.md#本地构建与安装)。由开发者手动启动当前源码版本的 Server/Web 和链接安装的 DSH 插件；扫码前确认手机能访问连接中使用的服务器地址。只监听回环地址或二维码仍含 `127.0.0.1` 时，先跳过手机步骤。

- [ ] 插件登录、自建服务授权、设备上线、添加 DSH Agent、Web 完成页可达。
- [ ] AA 选择模型 A / effort，与 DSH 默认模型 B 不同时，首条真实请求使用 AA 的选择。
- [ ] 会话内改模型/effort/权限后回显正确；下一次新建仍恢复 AA 已保存的新会话偏好。
- [ ] 修改 Runtime 默认模式只影响后续新建；原会话和正在执行的 turn 保持原生行为。
- [ ] 文本和纯图片新建/续聊、运行中中断、`ask_user_question` 回答/取消、多端收起可用。
- [ ] 断线与重启恢复后，历史、图片引用、当前选择及待回答问题一致，无重复首条消息。
- [ ] 手机扫码与真实手机会话交互通过；Windows 进程退出/恢复和长期运行另行记录。
- [ ] 使用当前源码依次从 CLI、Desktop、插件启动，验证其他入口显示冲突；结束占用方 Connector 进程后重试成功，设备 ID 不重复登记。
- [ ] Desktop 发布实际安装信息后，插件重新检测；仅检测不改写共享文件。Windows 实机另验 PID 身份检查与进程退出。

普通文件、DSH 原生图片反向上传到 AA、工具权限审批应答，以及检测到 AA Desktop 后的专门交接流程仍未开放。权限预设切换不等于回答工具审批。完整配置验收矩阵见 [配置方案第 11 节](./RUNTIME_CONFIGURATION_PLAN.md#11-验收条件与容易遗漏的逻辑)。

## 单一 Runtime Control 协议（2026-09-08）

本地活跃分支为 `v2`。Server 和 Python Connector 移除了协议版本协商及
命名实例门禁，使用空参数发现 Provider；DSH 插件已重新构建并刷新内部
Connector 源码。插件界面和安装信息职责未随本次协议调整变更。

本地检查：插件 110 项及类型、构建、打包验证通过；Connector 164 项通过；
Server 234 项基础、实例与迁移检查，加 42 项会话能力操作检查通过，4 项既有
通知测试跳过。新增覆盖发现挂起/失败时继续处理命名 RPC、同连接重试、旧
连接结果隔离、并发响应对应正确请求及 `v2_33` 迁移保留数据。

Connector 全量检查有 720 项通过、1 项旧参数签名约束失败；随后新增的两项
发现恢复检查也通过。Server 扩展全量检查仍有 project/workdir 旧样例和模块
依赖约束失败。代表性失败已在修改前的 `5180078d` 上复现。本次没有将这些
既有失败改为跳过；上面的通过数字只代表所列验证范围。

当前 CI 的完整命令见 [工作流](../.github/workflows/ci.yml)。本地
测试与实际运行都要求 PostgreSQL（`AGENT_SERVER_TEST_DB_URL`）。重启现有 `local-up.sh`
会自动应用 `v2_33`，然后需完全重启 DSH 以加载新的插件 Python 进程。本轮
未启动或重启真实服务，也未宣称已完成原环境的 409 实测验收。

## 2026-09-14：Connector 日志、环境依赖与远程审批

- 插件依赖统一为 npm `next` 标签对应的 DSH `0.1.5-rc.2`。uv 使用现成的 `@dataiku/uv@0.12.0` 平台可选依赖，直接执行原生二进制，不依赖 postinstall。
- `yarn typecheck`、`yarn build`、`yarn check:build` 通过。macOS arm64 上实际执行 npm uv 的 `--version` 通过；其他平台没有实机验证。
- 全部 148 项测试在 `tsx --test --test-concurrency=4 tests/unit/*.test.ts tests/integration/*.test.ts` 下通过。日志测试包含退出码 2 的 stderr 留存、脱敏、10,000 行保留、200 行分页、重启与恢复出厂设置；审批测试使用官方 rc.2 服务，覆盖单次批准、拒绝、取消、多端作答、重连与计划审批。
- 默认高并发全量测试曾在不同临时目录之间触发既有的本地端口锁碰撞：一次来自插件 manager 锁，一次来自 Python runtime owner 锁。降低测试并发后全量通过；目录哈希映射端口的实现仍可能误冲突，本次仅修复 Bridge 对残留 PID/损坏 endpoint 文件的误判。
- Web 与 Desktop 前端未修改。插件自身新增日志来源切换和 Connector 终端日志列表；计划审批沿用现有 inputRequest v1 协议，未新增前端协议或专用页面。

合入最新 main 时，两个 Python 集成探针已适配 Connector 访问令牌新增的 credential_hash 参数。重新构建及产物检查通过；并发 4 时再次出现既有端口锁竞争，随后以 --test-concurrency=1 运行全部 148 项测试通过（0 失败）。
