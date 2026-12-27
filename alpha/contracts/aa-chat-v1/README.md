# aa.chat.v1 群聊契约

服务为 `aa.chat.v1.Chat`，只通过 MeshCall 暴露。以 [生成契约](../../server-alpha/generated/aa-chat-v1.meshcall.json) 为准。模式使用带标签的具名模型，每个消息片段只填一个对应的载荷。旧端缺少新增字段时按无权限、无可用操作、无已确认结果处理。

## 客户端接入

1. 通过 `get_eligibility(device_id?, session_id?, local_only?)` 检查 `allowed`、`reason`、`existing_room_id`。错误码以 `aa.chat.v1.` 开头，包括 `cloud_only`、`sync_pin_unsupported`、`device_e2ee_unsupported`、`device_permission_required`、`device_offline`、`session_already_in_room`。已有群只对该群成员返回入口。对多个候选逐项查询，最终判定在绑定事务内完成。
2. 复用原生设备检索和隧道。新建会话调用 AAP `Sessions.create`，成功后再 `create_room(initial_agent_sessions,client_request_id?)` 或 `add_agent_participant(...,client_request_id?)`。同一次操作重用同一个键。绑定失败保留会话，只重试绑定。初始成员全部成功才落库，同一设备会话只能在一个有效群内。
3. `update_participant(room_id,participant_id,display_name?,handle?,expected_roster_version?)` 修改群内昵称或别名。昵称去首尾空白，1–32 个 Unicode 码点，允许同名。CLI 别名在活跃成员中唯一，格式为 `^[a-z0-9][a-z0-9_-]{0,31}$`，缺省从短词或 a1、a2 分配。发生 `roster_conflict` 时刷新成员。提及使用 `{"type":"mention","mention":{"participant_id":"pt_…"}}`，服务端回填昵称和别名，旧消息不跟着改名。普通 RPC 文本里的 @ 无派发语义。
4. 邀请预览返回 `full_history=true` 和 `eligibility`。Sync PIN 阻止入群时仍返回群信息和 `{allowed:false,reason:"sync_pin_enabled"}`，接受邀请时仍会拒绝。受邀邮箱不匹配返回 `aa.chat.v1.invite_email_mismatch`，过期或撤销返回 `aa.chat.v1.invite_invalid`。新成员可查看入群前全部群消息及已确认的公开转发。已读游标只参与未读计数。通过 `list_events(before_seq?|after_seq?,limit?)` 互斥地向前或向后翻页，最多 200 条，结果升序。
5. `watch_room`、`watch_rooms` 先发快照，后续按实体 ID 替换。重连或溢出后重建快照。历史分页与实时流合并时，按 `activity_revision`、回执和审批的 `version` 拒绝过期状态。权限变化后清除本地私有预览、审批和旧页缓存。Redis 仅向逐用户通道发布变更 ID，各读取路径按当前权限投影。

## 可见性与执行

