# Connector 开发指南

Connector 在工作设备上启动和连接 Agent，向本机、远程客户端和局域网提供服务。以下路径和命令以本目录为准。先判断需求是某个 Agent 的适配、多个 Agent 共有的行为，还是客户端看到的服务契约。

## 从用户遇到的问题定位

| 任务 | 先看哪里 | 判断依据 |
| --- | --- | --- |
| 新增 Agent 或改变能力 | [标准 ACP 插件](src/plugins/builtin/acp-family.ts)、[内置插件](src/plugins/builtin/)、[插件接口](src/plugin-sdk/) | 能沿用标准接入就复用。厂商差异收在插件里，宿主按能力调度。需要按名字分支时先检查通用接口缺什么。 |
| 安装、加载、退出和恢复插件 | [插件宿主](src/plugin-host/)、[HubPluginBridge](src/runtime/agents/hub/hub-plugin-bridge.ts) | 检查 Worker 重启后旧事件是否仍能改变新实例，结束时释放订阅和资源。 |
| 刷新后找不到会话、列表顺序异常 | [HubSessionIndex](src/runtime/agents/hub/hub-session-index.ts) | 分别核对设备返回值、内存列表、持久化状态和客户端事件。检查旧请求晚到的情形。 |
| 创建、改名、发送、归档 | [HubSessionMutations](src/runtime/agents/hub/hub-session-mutations.ts) | 检查重复提交与并发刷新，重试不能多建会话或重复投递。 |
| 启动、休眠、唤醒 | [HubRuntimeCoordinator](src/runtime/agents/hub/hub-runtime-coordinator.ts) | 分清前台回合、后台工作和客户端观察者。分别检查适配器与宿主何时回收进程。 |
| RPC、权限和本地直连 | [服务](src/services/)、[设备授权](src/security/device-gate.ts)、[LAN](src/runtime/lan/) | 区分本机、远程和局域网的权限。保留设备授权、协作者撤销和严格单跳限制。 |
| 命令行、配置文件 | [Orches](src/cli/orches-cli.ts)、[配置驱动](src/runtime/agent-config/vendor-drivers/) | 命令复用服务能力。厂商文件格式由配置驱动处理，写入前考虑备份与恢复。 |

## 区分插件包和 Agent 行为

设计与验证范围见 [Agent 插件与 SDK](docs/agent-plugin-sdk.md)。

[加载器](src/plugin-host/plugin-loader.ts) 从 `aa-plugin.json` 或 `package.json` 的 `agentsAnywhere` 读取插件 ID、版本、API 版本和入口模块。外部插件不要占用内置 ID 或别名。

在入口用 [defineAgentPlugin](src/plugin-sdk/types.ts) 注册 Agent。返回 `manifest`，并提供包含 `probe` 和 `createRuntime` 的 `agentRuntime`。可以直接返回服务，也可以在工厂里用 `await ctx.use(...)` 加载独立的 Cordis 组件。每个服务只提供一次，`inject` 只声明调用依赖。旧插件可继续在顶层提供这两个方法。标准 ACP 插件可注入 [acpRuntime](src/plugins/support/acp-runtime-plugin.ts)，调用 `ctx.acpRuntime.create({ programs })`。按需实现登录、更新、配置、用量、自定义操作和生命周期钩子，未实现的能力不要声明为可用。

用临时数据目录验证安装、发现、启动、创建会话与卸载。验证装包后的入口和依赖能在独立宿主中解析，避免只在仓库依赖齐全时可用。可参考[外部插件加载测试](tests/plugin-host-hardening.test.ts)。

## 实现时守住边界

- 创建独立 ACP 插件用 `corepack yarn new:plugin <id> [目标目录]`，会生成插件并检查类型。选空目录，参见[最小示例](examples/starter-acp-plugin/README.md)。
- 新服务可用 `corepack yarn new:service <name>`。`corepack yarn new:agent <id>` 生成的是**配置驱动**，接入会话运行时另看插件接口。先用 `--dry-run` 查看计划。若输出中的注册提示写了正式版路径，仍在当前模块内操作。
- 宿主负责装配，服务通过 Cordis 上下文或事件总线获取依赖，不能反向导入宿主。Cordis 的 Service 子类用 TypeScript `private`，避免代理无法访问的 ES `#private`。具体约束见[架构测试](tests/connector-full-cordis.test.ts)。
- 区分 [权威状态和可重建缓存](src/storage/)。不要把会话正文写入设备状态库。凭据与配置原子写入，限制文件权限为 `0600`，日志不输出凭据。
- 外部 CLI 和终端用 `inheritedEnv` 清除 `ELECTRON_RUN_AS_NODE` 等宿主变量。Windows 的 `.cmd` 用 `resolveWindowsSpawnCommand` 解析。按绝对时间过期的定时器触发时重新核对截止时间，提前触发就继续等待。

## 验证

先准备本通道的 AAP 子模块，再在此目录运行 `corepack yarn install`。服务契约变化先执行 `corepack yarn contracts:generate`，同步客户端和兼容样例。修改内置 Orches 帮助后运行 `node scripts/sync-orches-skill.mjs generate`，再用 `node scripts/sync-orches-skill.mjs check` 核对。

```bash
corepack yarn check
corepack yarn build
```

并发问题用能主动控制返回顺序的测试复现。进程问题分别验证任务运行中、客户端离开、任务结束和再次连接。仅跑模拟适配器时，说明尚未覆盖的真实 Agent 和操作系统。
