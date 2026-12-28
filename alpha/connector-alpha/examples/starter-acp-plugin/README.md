# example-acp

这是一个可直接加载的 ACP 插件。宿主提供 `@anywhere-labs/plugin-sdk` 和 Cordis，插件目录无需安装依赖。开发时使用 Node.js 22.5 或更高版本。

## 接入自己的程序

在 `index.mjs` 中设置 `programs` 和显示名称。默认程序名与 Agent ID 相同。如果实际命令是 `my-cli acp`，把 `programs` 改成 `["my-cli"]`，并使用 `ctx.acpRuntime.create({ programs, defaultArgs: ["acp"] })`。程序需要支持标准输入输出上的 ACP 协议。

`["acpRuntime"]` 声明启动依赖，`agentRuntime` 负责探测和启动。包 ID 用于安装和卸载，Agent ID 用于寻址。保持 ID 稳定，便于宿主识别升级后的插件。

## 本地开发

在已安装依赖的 Alpha Connector 目录运行 `corepack yarn new:plugin example-acp ~/code/local/example-acp`，即可创建项目并检查类型。目标目录可以不存在或为空，省略时会在当前目录下创建同名目录。

生成的 `tsconfig.json` 供本机使用。在插件目录运行 `node typecheck.mjs` 可再次检查类型，编辑器也能提示 `ctx.acpRuntime` 的参数。SDK 更新后，在 Alpha Connector 目录重新运行 `corepack yarn build`。

用 `npm pack` 生成压缩包，再到设备的插件设置里安装生成的 `.tgz`。运行时只需要入口、包清单和相关资源。新增资源时记得更新 `package.json` 的 `files` 列表。安装后要对话，设备还需能找到对应的 ACP 程序。

## 换机器或直接复制示例

保留插件源码和 `typecheck.mjs`。本地的 `tsconfig.json` 包含 SDK 路径，无需提交或随包分发。换机器后先准备好 Alpha Connector 的依赖并执行 `corepack yarn build`，再在插件目录运行下列命令。将最后一个参数换成新的 Connector 目录。

```sh
node typecheck.mjs ../connector-alpha
```

这会创建本机配置并检查类型。如果原配置已经存在，请先将它移开，命令不会覆盖已有文件。