- `viewer_capabilities` 包含 `editable_participant_ids`、`interruptible_participant_ids`、`removable_participant_ids`。成员的 `can_preview / can_open_session / can_forward` 控制设备入口。无权时省略 `subject.aap_session`。附件只显示文件名，不下发路径、云盘地址、类型和大小。
- 群内审批只显示状态。仅在 `can_open_interaction=true` 时显示「查看详情」，通过原生设备隧道打开对应会话的 ApprovalDock，提交走 `aap.v1.Sessions/interact`。按钮、表单、问题和外链使用同一入口。字段缺失按 false 处理。无设备权限时省略 `device_id`、`session_id`、`interaction_id`，撤权时立即清除缓存的定位信息并关闭详情。
- Connector 仅上报交互 ID、角色、固定标题 `pending_approval` 或 `pending_question` 和可选过期时间。原生通道确认处理成功后，在同一轮的 `report_agent_activity` 中附带 `resolved_interaction_ids`。群内按原事件 ID 更新为 `status=resolved`、`result_code=resolved`，显示「已处理」。仅从待办消失时按 `dismissed` 或 `expired` 处理。客户端不能据此推断已允许或已拒绝。
- `answer_interaction` 仅用于兼容升级前已下发的行内按钮。新卡片不含命令、选项、输入内容或拒绝原因，`can_answer_inline` 不控制详情入口。
- 人类点名的 Agent 为主责，未点名时可交给组长，已点名其他人时组长仅旁听。Agent 仅唤醒明确提及者。忙时 queue 优先 steer，再排队，否则延后。中断只接受有设备权限的人类显式指令。暂停期间不为新发言排队，已有未发送任务恢复后继续。单个设备失去权限只影响该目标的回执。切到端到端加密后该目标进入 `paused_e2ee`，切回标准保护时唤醒。
- `Delivery.status` 表示投递。执行看 `execution_status`，回群看 `reply_event_id`。离线为 `offline_queued`，延后为 `deferred`，失败为 `failed`，取消为 `cancelled`。显示 `reason_code`、`retry_after`，只呈现 `allowed_actions` 中的 retry、cancel、preview、forward。重试与撤销带 `expected_version`，过期时返回当前回执。
- 设备以 `report_agent_activity(session_id,client_msg_id,turn_id,epoch,revision,phase,...)` 对账。排队回执只有 queue_id，必须等到对应的 user item 才关联轮次。成员的 `activity_detail` 只有阶段、工具类别、步骤计数和时间戳。进度只发 `participant_upsert`，审批使用独立卡片。更多细节由有权端按需直连设备。
- `completion.result` 为 completed、interrupted 或 error。`publication` 为 unpublished、posted、no_reply、not_required 或 unknown。只对有权限的主责未发布结果提示预览。客户端用 `aap_epoch` 和 `aap_turn_id` 匹配原生答复，无法确认来源就停止。设备临时离线时不能重新预览，已预览的文本仍可按 `allowed_actions` 确认转发。用户确认后调用 `send_message(...,source_delivery_id)`，仅提交选中的文本。转发人是发言者，`forwarded_from` 保存来源。引用内 @ 和组长都不派发，旧服务不支持时禁止去掉来源重试。
- Agent 用 MCP `post_group_message(as_handle,in_reply_to_delivery_ids,...)`，或按提示执行 `orches-alpha group post rm_… --as a1 --reply-to-seq 12 --reply-to-delivery-id dlv_… --text '…'`。正式通道使用 `orches`。只传 `reply_to_seq` 允许多次跟进。显式指定回执的转发和主动回复竞争同一来源，全部重复时复用已发事件，部分重复时只关联尚未发布的回执。CLI 按 `@handle (昵称)` 展示成员，发言时用 `@handle` 提及。`nudge_policy` 默认 manual，off 禁用自动提醒，once 只在单人群的符合条件的主责轮次尝试一次。服务端不读 1v1 正文。

## 部署和验证

先升级 Connector，再执行 Alembic `v3_18` 和后端升级。过渡期 DeviceGate 同时允许 `get_session` 和旧端的 `get_snapshot`。旧端请求的 `max_turns` 仍须大于零。新后端仅用 `get_session` 探测，旧 Connector 不支持时返回 `aa.chat.v1.connector_upgrade_required`。新表列默认空，v3_17 旧回执保留且不会被新调度器重发。新任务在消息事务内持久化，崩溃后可继续领取。发送结果不确定时标为 unknown，等待设备对账，避免重复发送。

[reducer-vectors.json](reducer-vectors.json) 覆盖快照、乱序和权限变化。[projector-vectors.json](projector-vectors.json) 覆盖气泡、私聊提示和转发。[aap-rpc-vectors.json](aap-rpc-vectors.json) 经真实 AAP Zod 和 MeshCall 校验。先在仓库根目录初始化 `alpha/vendor/aap` 并运行 `node scripts/build-aap.mjs alpha`，在 Connector 目录执行 `corepack yarn install` 和 `corepack yarn check`，随后在 Server 目录执行 `MESHCALL_STRICT=1 uv run pytest -v`。Python 跨语言测试启动本机 LocalRouter 和编译后的 TS DeviceGate，使用临时路由凭证。
