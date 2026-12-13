# v3 会话标题

前端调用 `aap.v1.Sessions.create` 时省略 `title` 和 `auto_title`，包括先创建、再上传附件的流程。首句预览只用于本地显示。Connector 创建任何 Agent 的对话时都不传标题。若 CLI、MCP 或其他 API 调用方显式指定了名字，Connector 在创建后、发送首条消息前将它保存为 AA 自定义标题。Agent 提供标题后，列表与会话通过现有的 `session_upsert` 同步，用户手动改名优先。

## 工作设备上的自动命名设置

`aa.v3.Agents` 的 `list`、`watch`、`get_settings` 和 `update_settings` 返回的 Agent 信息或设置增加可选布尔字段 `auto_title`。只有支持此开关的 Agent 才返回该字段。旧版 Connector 和自行命名的 Agent 没有这个字段，客户端应隐藏开关。

`update_settings` 的可选参数 `auto_title` 接受 `true`、`false` 或 `null`（恢复默认值），省略时保持原值。不支持此功能的 Agent 拒绝写入并返回 `auto_title_unsupported`。设置保存在工作设备上，无需重启。

目前仅内置 Codex 提供此开关，默认开启。新建且未命名的对话首轮成功后，Connector 通过本机 Codex 的 `thread/sample` 让当前模型生成一次简短标题，再通过 `thread/name/set` 写回。该请求使用当前对话的上下文，会产生额外模型用量，不增加聊天轮次。关闭开关、用户已命名、首轮失败或中断时跳过。旧版 Codex 不支持采样或生成失败时保留原有预览。不会给已有会话批量改名。
