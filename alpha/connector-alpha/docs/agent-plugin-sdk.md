# Agent 插件与 SDK 设计 · Alpha

以普通 ACP 和原生 AAP 为例，说明如何在 Alpha Connector 里接入 Agent，并告诉宿主配置什么时候生效。现有项目迁移时先保留插件 ID 和 Agent ID，逐个替换运行服务。

## 快速开始

在本通道的 Connector 目录准备好依赖后运行下列命令。示例将创建独立的 ACP 工程并检查类型，目标目录必须为空或尚不存在。

```sh
corepack yarn new:plugin my-agent ~/code/local/my-agent
cd ~/code/local/my-agent
node typecheck.mjs
npm pack
```

默认查找与 ID 同名的 `my-agent` 可执行程序。设备上已安装同名标准 ACP 程序时，可将生成的 `.tgz` 直接装到这台设备。若实际命令是 `my-cli acp`，把入口里的 `programs` 改成 `["my-cli"]`，在 `create` 参数中增加 `defaultArgs: ["acp"]`，再检查、打包。

生成的 `index.mjs` 支持 TypeScript 类型检查。开发时借用本机 Connector 的 SDK 声明和编译器，换机器时按[示例说明](../examples/starter-acp-plugin/README.md)重建类型路径。包里不带本机路径与宿主依赖。已有的 `new:agent` 生成配置驱动，和本命令分别使用。

## 一个插件需要写什么

新插件使用 `agentRuntime` 需要本轮 Alpha 宿主。仍要兼容旧宿主的插件请保留顶层 `probe`、`createRuntime` 和旧的变更返回值。保留包入口 `package.json#agentsAnywhere` 或 `aa-plugin.json`、API 版本 1 和 `defineAgentPlugin`。包 ID 用于装卸，Agent ID 用于寻址，运行实例有自己的代次。能对话的 Agent 必须有清单、探测和运行时。其他服务按需提供。

| 职责 | 插件实现 | 宿主负责 |
| --- | --- | --- |
| 运行时 | `probe`、`createRuntime`，返回原生 `AgentHandle` | 探测调度、启动与回收、转发 AAP |
| 设置 | `settingsSchema`、变更处理，区分删除、默认值和显式关闭 | 校验、保存、将变更传给当前实例 |
| 模型和网关 | 复用 `configDriver` 的 inspect、diff、apply、restore，读写厂商文件 | 选择配置、协调生效、刷新缓存 |
| MCP | `mcpDriver` 声明传输和范围，实现 list、diff、apply、remove | 传入 user 或 project 范围，汇总变更结果 |
| 认证、运维、用量、操作 | 沿用 `auth`、`ops`、`usage`、`actions` 的具体方法 | 按能力开放入口，执行权限校验和生命周期调度 |

沿用 [SDK 类型](../src/plugin-sdk/types.ts)。原生作者直接返回 `{ handler: AapHandler, close, onExit }`。标准 ACP 可注入 `acpRuntime` 使用现成的探测和启动。配置格式、备份、原子写入和恢复由插件负责，SDK 不代管 JSON、YAML 或厂商规则。只实现部分功能时，声明和实际可调用的方法要一致。宿主已有的通用能力也算有效实现。

### 服务的边界

Plugin Host 内的共享服务包括 `agentPlatform`、`acpRuntime`、`pluginKv`、`configFs`。每个 Agent 有独立的 Cordis 作用域，里面的同名服务互不可见。使用 `agentRuntime` 等专用名字，避开 Cordis 保留名 `runtime`。`defineAgentPlugin` 在执行工厂前建立作用域，直接注册的旧插件由平台补齐。插件只实现一次服务，宿主调用也要经过这个作用域。不能同时维护两套可变注册表。

- `inject` 只回答启动时需要哪些服务。不会因为依赖了网关就推断修改网关一定要重启。
- 卸载时先拒绝新请求，撤销别名与订阅，关闭对应句柄，释放服务。中途注册失败同样清理。慢请求或旧退出事件不能写入新实例。
- 与现有 `AgentPluginDefinition` 共存。旧对象式插件由宿主适配到同一调用路径，既有安装包无需重写。进程内作用域仅隔离服务名和生命周期，插件仍有本机代码执行权限。

## 接入一个插件

### 标准 ACP

