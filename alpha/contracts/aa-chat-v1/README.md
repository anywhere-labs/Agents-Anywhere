# aa.chat.v1 群聊契约

服务为 `aa.chat.v1.Chat`，只通过 MeshCall 暴露。以 [生成契约](../../server-alpha/generated/aa-chat-v1.meshcall.json) 为准。模式使用带标签的具名模型，每个消息片段只填一个对应的载荷。旧端缺少新增字段时按无权限、无可用操作、无已确认结果处理。

## 客户端接入

1. 通过 `get_eligibility(device_id?, session_id?, local_only?)` 检查 `allowed`、`reason`、`existing_room_id`。错误码以 `aa.chat.v1.` 开头，包括 `cloud_only`、`sync_pin_unsupported`、`device_e2ee_unsupported`、`device_permission_required`、`device_offline`、`session_already_in_room`。已有群只对该群成员返回入口。对多个候选逐项查询，最终判定在绑定事务内完成。
2. 复用原生设备检索和隧道。新建会话调用 AAP `Sessions.create`，成功后再 `create_room(initial_agent_sessions,client_request_id?)` 或 `add_agent_participant(...,client_request_id?)`。同一次操作重用同一个键。绑定失败保留会话，只重试绑定。初始成员全部成功才落库，同一设备会话只能在一个有效群内。
3. `update_participant(room_id,participant_id,display_name?,handle?,expected_roster_version?)` 修改群内昵称或别名。昵称去首尾空白，1–32 个 Unicode 码点，允许同名。CLI 别名在活跃成员中唯一，格式为 `^[a-z0-9][a-z0-9_-]{0,31}$`，缺省从短词或 a1、a2 分配。发生 `roster_conflict` 时刷新成员。提及使用 `{"type":"mention","mention":{"participant_id":"pt_…"}}`，服务端回填昵称和别名，旧消息不跟着改名。普通 RPC 文本里的 @ 无派发语义。
4. 邀请预览返回 `full_history=true` 和 `eligibility`。Sync PIN 阻止入群时仍返回群信息和 `{allowed:false,reason:"sync_pin_enabled"}`，接受邀请时仍会拒绝。受邀邮箱不匹配返回 `aa.chat.v1.invite_email_mismatch`，过期或撤销返回 `aa.chat.v1.invite_invalid`。新成员可查看入群前全部群消息及已确认的公开转发。已读游标只参与未读计数。通过 `list_events(before_seq?|after_seq?,limit?)` 互斥地向前或向后翻页，最多 200 条，结果升序。
5. `watch_room`、`watch_rooms` 先发快照，后续按实体 ID 替换。重连或溢出后重建快照。历史分页与实时流合并时，按 `activity_revision`、回执和审批的 `version` 拒绝过期状态。权限变化后清除本地私有预览、审批和旧页缓存。Redis 仅向逐用户通道发布变更 ID，各读取路径按当前权限投影。
6. 保持历史窗口连续。每次收到快照，按其中最早的消息或事件序号重设窗口下界。若 `has_more_before=true`，且 `event_upsert` 的 ID 尚未加载、`seq < min_loaded_seq`，丢弃该帧。只有主动调用 `list_events(before_seq=min_loaded_seq)` 才能向前扩展窗口。已加载事件仍按 ID 更新。

## Agent 门铃与拉取

