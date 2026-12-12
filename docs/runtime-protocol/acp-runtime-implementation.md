# ACP Runtime 与 Pi 当前实现

本文按当前工作树源码整理，描述 Connector 的通用 ACP 适配和默认 Pi 接入。源码入口见文末；能力是否可用以实例和会话实际返回值为准。

## 集成与升级

本功能对应 [Issue #483](https://github.com/anywhere-labs/Agents-Anywhere/issues/483) 和 [PR #484](https://github.com/anywhere-labs/Agents-Anywhere/pull/484)。部署 Server 时需按现有升级流程执行数据库迁移至 `v2_45`，持久化工作区准备、异步创建与事件接收凭据；Connector 和使用此功能的客户端需使用本 PR 配套代码。产品版本号保持不变，本功能尚未单独发布安装包。

## 默认执行路径

```text
Web / Desktop / Android / iOS
  → Server runtime-workflows / 会话 API
  → Connector AcpRuntime
  → 官方 Python ACP SDK（stdio v1）
  → @openma/pi-acp 发布包
  → Pi SDK
```

默认 Provider 包括 Codex、Claude、DSH，以及 Pi、Hermes、Command Code、OpenCode、Google Antigravity、MiniMax Code、CodeBuddy Code、MiMo Code 和 Cursor。各 ACP Agent 保留自己的 Runtime 身份，使用 `implementationType=acp-stdio`，由 `AcpRuntime` 复用协调逻辑。

Pi 的 `PiProvider` 直接实现 `RuntimeProvider` 的配置、发现和启动流程，优先复用本机 npm 安装的 Pi SDK，第三方 `@openma/pi-acp` 提供 ACP 入口并在自己的进程内调用该 SDK。

## 本机安装与原生历史

```mermaid
flowchart LR
    CLI["本机 pi CLI"] --> Package["本机 Pi 安装包：CLI 与 SDK"]
    CLI <--> Files["原生历史、配置与认证"]
    Files -->|只读解析| Index["Connector 历史索引"]
    Index --> Server["AA Server"]
    Clients["Web / Desktop / Android / iOS"] <--> Server
    Server <--> Runtime["Connector ACP Runtime"]
    Runtime <-->|ACP stdio| Adapter["第三方 @openma/pi-acp"]
    Adapter --> SDK["选定的 Pi SDK"]
    Package -.绝对模块地址绑定.-> SDK
    SDK <-->|恢复原会话并保存后续历史| Files
    SDK --> Guard["AA 工具与命令审批"]
```

CLI 和 AA 对同一会话按顺序切换。浏览直接读取默认目录及额外历史目录，不启动 Pi、ACP 或用户扩展；模型、认证或执行环境不可用不影响历史浏览。四端在浏览状态通过有效能力提供「继续任务」：退出 CLI 对应会话并确认后，恢复同一文件、原生 ID 和工作目录；AA 接手后暂不显示状态卡片及「结束 AA 执行」按钮，但保留能力、状态和恢复、释放逻辑。实例实际释放后才可切回 CLI，不会自动新建或分叉。

| 配置 | 含义 |
| --- | --- |
| `executionMode=auto` / `local` | 使用本机 Pi；不兼容或找不到时明确报错，不静默回退 |
| `cliPath` | 可选的真实 CLI 入口；自动发现支持 PATH、活动 Node 版本管理器入口和 npm Windows 启动器 |
| `agentDir` | 原生配置目录；默认遵循 `PI_CODING_AGENT_DIR`，否则 `~/.pi/agent` |
| `historyDirs` | 额外历史目录，直接恢复其原文件 |
| `executionMode=managed` | 使用 AA 隔离环境，需要模型网关配置 |

本机执行支持 `@earendil-works/pi-coding-agent` `>=1.2.0 <2` 的 npm 安装形态（1.2.0–1.4.0 已用原生交接脚本实测；今天安装的 1.1.0 因上游依赖漂移无法加载 SDK）。CLI 和 SDK 是同一个包的入口，不另装 `pi-sdk`；通过绝对模块地址绑定，不依赖 Node 对全局包的自动解析。每次准备执行前都会实际加载一次 SDK，检查 AA 桥接依赖的导出与方法（`createAgentSessionServices`、`SessionManager` 的打开与写入方法、`Agent` 的输入方法等）；缺失时返回 `pi_sdk_incompatible` 并列出缺少的接口。独立二进制、无 SDK 导出的入口和范围外版本保持可浏览并返回兼容性原因。

上游适配器接受 `@openma/pi-acp` 0.1.x：不再校验固定文件摘要和构建文件名，而是在发布包的 `dist/*.js` 中逐个定位 SDK 绑定、准确文件定位、消息身份和审批装配的补丁锚点，任一锚点缺失即返回 `pi_adapter_patch_failed`，在 AA 自己的缓存内应用补丁，不改用户安装。0.1.0–0.1.8 的发布包均能定位全部锚点，0.1.8 的补丁结果与此前固定摘要方案逐字节一致。记录 Node、SDK、可解析依赖、适配器补丁及守卫摘要；Pi、Node 或适配器升级后重新检查并更新记录，只有运行模式或本机配置目录变化才返回 `pi_execution_source_changed`。已有只含模型网关的配置保留受管语义。

`.github/workflows/pi-compat.yml` 每周及相关改动时，用最低支持版本 1.2.0 和 npm 最新版 Pi 运行原生交接脚本，尽早发现上游不兼容。

浏览不初始化原生配置。执行允许 SDK 正常维护认证与缓存，不覆盖用户既有模型和设置；AA 权限文件保存在 AA 状态目录。当前原地恢复仅开放原生 v3 历史，需迁移的旧历史仍可浏览，避免未经确认的源文件重写。

恢复前检查最新来源修订，执行期间在受控 SDK 写入前再次核对，同时监测外部变化。AA 内部锁防止重复执行实例；原版 CLI 不受该锁约束，因此不支持独立实例并发写入，也不承诺文件系统级原子独占。检测冲突后停止接纳并释放实例，不合并或重投未知消息。详细请求、状态与失败语义见 [Pi 原生历史契约](../api/pi-native-history.md)。

## Pi 实例配置与安装

受管模式复用现有模型网关表单，必填 `modelGateway`，可填写 `customModels`。未填写自定义模型时，在启动实例时从网关 `/models` 获取最多 64 个模型；获取失败或目录为空时返回明确错误，提示填写模型 ID。

当前 Provider 安装以下依赖（受管模式的 SDK 固定为已验证版本，适配器跟随 0.1.x 发布）：

| 包 | 源码中的版本 |
| --- | --- |
| `@openma/pi-acp` | `^0.1.8` |
| `@earendil-works/pi-coding-agent` | `1.4.0` |
| `@earendil-works/pi-ai` | `1.4.0` |
| `@earendil-works/pi-agent-core` | `1.4.0` |

Pi 的 npm 依赖列表在 `profiles/pi/dependencies.json`，Desktop 打包时用同一份列表预装到安装包的 `pi-runtime`。Connector 发现预装目录（`AA_PI_BUNDLED_RUNTIME`）的依赖列表与自己一致时，直接复制到 npm 缓存，不联网。运行 Pi 用的 Node 依次取：本机带 npm 的 Node `>=22.19`（与 Pi 各包声明的 engines 一致）、Desktop 自己的 Electron（`AA_ELECTRON_NODE`，以 `ELECTRON_RUN_AS_NODE=1` 启动，并用 `--import` 在 Pi 启动前清掉这个变量，避免传给 Agent 执行的命令）、下载的 Node `22.23.2`。需要下载时，Node 依次尝试 `AA_NODE_MIRROR`、nodejs.org、npmmirror，每个来源都用其自带的 `SHASUMS256.txt` 校验；npm 包依次尝试 `AA_NPM_REGISTRY`、registry.npmjs.org、npmmirror。Desktop 在 Python 安装源选用镜像时把两者都设为 npmmirror。Node 全部来源都失败时报 `node_download_failed`。多个进程同时准备时按安装锁排队，最多等待 10 分钟，超时报 `agent_install_busy`。Desktop 启动时的 Pi 预检失败不阻止 Connector 环境就绪，Pi 会在首次使用时再次准备并在会话中报告错误。下载目标覆盖 macOS、Windows、Linux 的 x64/arm64，Linux 要求 glibc。这里描述代码中的平台选择逻辑，不表示各目标已有运行验证结果。

依赖按固定依赖表的摘要缓存到 `npm-runtimes/`，安装过程使用文件锁、临时目录和原子重命名。npm 使用 `--omit=dev --ignore-scripts --package-lock=false`，安装发布包，不在工作设备编译应用源码。除适配器外的直接依赖版本固定，但没有锁定完整传递依赖树，不能把缓存身份当作可重现制品摘要。

每个实例以 `session_namespace` 和 `runtime_id` 的摘要隔离协调与 Pi 数据：

- `coordination.sqlite` 保存绑定、操作、交互、配置、投影和 outbox。
- `configurations/<配置摘要>/pi/` 中的 `models.json`、`settings.json` 和 `aa-permissions.json` 保存实例配置，避免已取消的旧配置准备覆盖新配置；写入采用私有权限和原子替换。
- `sessions/` 作为受管 Pi 原生会话目录。
- 网关密钥通过子进程环境 `AA_PI_GATEWAY_KEY` 传递，模型配置引用该变量。

受管模式启动经兼容处理的发布包入口 `@openma/pi-acp/dist/bin.js`，传入隔离的 `--agent-dir`、`--session-dir`、`--quiet-startup` 和 `--no-delegation`。此路径不使用用户全局 `~/.pi/agent` 配置。

## 准备、创建与消息

客户端选定 Agent 和工作区后自动准备。默认会话式准备启动独立 ACP 进程并打开 Agent 会话，返回实际配置与模型目录；正式创建预留并接管同一准备上下文。准备过期、取消和关闭负责释放进程。

Agent 的 CLI 自带登录命令时（`AcpAgentDefinition.login_arguments`，例如 Cursor 的 `agent login`），发现结果会带 `authenticate` 能力。准备或创建因凭据缺失失败（`agent_authentication_required` / `cursor_authentication_required`）时，客户端可以 `POST /connectors/{connectorId}/runtimes/{runtimeId}/authenticate` 让设备执行该命令并在那台设备打开浏览器，再用同路径的 `GET` 轮询 `waiting` / `done` / `failed`，成功后重试原来的准备或创建。命令在设备上运行，Server 只转发状态，不接触凭据。

准备响应和会话模型目录查询共用 Runtime 模型类型与协议转换，模型及推理强度名称统一输出 `displayName`。工作流契约复用正式模型目录结构，Server 接收时校验，缺少必填字段的目录返回明确错误；Web 与 Desktop 的协议生成检查同时覆盖工作流契约。

Agent 也可以向客户端发私有请求（例如 Cursor 的 `cursor/create_plan`）。这类请求没有标准 ACP 语义，交给方言的 `extension_request` 处理；未处理的方法保持「不支持」，Agent 可自行回退。Cursor 写完计划后会结束本轮并停在计划模式，方言接受计划并记录正文，本轮结束后 Connector 自动切回普通模式并发出一条续跑消息，与 Cursor IDE 的行为一致。

Web、Desktop、Android、iOS 复用既有新建、模型、权限、发送和停止入口，保留必要的授权问答与错误恢复。独立 Agent 配置页面和原生执行位置面板已移除；Server 和 Connector 的配置 API 仍保留。

回合没有强制时长上限：Agent 等待命令、审批或定时唤醒时，Connector 会一直等待 Agent 的 prompt 返回；`maxRunMs`（默认 10 分钟）只是告警阈值，超过后记一条日志，不中断回合、不关闭上下文。

创建工作流分别记录平台会话、原生会话和首条消息接纳事实。消息使用稳定 `clientMessageId` 和输入摘要，同一 ID 的不同输入被拒绝。状态区分未发送、发送中、已接纳、确定拒绝和结果未知。

接纳由公共引擎判定（见下文「通用接入」）：发出 prompt 后看到助手、思考、工具或交互事件，或 prompt 正常返回，即记为接纳；Pi 方言把 Pi SDK 的运行开始标记也算作证据。执行观察不等同于 Agent 的持久早期回执。连接丢失且没有确定证据时保留未知，不自动重投。

首条及后续消息均已接入附件转换：Server 保存上传附件并传递引用，Connector 下载整批校验媒体类型、大小与摘要，图片转 ACP 图片块，其他文件提供本机资源链接。客户端仍按有效附件能力和限制控制入口。

## 权限、配置与命令

公共引擎把 ACP 的 `thought_level` 归为推理强度；Pi 方言补充三个权限选项：

| 权限 | 扩展行为 |
| --- | --- |
| 写入与命令审批（`ask`） | `read`、`ls`、`find`、`grep` 直接执行，其他工具询问 |
| 全部工具审批（`ask_all`） | 每次工具调用均询问 |
| 只读（`readonly`） | 允许上述读取工具，阻止其他工具 |

Connector 显式加载 `permissions.mjs`，在首次加载、恢复及重载后将守卫放在扩展分发顺序首位，并核验加载报告，缺失则阻止执行。扩展冻结工具输入，通过 Pi 的确认请求等待用户回答；Pi 方言将该请求转换为 AA 工具审批。权限配置按原生会话 ID 存储，缺失或无效配置默认询问；原生 `/bash` 命令另在适配层执行同一权限检查，确定拒绝不会把会话置为需要恢复。此机制是工具事件层控制，不是操作系统沙箱，也不代表已实现旧方案的全部资源信任、最终请求守卫或外部写入所有权保证。

配置保存完整快照、内容摘要和单调 revision；逐项更新部分成功时保留真实结果。模型与权限选择通过会话配置更新。命令来自 Agent 的 `available_commands_update`，执行前再次核验命令仍在目录中，并保留原始输入的引号和换行，再交由 ACP prompt 处理。运行中追加指示复用既有 steer 入口，消息身份与普通发送共享去重记录。认证状态查询说明认证来自执行来源的原生配置与环境，资源查询返回当前命令；其他通用操作只在 Agent 明确提供对应能力时可用。

## 同步、恢复与进程

通用应用层经 SQLite 事务保存操作事实与 outbox；同步服务按序发送，收到 ACK 后删除。投影将 ACP 文本、思考、工具与来源信息转换为平台 Timeline。公共引擎在接纳时写入带 `clientMessageId` 和附件元数据的用户消息，使执行观察与用户消息投影关联。

恢复创建新的连接代际，重新连接同一原生会话，核验 Agent 保证和返回身份，再更新配置与绑定。只有 Agent 宣告 `durable_prompt_receipts` 时才查询持久接纳回执；Pi 方言只宣告 `managed_tool_permissions`，没有该保证。不能以通用恢复分支存在推定未知消息已被确认。

启动采用后台准备，沿用 Runtime 的「正在准备」状态与失败重试；环境就绪前不开放运行能力，下载不会占满启动 RPC 的等待时间。

会话使用独立进程，执行配额和超时由协调层管理。关闭先阻止新请求并失效交互，实际释放进程后收敛状态；异常退出进入恢复状态。进程监督实现包括 POSIX 进程组和 Windows Job，相关受控检查入口见下文。

## ACP 规划

Pi 支持 AA 的 [统一 Plan](../api/planning.md)。现有会话可输入 `/plan`，准备工作区后的新建请求也可携带 `planningIntent`。Pi 在进入规划后限制会修改工作区的工具，提交 Markdown 计划后等待人工审阅。修改意见返回原规划回合。批准后恢复此前的工具权限，Pi 在同一回合继续实施。

- ACP 公共层通过 `PlanningRuntimePort` 复用规划状态、文档和操作回执。Profile 声明模式、文档和审阅的能力上限；会话配置决定当前可用性，单次审阅请求决定实际支持的动作。
- Agent 方言声明原生模式和执行模式，并识别明确的计划提交。标准配置走 `session/set_config_option`，明确声明兼容的旧 Agent 可使用 `session/set_mode`。ACP 的 `plan` 通知同步为步骤进度。
- 审阅绑定原生连接代际和当前请求，复用 ACP 待答交互。原生请求重建时，正文仍可复用原有版本，审批只对当前请求生效。失联后的计划仍可阅读。
- 异步创建会校验规划意图，应用会话配置并确认模式后才发首条任务。模式切换失败会返回首条消息未被接纳。

## 通用 ACP 与运行环境管理

通用 ACP 适配、协调和同步服务由各 Agent Profile 复用。Pi 直接使用 npm 发布包。

TUI 协作、最终模型请求守卫、持久接纳回执和原生位置选择未在默认路径开放。通用原生历史快照按来源完整性处理，不能用部分结果删除其他历史；默认 Pi 没有独立的原生位置选择界面。

## 通用接入：Agent 定义、方言与公共引擎

每个 ACP Agent 由三部分组成，Pi 和 Hermes 都按这个结构实现，新增 Agent 时一般只写前两部分：

| 部分 | 位置 | 负责 |
| --- | --- | --- |
| Agent 定义 | `profiles/<agent>/definition.py`，类型见 `domain/agents.py` | 身份、本机可执行文件与固定启动参数、启动前检查、实例配置、能力上限、权限选项；需要时提供 `prepare_launch`（安装、补丁）和 `runtime`（后台准备、原生历史）钩子 |
| 方言 | 同上，接口见 `domain/dialect.py` | 标准 ACP 没有规定的差异：配置项归类、私有更新的翻译或丢弃、额外接纳证据、交互转换、发送前校验、会话核验、运行中追加方式、错误识别 |
| 公共引擎 | `infrastructure/acp/client.py`、`application/sessions.py`、`runtime.py` | 进程与连接、握手、新建与恢复、发送与中断、接纳判定、用户消息写入、能力推导、命令、交互、历史重放和同步 |

`provider.py` 的 `AcpAgentProvider` 把定义装配成 RuntimeProvider；Pi 和 Hermes 的 Provider 只是它的薄封装。

Command Code、OpenCode、Google Antigravity、MiniMax Code、CodeBuddy Code 和 MiMo Code 由 Connector 启动已安装的官方 CLI，沿用本机认证与模型配置。Windows 上，已知 npm 启动器通过 Node 执行对应包入口。通用层按握手恢复已有 AA 绑定；这些 profile 关闭原生会话清单，避免将外部会话同步成无法读取的时间线。Command Code 的原生会话模式映射为 AA 权限选择，MiniMax Code 的权限配置项映射到同一目录。

**接纳**：接纳表示 Agent 已在处理这条输入，不代表执行成功。发出 prompt 后，本轮第一个助手、思考、工具调用事件，Agent 在本轮发起的审批或表单，`session/prompt` 正常返回，以及方言声明的额外证据，都算接纳证据；子进程启动、请求写入 stdin、恢复时重放的历史都不算。确认接纳时，引擎写入带 `clientMessageId` 的用户消息；方言声明 Agent 会自行回显用户消息时，引擎不再写入。

**能力**：定义给出能力上限，引擎按握手收窄：`promptCapabilities.image` 为真才开放附件，收到 `available_commands_update` 才开放命令，方言提供追加方式才开放 `session.steer`；恢复和关闭按 `loadSession`、`sessionCapabilities` 判断。方言可以补充额外能力。

**配置**：ACP 的 `thought_level` 统一归为推理强度，其他归类由方言决定，选项和名称保持 Agent 原样。

**错误**：常见 Agent 错误使用统一错误码，四端按界面语言显示：`agent_cli_missing`、`agent_cli_unsupported`、`agent_acp_unavailable`、`agent_version_unsupported`、`agent_authentication_required`（ACP 的 `auth_required`）、`agent_session_failed`、`agent_session_unavailable`、`agent_steer_attachments_unsupported`，以及 `image_input_unsupported`、`command_unavailable`、`invalid_command`。方言可以把 Agent 的具体错误识别成更准确的错误码，例如 Pi 的 `pi_authentication_required`。

**安全**：实例配置可经 Server 修改，因此启动参数和注入的环境变量只由定义决定；注册时拒绝含 `command`、`args`、`env` 等字段或允许未知字段的配置结构。

**验证**：

| 层次 | 入口 |
| --- | --- |
| 公共引擎 | `scripts/verify-acp-runtime.py`、`scripts/verify-acp-generic-boundary.py`（受控 Agent，检查用户消息与接纳证据）；`tests/test_acp_engine.py` |
| 方言 | `tests/test_acp_dialect_replay.py` 回放 `tests/fixtures/acp-recordings/` 中的真实录制，不需要安装 Agent |
| 真实 Agent | `scripts/verify-acp-agent.py --definition <runtimeType> --executable <路径>`，本地模型夹具，不调用付费服务；`--record <目录>` 生成回放样本 |

## Hermes

Hermes 的定义与方言在 `profiles/hermes/definition.py`：`runtimeType=hermes`、`implementationType=acp-stdio`，启动本机的 `hermes acp`，其余全部使用公共引擎。第一期不做原生历史索引，旧会话浏览和「继续任务」不可用，只能恢复经 AA 创建的会话。

| 配置 | 含义 |
| --- | --- |
| `cliPath` | 可选的 hermes 入口；默认查找 PATH、`~/.local/bin/hermes` 和 `~/.hermes/hermes-agent/venv/bin/hermes` |
| `hermesHome` | 可选的配置目录，作为 `HERMES_HOME` 传入；默认沿用 Hermes 自己的规则 |

每次准备或恢复前运行 `hermes acp --check` 和 `--version`，缺少 CLI 或 ACP 依赖时直接返回失败，不启动 Agent。模型、凭据和其他设置都来自 Hermes 自己的配置，AA 不写入这些文件。

Hermes 的 `hermes acp` 是其 profile gateway 的查看端：执行归 gateway daemon，首次连接时自动启动，空闲约 600 秒后自行退出，关闭 AA 进程不会立即结束它。恢复时 Hermes 会重放历史，这些内容在新连接绑定前到达，不会重复写入 Timeline。

Agent 连接断开后会话进入 `blocked`。四端在 `session.recover` 可用时显示「恢复会话」，请求只带 `operationId` 和 `expectedGeneration`，不需要原生历史的 `sourceRevision` 和 `cliExited`；原生历史会话仍走自己的「继续任务」确认。未确认的消息不会自动重发。

| AA | Hermes |
| --- | --- |
| 模型 | `model` 配置项 |
| 推理强度 | `reasoning_effort` 配置项（类别 `thought_level`） |
| 权限 | `edit_approval_policy` 配置项（类别 `mode`）：Default / Accept Edits / Don't Ask，只控制文件编辑 |
| 工具审批 | `session/request_permission`，选项原样来自 Hermes，例如 `allow_once`、`deny` |
| 运行中追加指示 | `/steer` 命令，不支持附件；Connector 已提供，Web 与 Desktop 暂无入口 |
| 命令 | `available_commands_update` |

Hermes 决定哪些命令需要审批，AA 不声明 `managed_tool_permissions`。回答审批后 Hermes 会更新审批卡片自身，方言把这条更新丢弃，避免时间线多出一条工具记录。没有模型配置项的 Hermes 返回 `agent_version_unsupported`，不会开放会话；其他错误使用上文的统一错误码。

真实验证脚本使用本地模型夹具和临时 `HERMES_HOME`，不调用付费服务；覆盖允许、拒绝、文本与图片附件、运行中追加、中断和恢复：

```sh
PYTHONPATH=connector connector/.venv/bin/python connector/scripts/verify-acp-agent.py --definition hermes --executable "$(command -v hermes)"
```

## 源码与维护入口

- [默认 Provider 注册](../../connector/connector/runtimes/providers.py)
- [Pi Provider 与固定依赖](../../connector/connector/runtimes/acp/profiles/pi/provider.py)、[配置生成](../../connector/connector/runtimes/acp/profiles/pi/settings.py)
- [Agent 定义](../../connector/connector/runtimes/acp/domain/agents.py)、[方言接口](../../connector/connector/runtimes/acp/domain/dialect.py)、[通用 Provider](../../connector/connector/runtimes/acp/provider.py)、[公共引擎 Client](../../connector/connector/runtimes/acp/infrastructure/acp/client.py)
- [Hermes 定义与方言](../../connector/connector/runtimes/acp/profiles/hermes/definition.py)
- [Pi 定义](../../connector/connector/runtimes/acp/profiles/pi/definition.py)、[Pi 方言](../../connector/connector/runtimes/acp/profiles/pi/dialect.py)、[工具权限扩展](../../connector/connector/runtimes/acp/profiles/pi/permissions.mjs)
- [npm / Node 安装器](../../connector/connector/runtimes/acp/infrastructure/npm.py)
- [通用 Runtime](../../connector/connector/runtimes/acp/runtime.py)、[会话用例](../../connector/connector/runtimes/acp/application/sessions.py)、[同步](../../connector/connector/runtimes/acp/application/synchronization.py)
- [工作流契约](../../contracts/runtime-workflows/1.2/manifest.json)、[ACP 增强契约说明](../../contracts/acp-runtime/1.1/README.md)

在 `connector/` 可运行下列受控检查。它们是检查入口，不是本文整理时的执行结果；受控 Peer 不代替默认 Pi 发布包的实际运行。

```sh
uv run python scripts/verify-acp-runtime.py
uv run python scripts/verify-acp-generic-boundary.py
uv run python scripts/verify-acp-processes.py
```

实现变更时同步更新本页。

默认 Pi 的直接功能检查为 `PYTHONPATH=connector connector/.venv/bin/python connector/scripts/verify-pi-managed.py --scenario allow`；另有 `deny`、`readonly`、`attachment`、`steer`、`slow`、`reasoning` 和 `interrupt` 场景，使用真实 OpenMA/Pi 包与本地 SSE 模型，不调用付费供应商。

本机原生历史的直接功能检查为 `PYTHONPATH=connector connector/.venv/bin/python connector/scripts/verify-pi-native.py`，覆盖实际本机 CLI、ACP 恢复、允许与拒绝写入、重载、切回 CLI 和外部来源冲突，使用临时原生配置及本地 SSE 模型。