下面是[最小可加载包](../examples/starter-acp-plugin/index.mjs)的入口，假设机器上已有 `example-acp` 可执行程序。它需要支持标准 ACP，普通的交互式终端程序不能直接代替。

```ts
import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk"

const id = "example-acp"
const programs = [id]

export default defineAgentPlugin("starter-acp-plugin", ctx => ({
  manifest: {
    id,
    name: "Example ACP",
    protocol: "acp",
    platforms: ["macos", "linux", "windows"],
    programs,
  },
  agentRuntime: ctx.acpRuntime.create({ programs }),
}), ["acpRuntime"])
```

`create` 同时提供探测和启动。需要参数时，给它传 `defaultArgs`。如果 CLI 的探测规则有差异，可以直接实现 `probe`，只复用 `ctx.acpRuntime.launch`。内置的 [ACP 插件](../src/plugins/builtin/acp-family.ts) 使用同一入口。

### 按需组合 Cordis 服务

只有探测和启动时，可以沿用上面的小对象。希望某个服务单独声明依赖、初始化或释放资源时，在同一个工厂里用 `ctx.use()` 装配它。下面是一个完整的 TypeScript 入口。假设设备安装了 `example-acp`，本地已用 `pluginKv` 存过订阅计划。还没有记录时，用量查询会返回不可用。

```ts
import { Context, Service } from "cordis"
import { defineAgentPlugin, type AgentUsageFacet } from "@anywhere-labs/plugin-sdk"

const id = "example-acp"
const programs = [id]

class Usage extends Service implements AgentUsageFacet {
  static readonly inject = ["pluginKv"] as const
  constructor(ctx: Context) { super(ctx, "usage") }

  async readUsage() {
    const plan = await this.ctx.pluginKv.get("starter-acp-plugin", "plan")
    return { available: plan !== null, plan }
  }
}

export default defineAgentPlugin("starter-acp-plugin", async ctx => {
  await ctx.use({
    inject: ["acpRuntime"],
    apply(local: Context) {
      local.provide("agentRuntime", local.acpRuntime.create({ programs }))
    },
  })
  ctx.use(Usage)
  return {
    manifest: { id, name: "Example ACP", protocol: "acp", platforms: ["macos", "linux", "windows"], programs },
  }
})
```

- 注册 Agent 时必须能取得 `agentRuntime`，所以要等必需服务就绪。可选服务可以等待自己的依赖。依赖消失时 Cordis 会释放对应服务，依赖恢复时重新加载。不要在两个入口重复提供同名服务。
- 自己提供一个依赖时，先把提供方装成独立子组件，再加载使用方。在同一个尚未完成的工厂中直接 `ctx.provide()`，随后等待依赖它的组件，可能得到 `fiber is pending`。
- `inject` 只声明实际调用的服务。例子中用量查询只读取本地缓存，因此只注入 `pluginKv`。需要访问别的服务时声明对应依赖，可选查询用 `ctx.get("usage")` 并处理缺失。
- 可选服务发生变化时，Worker 只通知宿主更新受影响 Agent 的能力。运行服务消失时，宿主会关闭旧句柄。依赖恢复后可以重新启动该 Agent。
- 工厂仍可直接返回其他服务。内置的 [Claude](../src/plugins/builtin/claude-plugin.ts) 混用这两种方式。外部的 [Starter Echo](../examples/starter-agent-plugin/index.mjs) 通过两个子组件分别提供原生运行时和健康检查。

### 原生 AAP

清单的协议填 `aap`，自己实现运行服务。下面的 `detect`、`connect` 由插件提供。连接对象直接交出 AAP 处理器，`onExit` 返回取消订阅的函数，`close` 完成时表示连接已经释放。

```ts
import type { AgentRuntimeService } from "@anywhere-labs/plugin-sdk"

const agentRuntime: AgentRuntimeService = {
  probe: input => detect(input),
  async createRuntime(input) {
    const connection = await connect(input)
    return {
      handler: connection.handler,
      onExit: listener => connection.onExit(listener),
      close: () => connection.close(),
    }
  },
}
```

把 `agentRuntime` 与 `manifest` 一起返回，或者在上面的子组件里调用 `local.provide("agentRuntime", agentRuntime)`。原生适配器接入见 [Codex](../src/plugins/builtin/codex-plugin.ts)。老包继续在顶层返回 `probe` 和 `createRuntime` 即可。