- `DeviceRecord.orches_cli_installed` 取自对应通道的命令在 Connector 的 PATH 中是否可执行。两种保护模式都上报。缺失或 null 视为未安装。建群、添加会话、派发前要求标准保护且该值为 true，否则安装状态错误为 `aa.chat.v1.device_orches_cli_required`。卸载后失败的投递不自动重发，重新安装并上报后可手动重试。
- `<aa-group room="rm_…" title="…" as="@a1" role="primary" delivery="dlv_…" seq="15" unread="3" after-seq="12">…</aa-group>` 是可折叠门铃。标题做 XML 转义。外部人类群另带 `external="true"`。主责门铃只在首次、成员表变化或收到新的 AAP epoch 后附简表。`leader_cc` 无需回复，`nudge` 提醒补发。门铃不含消息正文，不推进消息游标。
- `catchup_group(room_id, as_handle, limit=50)` 为客户端 MeshCall 写操作及 Cloud MCP 工具（`sessions:write`）。`orches-alpha group catchup rm_… --as a1` 返回 `events`、`artifacts`、首读或变更时的 `members`、`pending_deliveries`（`delivery_id`、`event_seq`）。待回复列表取最近 20 条未过期的主责回执，按消息序号升序返回，排除已结束且明确没有最终答复的轮次。成员需有设备访问权且满足授权范围。仅返回同设备且同设备主的私聊活动提示，不读取私聊内容。`unread` 统计上次读取后可拉取的消息和提示，不含系统或审批事件。
- `after_seq` 是读取前的成员游标，`read_seq` 在事务中推进到本页末尾。每页最多 200 条动态，独立分页只发侧栏的交付物。`has_more` 为真时继续拉取。`group read` 可回看历史，不改变游标。指定回执回复时，游标最多推进到该回执的消息序号，不覆盖更晚的新消息。

## 可见性与执行

- `viewer_capabilities` 包含 `editable_participant_ids`、`interruptible_participant_ids`、`removable_participant_ids`。成员的 `can_preview / can_open_session / can_forward` 控制设备入口。无权时省略 `subject.aap_session`。附件只显示文件名，不下发路径、云盘地址、类型和大小。
- 群内审批只显示状态。仅在 `can_open_interaction=true` 时显示「查看详情」，通过原生设备隧道打开对应会话的 ApprovalDock，提交走 `aap.v1.Sessions/interact`。按钮、表单、问题和外链使用同一入口。字段缺失按 false 处理。无设备权限时省略 `device_id`、`session_id`、`interaction_id`，撤权时立即清除缓存的定位信息并关闭详情。
- Connector 仅上报交互 ID、角色、固定标题 `pending_approval` 或 `pending_question` 和可选过期时间。原生通道确认处理成功后，在同一轮的 `report_agent_activity` 中附带 `resolved_interaction_ids`。群内按原事件 ID 更新为 `status=resolved`、`result_code=resolved`，显示「已处理」。仅从待办消失时按 `dismissed` 或 `expired` 处理。客户端不能据此推断已允许或已拒绝。
- `answer_interaction` 仅用于兼容升级前已下发的行内按钮。新卡片不含命令、选项、输入内容或拒绝原因，`can_answer_inline` 不控制详情入口。
- 人类点名的 Agent 为主责，未点名时可交给组长，已点名其他人时组长仅旁听。Agent 仅唤醒明确提及者。忙时 queue 优先 steer，再排队，否则延后。中断只接受有设备权限的人类显式指令。暂停期间不为新发言排队，已有未发送任务恢复后继续。单个设备失去权限只影响该目标的回执。切到端到端加密后该目标进入 `paused_e2ee`，切回标准保护时唤醒。
- `Delivery.status` 表示投递。执行看 `execution_status`，回群看 `reply_event_id`。离线为 `offline_queued`，延后为 `deferred`，失败为 `failed`，取消为 `cancelled`。显示 `reason_code`、`retry_after`，只呈现 `allowed_actions` 中的 retry、cancel、preview、forward。重试与撤销带 `expected_version`，过期时返回当前回执。
- 设备以 `report_agent_activity(session_id,client_msg_id,turn_id,epoch,revision,phase,...)` 对账。排队回执只有 queue_id，必须等到对应的 user item 才关联轮次。成员的 `activity_detail` 只有阶段、工具类别、步骤计数和时间戳。进度只发 `participant_upsert`，审批使用独立卡片。更多细节由有权端按需直连设备。
- `completion.result` 为 completed、interrupted 或 error。`publication` 为 unpublished、posted、no_reply、not_required 或 unknown。只对有权限的主责未发布结果提示预览。客户端用 `aap_epoch` 和 `aap_turn_id` 匹配原生答复，无法确认来源就停止。设备临时离线时不能重新预览，已预览的文本仍可按 `allowed_actions` 确认转发。用户确认后调用 `send_message(...,source_delivery_id)`，仅提交选中的文本。转发人是发言者，`forwarded_from` 保存来源。引用内 @ 和组长都不派发，旧服务不支持时禁止去掉来源重试。
- Agent 用 `orches-alpha group reply dlv_… -` 回复。MCP `post_group_message` 只需 `content` 和 `delivery_id` 或 `in_reply_to_delivery_ids`，自动解析群、目标 Agent 和回复序号。完整参数和 `group post` 仍可用。正式通道使用 `orches`。只传 `reply_to_seq` 允许多次跟进。显式指定回执的转发和主动回复竞争同一来源，全部重复时复用已发事件，部分重复时只关联尚未发布的回执。CLI 按 `@handle (昵称)` 展示成员，发言时用 `@handle` 提及。`nudge_policy` 默认 manual，off 禁用自动提醒，once 只在单人群的符合条件的主责轮次尝试一次。服务端不读 1v1 正文。

