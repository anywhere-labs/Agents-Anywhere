# 最小 ACP 插件

把 `index.mjs` 中的 `example-acp` 换成自己的 Agent ID 和可执行文件名。程序应当支持通过标准输入输出进行 ACP 通信。如果需要 `my-cli acp`，使用 `ctx.acpRuntime.create({ programs, defaultArgs: ["acp"] })`。

在设备的插件设置里安装这个目录，或用 `npm pack` 打包后上传。示例本身不包含模型和可执行程序。宿主在加载时提供 `@anywhere-labs/plugin-sdk`，无需把 SDK 或 Cordis 打进包里。`["acpRuntime"]` 声明启动依赖，`agentRuntime` 是该 Agent 提供给宿主的服务。

## 在独立目录检查类型

在 Alpha Connector 目录运行 `corepack yarn build`。把下列配置保存为插件目录下的 `tsconfig.json`，将路径改成构建好的 SDK 入口。用 TypeScript 5.8 或更高版本运行 `tsc -p .`，也可以直接在编辑器里查看 `ctx.acpRuntime` 的参数提示。

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "allowJs": true,
    "checkJs": true,
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "paths": {
      "@anywhere-labs/plugin-sdk": ["/path/to/connector-alpha/dist/src/plugin-sdk/index.d.ts"]
    }
  },
  "include": ["index.mjs"]
}
```