### 本地开发和验证

Plugin Host 在运行时解析 `@anywhere-labs/plugin-sdk`、`cordis`、`@anywhere-labs/aap`。构建时保留这些导入，不要把框架打包进插件。当前 SDK 随 Connector 提供，未独立发布。本地编译与类型提示的配置见 [ACP 插件示例](../examples/starter-acp-plugin/README.md)。安装到宿主的包应包含编译后的 JavaScript 入口及其资源。

脚手架为 SDK、Cordis 和 AAP 配好类型路径，也会检查同目录的 `.ts` 和 `.mts` 文件。`typecheck.mjs` 只做检查。使用 TypeScript 入口时，自行编译并在包清单里将 `entry` 和 `files` 指向产物。

以下检查在 Connector 目录运行。用临时数据和模拟进程验证，既不需要模型账号，也不会写入个人 Agent 配置。

```sh
corepack yarn build
node --test dist/tests/agent-plugin-services.test.js dist/tests/plugin-sdk-external.test.js dist/tests/plugin-management-p4a.test.js dist/tests/plugin-activation.test.js dist/tests/plugin-legacy-settings.test.js
```

### 哪些情况下允许重启

原生插件可以在句柄上提供 `canRestart()`，只有能确认当前实例没有未完成工作时才返回 `true`。标准 ACP、Codex、Claude、Pi 和 Antigravity 使用 [AAP 内存中的状态](../src/runtime/agents/drivers/restart-check.ts)，不会为了判断空闲而逐条加载历史对话。宿主还会检查正在创建和发送的请求、运行中和待交互的会话。WorkBuddy 还会核对连接和实时任务。DSH，以及未提供方法、查询失败或状态不明确的插件会保留待重启，用户可以手动重启。这个约定适用于配置和服务变更引起的重启，手动停止、禁用、卸载和休眠有各自的流程。

## 一次变更如何生效

`Activation` 说明本次改动对当前运行实例的影响。设置钩子可以直接返回下表中的值。配置和 MCP 驱动在原来的写入结果上增加可选的 `activation` 字段。举例来说，写入后只有新会话才读取模型的插件返回 `{ ...result, activation: "next-session" }`，宿主会保留正在进行的会话。

期望值、已保存的值、运行中使用的值分别判断。服务健康状况也单独判断。以用户在运行中切换模型为例，插件写入文件后有可能仅新会话能读到，也可能必须重启。哪个成立，由实际执行变更的服务判断。

| 服务返回 | 当次变更的含义 | 宿主动作 |
| --- | --- | --- |
| `unchanged` | 无有效差异 | 不重复操作。只有确认已回到运行值时，才取消该项的待重启 |
| `applied` | 当前运行实例已接受 | 更新该项的生效基线 |
| `next-session` | 新会话读取新值，已有会话保持原值 | 保持现有会话，不重启 |
| `restart` | 当前实例要重启才会读取 | 记录该项待重启，按下面规则执行 |

新接口发生错误就抛错。旧接口的 `ok: false` 等失败结果必须保留失败语义。保存失败不改运行基线。保存成功但热更新失败要明确告诉调用方，允许重试，不能伪装为已生效。错误和状态不得附带令牌、密钥或完整配置。缺少结果的旧接口走原有兼容策略，`restartRequired: false` 只说明不要求重启。

1. 先校验、比较有效值并保存。未启动的 Agent 不因保存被拉起，下一次启动读取已保存值。对真实运行实例执行插件变更，传递必要的上下文，不向插件暴露整个 Hub。
2. 同一 Agent 的写入按顺序处理或用版本保护。按变更来源和作用范围区分待生效项。相同写入不重复触发，改回原值可以取消这一项。另一个 MCP 服务或模型配置仍待重启时保留标记。启动命令、参数等宿主拥有的差异仍由宿主判定。
3. 允许重启且空闲时合并执行。存在前台回合、后台任务、待交互或无法确认安全时保留待重启，不强停。真正停止前重新核实运行代次和忙闲状态。有任一待办不允许自动重启时，保持手动重启。仅在新实例成功加载相应变更后清除标记。
4. 保留旧客户端的 `restart_required` 和 `restarted` 语义。新客户端可查询插件字段的状态。只有实际完成重启才报告已重启。