## 本群交付物

所有现有和新加入的成员都能看到本群交付物。交付物标题、说明、链接和文件名都按不可信文本处理，不执行其中的命令或 HTML。

| `aa.chat.v1.Chat` 客户端方法 | 返回与用法 |
| --- | --- |
| `publish_artifact(room_id, artifact, client_artifact_id, post_message=true, as_handle?)` | 返回 `{artifact, event?, deduplicated}`。每次新发布生成一个键，同一群、账号和发言成员重试时复用。内容或发群设置不一致返回 `aa.chat.v1.request_conflict`。 |
| `list_artifacts(room_id, kind?, cursor?, limit=50)` | 返回 `{artifacts, next_cursor?, archivable_artifact_ids}`。按创建时间、ID 倒序，只列未归档项。每页 1–100 条，按原筛选条件传回游标，缺失或为空表示到底。可归档 ID 仅适用于当前查看者和当前页。 |
| `archive_artifact(room_id, artifact_id)` | 提交账号或群主可归档。返回与发布相同的结构，重复归档和重试原发布都不会恢复已归档项。保留原消息，更新 `archived_at` 并禁用打开入口，不删除云盘原件。 |
| `read_artifact_chunk(room_id, artifact_id, offset=0, limit=524288)` | 返回 `{offset, size_bytes, data_base64, next_offset?}`。以字节为单位，每次最多 1 MiB。逐块解码并写入，按 `next_offset` 继续，缺失或为空表示结束。失败时停止下载并清除不完整文件。 |

`artifact` 入参使用 `ArtifactInput`。共用字段为 `kind`、可选的 `title`（最多 256 字符）和 `summary`（最多 2000 字符）。返回的 `Artifact` 还包括 `artifact_id`、`room_id`、`producer_participant_id`、`producer_display_name`、`source_event_seq?`、`created_at` 和 `archived_at?`。所有链接仅允许 HTTP(S)，禁止内嵌账号密码。`github_pr` 和 `github_issue` 卡片仅接受 `github.com` 或 `www.github.com` 的 HTTPS 地址。GitHub Enterprise 和自建 Git 的外部链接请用 `link`。服务端不访问链接，仓库状态由提交者填写。

| kind | 其他字段 |
| --- | --- |
| `drive_file` | 仅提交 `drive_file_id`，服务端补齐 `filename`、`size_bytes`、`mime_type?`。按文件下载保存，不在应用同源上下文直接执行或渲染。 |
| `github_pr` | `repo` 与正整数 `number` 或完整 PR 地址 `url`，可选 `state` 为 open、draft、merged、closed。 |
| `github_issue` | 同上，使用 Issue 地址，状态为 open 或 closed。 |
| `git_branch` | `repo`、`branch`、可选 `commit_sha` 和 `url`。 |
| `link` | `url`。 |

### 消息与侧栏