### 登录、退出和软件更新

安装方式通过 `installMethods` 声明，更新计划由 `ops.checkUpdate` 提供。宿主负责执行和验证，插件通过以下钩子说明操作完成后的影响。旧类型中的 `ops.install`、`ops.update` 没有独立的执行入口。

| 操作 | 插件提供的结果 | 宿主如何处理 |
| --- | --- | --- |
| AAP 登录 | `auth.afterSignIn(handle)` 返回 `Activation` 或不返回值 | 只有 AAP 确认登录成功后才调用。返回终端命令或等待外部授权时不确认生效。登录不会主动重启 |
| 退出登录 | `auth.signOut()` 在原结果上附加 `activation` | 明确失败时向调用方报告失败。旧插件成功但未说明时沿用重启需求，重启前检查空闲 |
| 安装、更新 | `ops.afterInstall({ platform, ok })`、`ops.afterUpdate({ platform, ok })` 返回 `Activation` 或不返回值 | 仅成功时处理生效结果。旧接口默认需要重启。安装不主动重启，更新后满足安全条件才自动重启 |

对于需要先停进程的更新，宿主会在替换前检查是否可以安全停止。仍有任务或不能判断时，本次更新会中止，等任务完成后再试。插件负责说明更新的要求，进程由宿主管理。

### 查询每个设置的状态

在 `manifest.settingsSchema` 中用 `activation` 声明字段的默认生效方式。例如 `{ key: "channel_tier", type: "select", label: "运行通道", options, defaultValue: "stable", activation: "restart" }`。需要执行热更新或按当前情况判断时，实现 `lifecycle.onSettingsChanged`。显式返回的结果优先于默认声明。旧字段 `restartRequired` 仍可使用。

声明 `"applied"` 时，插件必须确保钩子成功后运行实例已经采用新值。仅在清单中声明、没有钩子处理时，宿主不会声称热更新成功。如果旧钩子没有返回值，未声明 `activation` 的字段仍沿用原来的规则，不会因与其他字段同时保存就多出一个重启要求。

`get_settings` 和 `update_settings` 返回的设置对象都有可选的 `settings_status`。旧版宿主可能省略它。此时沿用原有重启提示，不能据此断定字段已经生效。

例如，用户将运行通道从稳定版切换到预览版，Agent 仍在处理任务。这时读取到的设置可包含下面的内容。

```json
{
  "settings_values": { "channel_tier": "canary" },
  "settings_status": {
    "channel_tier": { "saved": true, "status": "restart", "effective_value": "stable" }
  }
}
```

- `settings_values` 包括默认值。`saved` 表示存在个人覆盖值，恢复默认值后为 `false`。布尔值 `false` 也可以是用户明确保存的值。
- `effective_value` 只在宿主能确认时提供。密钥继续通过 `configured_secret_keys` 表示是否已配置，不向客户端返回值。
- `status` 包含四种变更结果，还可表示 `not-running`（未启动）、`failed`（生效失败）和 `unknown`（无法确认）。`retryable` 表示这次失败是否允许重试。

### 同时改两个设置

`lifecycle.onSettingsChanged(handle, patch)` 只收到变化的键。没有这个键就保留原值，`null` 表示移除个人设置并恢复默认值，`false` 是明确关闭。所有项都能立即生效时返回 `"applied"` 即可。一次写入的效果不同，则为每个变更键返回结果。

例如在 Starter Echo 里，同时切换运行通道并打开详细输出，插件先更新当前实例的详细输出，再返回下面的结果。

```ts
return {
  activationByKey: {
    channel_tier: "restart",
    verbose_mode: "applied",
  },
}
```

现在单独把运行通道改回启动时的值，详细输出仍然开启，运行通道的待重启提示会消失。如果模型也有尚未生效的改动，模型的重启要求仍然保留。旧插件继续返回 `{ restartRequired }` 时，宿主结合原有声明处理。

### 运行示例时看什么

用 Starter Echo 创建一次对话，再改默认标题、回复前缀和运行通道。当前对话会使用新前缀，标题保持原样。新对话使用新标题。运行通道会要求重启，改回原值可取消这项要求。这个例子把默认值放在一处，设置清单、启动和恢复默认值共用同一份定义。

## 怎样判断设计可用

- **外部作者**。独立安装示例包，探测、启动、创建会话、处理消息、退出和卸载。两个 Agent 提供同名服务，卸载一个后另一个仍可用。旧插件也能走通。
- **真实路径**。普通 ACP 走共享适配器。Codex 桌面联动开、关、改回，检查运行值和待重启状态。模型网关应用和恢复都经过真实控制器。MCP 用实现了驱动的测试插件验证写入与移除，不声称已经支持所有厂商的全局同步。
- **反例**。热更新抛错、写入无差异、多个来源并存、忙时改配置、启动失败、旧实例迟到。用可控异步事件验证，断言实际停止次数、返回给调用方的结果和运行状态。
- **复盘**。分别记录实现和试用遇到的重复声明、需要猜测的默认值和必须访问宿主内部才能完成的操作。每次调整写明解决了什么问题、如何复测。保留一个独立评审视角，从需求出发找遗漏。

## 实施记录

初始基线 `75808ff55`。设置热更新异常曾被转换成无需重启，原生配置通知强制要求重启，MCP 只有写入计数。

第一轮（`3779736f2`）将调用切到每个 Agent 独立的服务作用域。评审和外部试用都指出，ACP 探测和启动容易填入不同的参数。现在两者可以共用一份规格。用本地模拟程序走通了外部 ACP、内置 Amp 和 Codex。独立 TypeScript 包通过真实 Connector 发消息并收到 ACP 回答，两个旧版 AAP 包可以共存。尚未使用真实厂商账号。

第二轮（`767d992b9`）将设置、模型配置、供应商切换、插件动作和 MCP 写入接到宿主。试用时发现，逐个调用会话接口查询后台任务可能加载历史记录。改为让当前句柄确认是否空闲。外部 ACP、Amp 和 Codex 各列出 300 条模拟历史时，安全检查没有向模拟进程发出读取或恢复历史对话的请求。

交叉评审发现，批量修改可能让已经生效的字段也一直要求重启。用两个独立的旧版 Echo 包复现后，增加按键汇报的方式并保留旧包兼容。模型与 MCP 用测试驱动验证了写入、移除和重启标记。MCP 入口限宿主内部，本轮未引入面向用户的全局 MCP 管理页。

脚手架来自试用反馈。手写插件时需要找到 SDK 声明并配置编辑器。`new:plugin` 现在代为完成。用独立目录从零生成并打包后，在真实 Connector 里用模拟 ACP 程序完成安装、创建会话、接收回复和卸载。

第三轮用独立 TypeScript 包分别装配运行时和用量服务。通过真实 Worker 多次查询用量，确认插件能使用 `pluginKv` 并保留计数。将上面的 Cordis 示例从文档中取出，编译、打包并安装，在模拟 ACP 程序上完成对话和卸载。

给 Starter Echo 临时接入模拟认证服务后，登录要求重启，退出后插件确认立即生效，重新查询时原来的重启标记已取消。一次修改回复前缀、默认标题和运行通道时，分别得到已生效、新会话生效和待重启。用旧版客户端读写并恢复默认值后确认重启标记消失。模拟热更新失败后，相同的设置可再次提交，新回复使用了重试后的前缀。

独立评审发现 Worker 内的能力变化可能没有传到 Connector。用测试插件连续开启、关闭、重新开启用量服务，曾经需要先读一次 Agent 列表才能得到正确结果。修正后可直接查询用量。撤回运行服务时，旧实例退出。恢复依赖后可重新启动、创建会话。

## 试点范围与后续

- 旧安装包能在新宿主运行。使用新服务组合方式的插件需要更新宿主。设置接口仅增加可选字段。Web、iOS 和 Android 的客户端已同步，Desktop 使用 Web 工作台，界面仍沿用现有重启提示。
- 本轮只提供标准 ACP 脚手架。原生插件仍直接交出 AAP Handler。SDK 随 Connector 提供，未单独发布。
- 宿主会在调用驱动前核对目标运行实例，避免过期请求落到新实例上。驱动已经开始写入的外部文件仍由插件自行保证一致性。旧钩子的 `null` 语义保持不变，未来可另行提供恢复默认值后的有效设置。