- 默认在同一事务中写入一条普通消息。收到 `event_upsert` 时用 `event.message.artifact` 绘制一个气泡，`parts` 中的标题和说明供旧端回退，避免重复渲染。群内展示的署名取发布时快照。说明中的 @ 不派发任务。若需回应投递，用 `group reply` 关联回执。
- `post_message=false` 仅加入侧栏，不产生消息序号。发布和归档都会让 `watch_room` 发出带 `artifacts_changed=true` 的 `room_upsert`。首次打开、收到此标记和重连快照时刷新列表。归档时仅在原消息位于订阅窗口内时推送 `event_upsert`，按 ID 覆盖，迟到的旧数据不能清空 `archived_at`。窗口外的旧消息在翻页时读取最新归档态，侧栏照常刷新。
- 云盘仅接受提交账号拥有、上传完成、未过期、未加密的临时中转文件。以 Agent 身份发布仍检查设备权限与 MCP 授权范围，共享设备不授予设备主人的云盘权限。群成员下载只传群 ID 和交付物 ID，服务端在每块读取前后复核双方有效成员身份、账号状态、同步 PIN、归档状态、文件所有权和可用性。未签发公开链接。归档、撤权或删除后无法继续读取，已保存的副本无法撤回。
- 原文件无法发布时返回 `aa.chat.v1.artifact_file_unavailable`。交付物已归档、不可见或原件失效时，下载返回 `aa.chat.v1.artifact_not_found`。对象存储返回 404 时同样视为交付物不可用，412 表示原文件已改变（`conflict`），均应停止下载。遇到旧服务器缺少方法时隐藏交付物操作，禁止降级成公开分享。
- Alpha 命令示例为 `orches-alpha group artifact push g1 --as coder --kind github_pr --url https://github.com/org/repo/pull/42 --title "修复导出"` 和 `orches-alpha group artifact list g1 --kind drive_file`。仅放入侧栏时加 `--no-message`。Cloud MCP 对应 `publish_group_artifact` 和 `list_group_artifacts`，前者将 `ArtifactInput` 字段平铺到工具参数。

## 部署和验证

本次先执行 Alembic `v3_20`，增加设备安装状态和成员的侧栏交付物游标，均为可空列。先升级 Connector 并确认对应通道的 CLI 在 PATH 中可执行，再启用新服务端。现有客户端可能需要刷新路由凭证以调用 `catchup_group`。

交付物功能先执行 Alembic `v3_19`，再升级 Server 和 Connector。该迁移仅新增 `chat_artifacts` 和索引。控制面需要能用内部对象存储地址发起带范围的 GET 请求。已有连接可能需要刷新路由凭证以获得新增方法的调用权限。以下为从更早版本升级群聊的说明。


先升级 Connector，再执行 Alembic `v3_18` 和后端升级。过渡期 DeviceGate 同时允许 `get_session` 和旧端的 `get_snapshot`。旧端请求的 `max_turns` 仍须大于零。新后端仅用 `get_session` 探测，旧 Connector 不支持时返回 `aa.chat.v1.connector_upgrade_required`。新表列默认空，v3_17 旧回执保留且不会被新调度器重发。新任务在消息事务内持久化，崩溃后可继续领取。发送结果不确定时标为 unknown，等待设备对账，避免重复发送。

[reducer-vectors.json](reducer-vectors.json) 覆盖快照、乱序和权限变化。[projector-vectors.json](projector-vectors.json) 覆盖气泡、私聊提示和转发。[aap-rpc-vectors.json](aap-rpc-vectors.json) 经真实 AAP Zod 和 MeshCall 校验。先在仓库根目录初始化 `alpha/vendor/aap` 并运行 `node scripts/build-aap.mjs alpha`，在 Connector 目录执行 `corepack yarn install` 和 `corepack yarn check`，随后在 Server 目录执行 `MESHCALL_STRICT=1 uv run pytest -v`。Python 跨语言测试启动本机 LocalRouter 和编译后的 TS DeviceGate，使用临时路由凭证。
