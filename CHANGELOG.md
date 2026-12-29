# 更新日志

按版本记录用户能感知到的变化，最新版本在最前，每项一句话。接口变化、各端最低配套版本、数据库迁移和安装包记录见各版本的[发布说明](docs/releases/)。

## 未发布

### 升级须知

- 手机端直接连接 Tokens Anywhere（设备授权码登录）需要 Server v3 执行 `v3_16` 数据库迁移（仅在 Tokens 连接表新增可空列，不改写已有数据，兼容旧版客户端与已有连接）。（[#1319](https://github.com/anywhere-labs/Agents-Anywhere/pull/1319)）

### Codex 与 Claude

- 修复 Codex 桌面端远程控制桥接容易断连、断连后打开对话长时间转圈卡死及对面新开对话无法实时同步的问题：升级本地 `codex-bridge` 至 `0.2.1`（持久化绑定并在失效时自动触发重注册、重连秒替半开旧连接、非阻塞转发避免误杀心跳、支持多端并存不互踢），桌面桥接假死或超时时自动摘除并降级至本机服务秒开历史且补齐首帧超时保护，同时在对话列表订阅期间主动重连桥接并监听本地变更，实现 Codex Desktop / CLI 与 Agents Anywhere 间新开、改名与归档对话的双向实时同步。（[#1398](https://github.com/anywhere-labs/Agents-Anywhere/pull/1398)）

### Web 与 Desktop 界面

- 修复刷新列表时新建的对话或较早的对话可能消失、已删除的对话重新出现、运行中的对话显示为空闲的问题。（[#1464](https://github.com/anywhere-labs/Agents-Anywhere/pull/1464)）
- 大幅提升桌面端与网页端冷启动、侧边栏动画及多设备场景下的界面流畅度：合并启动期会话更新并避免重复写入本机离线缓存，改为按设备独立启停监听（单台设备离线或切换连接线路不再打断其他设备），减少侧边栏与右侧详情栏不必要的整树重绘。（[#1365](https://github.com/anywhere-labs/Agents-Anywhere/pull/1365)、[#1366](https://github.com/anywhere-labs/Agents-Anywhere/pull/1366)、[#1368](https://github.com/anywhere-labs/Agents-Anywhere/pull/1368)、[#1402](https://github.com/anywhere-labs/Agents-Anywhere/pull/1402)）
- 下线旧版实验性内置「Orches 聊天助手」界面，多 Agent 编排统一通过 `orches` 命令行、MCP 与官方 Agent Skill 完成，同时完整保留「模型网关」、Tokens Anywhere 账号连接与云端同步密码能力。（[#1367](https://github.com/anywhere-labs/Agents-Anywhere/pull/1367)）

### iOS

- 修复手机端在「模型网关」或设备 Agent 登录弹窗中连接 Tokens Anywhere 时必然报错的问题：改由服务端代为发起设备授权码流程并通过系统内置浏览器打开授权页，支持一键复制验证码、返回应用自动完成连接，并将充值与外部授权链接统一交由系统浏览器打开。（[#1319](https://github.com/anywhere-labs/Agents-Anywhere/pull/1319)）
- 补齐端到端加密设备的公钥一致性校验并修正局域网连接下的误判降级提示；在关闭或切换内嵌面板页面时立即取消在途请求，避免旧页面请求持续占用连接或晚到干扰新页面。（[#1383](https://github.com/anywhere-labs/Agents-Anywhere/pull/1383)、[#1394](https://github.com/anywhere-labs/Agents-Anywhere/pull/1394)）

### Android

- 修复手机端在「模型网关」或设备 Agent 登录弹窗中连接 Tokens Anywhere 时必然报错的问题：改由服务端代为发起设备授权码流程并通过 Chrome Custom Tabs 打开授权页，支持一键复制验证码、返回应用自动完成连接，并将充值与外部授权链接统一交由系统浏览器打开。（[#1319](https://github.com/anywhere-labs/Agents-Anywhere/pull/1319)）
- 在关闭或切换内嵌面板页面时立即取消在途请求，避免旧页面请求持续占用连接或晚到干扰新页面。（[#1378](https://github.com/anywhere-labs/Agents-Anywhere/pull/1378)）

### 鸿蒙

- 修复鸿蒙客户端对话正文一直停在「加载中」、点击侧栏会话无法进入正文、按系统返回键直接退出应用的问题，现对话可正常加载、进入会话后返回键逐级返回。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端侧栏、会话标题、新建对话与设备设置/配对页现正确显示设备名称（不再显示设备 ID）；设置里「账号与云端」各项点击可跳转到模型网关、云盘与同步加密页面；同时修复首页输入框左侧「+」点击无反应、弹出输入法后点击「+」时界面闪动，打开 Agent 设置页时顶部标题被遮挡，以及模拟器上开启自研液态玻璃导致闪退的问题。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端登录流程改为在应用内浏览器完成授权与设备码确认，不再跳转到系统浏览器。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端会话页底部留白与 iOS、Android 对齐，最后一条消息与输入框的间距一致；关闭自研液态玻璃时顶部标题栏也会模糊遮住正文，不再透出文字。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端重新打开看过的会话时会先立即显示上次的内容，再在后台刷新，不会再每次都停在「加载中」等待连接返回。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端新增对话通知：应用退到后台时，对话回复完成、运行出错或等待你审批都会收到系统提醒，点按可直接打开对应对话；端到端加密设备只提示有新动态，不显示会话内容。可在「设置 › 通知」开启。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）
- 鸿蒙客户端现在打开侧栏或应用回到前台时会自动刷新设备和会话，在其它客户端新建的会话与项目也会及时出现；同时修复 Windows 路径的项目名被截断成「C:...」、无法区分不同项目的问题。（[#1294](https://github.com/anywhere-labs/Agents-Anywhere/pull/1294)）

## 3.0.1（2026-12-22）

### 升级须知

- 退出登录解绑浏览器云推送与服务端排队推送发前校验需要 Server v3 执行 `v3_15` 数据库迁移（仅在客户端表新增可空列，不改写已有数据，兼容旧版客户端与设备端）。（[#1297](https://github.com/anywhere-labs/Agents-Anywhere/pull/1297)）

### 会话创建与消息交付

- 升级控制面与内置 `aa-router` 镜像至 `meshcall v0.5.3`：建立设备连接隧道时改为由 Router 原生按 O(1) 交集计算可用服务与协作者方法权限，彻底移除建连前全量拉取注册表的开销，并同步为共享设备在线连接统计启用 Router 侧按设备过滤查询，显著降低高并发下的连接延迟与 Router 锁竞争（兼容滚动升级期间的旧版 Router 自动回退）。（[#1306](https://github.com/anywhere-labs/Agents-Anywhere/pull/1306)）
- 大幅优化 Antigravity 实验性原生模式的长对话打开速度、多会话并发流畅度与历史翻页体验：移除本地数据库直读并全面改用官方接口与分页状态订阅，数万步超长对话首屏仅按需加载最近轮次并在向上滚动时惰性翻页（不影响实时消息流与审批），缓存模型/权限策略/命令目录与已知模式并解除跨会话全局串行阻塞与临时媒体无限累积，同时补齐图片、文件引用、提问结果、系统提示、命令状态与累计文件变更展示，并将桌面端辅助插件升级至 `0.1.7`（在「设备设置 › Agent › Antigravity」可一键更新，兼容旧版插件自动降级）。（[#1303](https://github.com/anywhere-labs/Agents-Anywhere/pull/1303)、[#1304](https://github.com/anywhere-labs/Agents-Anywhere/pull/1304)）
- 修复创建新对话已成功但首条消息发送失败时，使用同一请求重试会重复建出第二个对话的问题；同步优化 WorkBuddy 超长历史对话的轮询开销并在无人查看且空闲时自动裁剪重缓存。（[#1299](https://github.com/anywhere-labs/Agents-Anywhere/pull/1299)）
- 修复 `orches` 命令行在多台设备存在相同原生会话编号时短编号可能跨设备错投到另一台电脑的问题，并修复本机多个 `orches` 进程并发执行时分配重复或丢失短编号的问题（存在跨设备歧义时现会明确提示指定设备）。（[#1298](https://github.com/anywhere-labs/Agents-Anywhere/pull/1298)）
- 修复云盘文件上传确认期间移动或重命名所在文件夹时可能误覆盖旧路径下同名文件的问题，并修复上传额度预留临近过期时与完成确认或过期清理并发竞争导致超额或误删已完成文件的问题。（[#1296](https://github.com/anywhere-labs/Agents-Anywhere/pull/1296)）
- 修复鸿蒙客户端新建对话、发送消息、首次加载对话快照与响应审批时与设备端协议不一致导致报错或重复建会话的问题，并修复解除设备配对或退出账号期间在途连接完成后仍回填连接池的问题。（[#1301](https://github.com/anywhere-labs/Agents-Anywhere/pull/1301)）

### Codex 与 Claude

- 修复打开超长或大体积分页 Codex 对话（`historyMode: "paginated"`）时持续转圈卡死并超时的问题：首屏改用按需分页加载最新轮次并在向上翻页时惰性拉取更早历史，控制单帧体积并移除全量历史隐式加载，同时为底层 Codex RPC 补齐请求超时、取消透传与损坏响应快速失败恢复（保持对旧版 Codex 的自动回退兼容）。（[#1289](https://github.com/anywhere-labs/Agents-Anywhere/pull/1289)）

### Web 与 Desktop 界面

- 对话最后一轮已完成回复的底部操作栏（及右键菜单）新增「导出上下文」快捷按钮，点击即可直接进入导出上下文交互，无需再到顶栏菜单里寻找。（[#1305](https://github.com/anywhere-labs/Agents-Anywhere/pull/1305)）
- 修复网页端退出当前账号或全部登出后仍可能继续收到旧账号云端通知的问题：退出时自动解绑当前账号的浏览器推送并在展示通知前核验当前有效账号（不影响同浏览器中其他已登录账号），同时服务端云端推送队列在发出与每次重试前复核目标客户端与远程启动令牌归属，自动丢弃已注销或过期任务。（[#1297](https://github.com/anywhere-labs/Agents-Anywhere/pull/1297)）
- 修复设备连接临近续期并丢包时写操作（如新建终端）可能被自动重放两次的问题，修复同一设备不同对话出现相同提问编号时通知互相吞掉的问题，并修复手机扫码登录切换账号或刷新二维码后旧确认结果延迟返回误覆盖新二维码状态的问题。（[#1299](https://github.com/anywhere-labs/Agents-Anywhere/pull/1299)）
- 优化「手机扫码登录」与「在手机上使用」页面提示并完善双语帮助文档：登录弹窗现明确标注需使用 3.0.0 及以上版本手机 App 扫码，并在二维码下方以朴实提示卡片说明旧版（v2）扫码常见报错与直达帮助中心的「查看详细排查说明」入口；点击「下载最新版（3.0.0+）」会以叠层二级弹窗展示官网下载二维码并醒目标注「请使用手机系统相机扫码」，点击「我已下载」即可直接回到登录二维码继续登录；同步在应用内帮助中心（`/help/mobile`）与安装/升级文档补充深浅色实机配图、TestFlight 安装说明及完整的扫码与 v2 升级排查问答。（[#1292](https://github.com/anywhere-labs/Agents-Anywhere/pull/1292)、[#1293](https://github.com/anywhere-labs/Agents-Anywhere/pull/1293)）

### iOS

- 对话最后一轮已完成回复的底部操作栏新增「导出上下文」快捷按钮，点按即可直接打开原生导出上下文面板。（[#1305](https://github.com/anywhere-labs/Agents-Anywhere/pull/1305)）
- 修复关闭灵动岛远程启动或退出账号时，在途的旧注册请求晚于注销完成返回导致远端配置被重新写回的问题。（[#1300](https://github.com/anywhere-labs/Agents-Anywhere/pull/1300)）
- 移动端设备页项目操作现与侧边栏及桌面端统一为仅保留「隐藏项目」（带撤销提示，可在「设备设置 › 已隐藏」找回），移除残留的「归档项目」「移除项目」及「已归档项目」分组，并过滤已隐藏项目下的未置顶对话同时保留置顶对话可见。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 「设备设置」首页及「通用」页新增「在此设备上登出」入口，支持远程吊销其他工作电脑的云端凭据并使其回到离线模式（离线或未配对状态下也可直接操作）。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 修复平板及宽屏分栏侧边栏中「Orches」图标显示异常的问题：改用原生模板矢量图资源并复用统一的侧栏菜单行渲染，完整适配原生液态玻璃侧边栏的前景着色与深浅色对比。（[#1288](https://github.com/anywhere-labs/Agents-Anywhere/pull/1288)）

### Android

- 对话最后一轮已完成回复的底部操作栏新增「导出上下文」快捷按钮，点按即可直接打开原生导出上下文面板。（[#1305](https://github.com/anywhere-labs/Agents-Anywhere/pull/1305)）
- 修复重命名或置顶对话请求延迟返回时，可能误改到另一台设备上的同名对话或覆盖较新状态的问题。（[#1300](https://github.com/anywhere-labs/Agents-Anywhere/pull/1300)）
- 移动端设备页项目操作现与侧边栏及桌面端统一为仅保留「隐藏项目」（带撤销提示，可在「设备设置 › 已隐藏」找回），移除残留的「归档项目」「移除项目」及「已归档项目」分组，并过滤已隐藏项目下的未置顶对话同时保留置顶对话可见。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 「设备设置」首页及「通用」页新增「在此设备上登出」入口，支持远程吊销其他工作电脑的云端凭据并使其回到离线模式（离线或未配对状态下也可直接操作）。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 优化系统返回键交互：在侧边栏未展开时按返回键先展开侧边栏；侧边栏已展开时再按返回键收起侧边栏并提示「再按一次返回退出应用」，2 秒内再次返回即可退出（弹窗、菜单、二级侧栏与页内返回保持优先响应，且悬浮提示条不再中断退出计时或暂停页面转圈）。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 优化页面与弹窗滑入动画流畅度：重写弹窗二级页横向导航为纯 GPU 位移与轻量暗层并增加离屏首帧预热，为底部弹窗与侧边栏程序化开关补充首帧预热并暂停滑行期间内部转圈，同时将按需创建的辅助 WebView 延后至滑入动画落定后挂载，消除滑入首帧卡顿与跳帧。（[#1286](https://github.com/anywhere-labs/Agents-Anywhere/pull/1286)）
- 升级小控件液态玻璃为双尺度非线性文字柔化光学管线，新增全屏「设置 › 通用 › 液态玻璃」实时调节展示台与「更多选项」页、首次启动新手指引流程（支持在登录页重看），以及不干扰外层手势的独立橡胶带回弹效果。（[#1287](https://github.com/anywhere-labs/Agents-Anywhere/pull/1287)）

## 3.0.0（2026-12-20）

### 升级须知

- 用户体验改进计划（匿名统计）与管理后台「产品体验洞察」需要 Server v3 执行 `v3_14` 数据库迁移（仅新增 `telemetry_daily_buckets` 汇总表，不改写已有数据，兼容旧版客户端与设备端）。（[#1276](https://github.com/anywhere-labs/Agents-Anywhere/pull/1276)）
- 跨设备同步通知分类与提示音偏好（等待审批、Agent 提问、回复完成、运行出错与提示音）需要 Server v3 执行 `v3_13` 数据库迁移（仅在用户表新增默认开启列，不改写已有数据，兼容旧版客户端与设备端）。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 控制面安全默认值全面收紧为启动即失败 / 默认拒绝：生产启动必须显式设置不少于 16 位且非占位符的 `AA_CONTROL_SECRET`；`AA_CONTROL_CORS_ORIGINS` 默认仅允许配置的 `AA_CONTROL_WEB_ORIGIN` / `AA_CONTROL_PUBLIC_ORIGIN` 且不再接受 `"*"`（仅本机回环开发可通过 `AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1` 放行）；启用 Caddy 按需签发证书（`on_demand_tls`）的端口预览部署必须配置非空的 `AA_PREVIEW_TLS_ASK_SECRET` 并在 `Caddyfile` 透传 `?secret={$AA_PREVIEW_TLS_ASK_SECRET}`，未配置时 `/internal/previews/tls-ask` 直接拒绝访问（使用通配符证书方案 `Caddyfile.preview-wildcard` 不受影响）。
- 云盘可撤销短下载链接需要 Server v3 执行 `v3_11` 数据库迁移（仅新增 `drive_share_links` 表，不改写已有数据，兼容旧版客户端），并需在自托管反向代理（如 `docker/v3/Caddyfile`）将 `/d/*` 转发至控制面以启用根路径短链。
- 共享与协作通知偏好同步需要 Server v3 执行 `v3_10` 数据库迁移（仅在 `users` 表新增默认值为关闭的 `notify_shared_activity` 列，不改写已有数据，兼容旧版客户端与 Connector）。
- 设备共享（分享设备）需要 Server v3 执行 `v3_9` 数据库迁移（新增 `device_shares` 与 `device_share_invites` 表，不改写已有数据）。（[#1063](https://github.com/anywhere-labs/Agents-Anywhere/pull/1063)）
- v3 服务端推送渠道升级：移除 Google FCM，接入极光推送（JPush REST API v3，支持 Android 与 iOS 双端 `registration_id` 及厂商通道透传），同时保留 iOS 直连苹果 APNs 作为可选项（可通过 `AA_IOS_PUSH_PROVIDER` 切换），并新增原生移动端 HTTP Token 注册/注销接口 `PUT/DELETE /push/token`。
- 统一模型凭据与多协议分发同步需要 Server v3 执行 `v3_7` 与 `v3_8` 数据库迁移（新增 `user_model_providers` 表及多协议端点、结构化模型目录与 Tokens 模型覆盖列，不改写已有数据）。
- 公告跨设备已读同步需要 Server v3 执行 `v3_6` 数据库迁移（仅在 `users` 表新增可空 `announcement_read_at` 列，不改写已有数据）。
- v3 设备标识色持久化与跨端同步需要 Server v3 执行 `v3_5` 数据库迁移（仅在 `devices` 表新增可空 `color` 列，不改写已有数据）。
- 启用 v3 端口预览（`--profile previews`）的自托管部署必须配置非空的 `AA_PREVIEW_FRP_PLUGIN_SECRET`，否则预览内部校验接口会默认拒绝访问；反向代理信任地址改为通过 `AA_CONTROL_FORWARDED_ALLOW_IPS` 配置（默认仅信任内网与本机回环段）。
- v3 控制面权益持久化需要 Server v3 执行 `v3_4` 数据库迁移（仅在 `users` 表新增可空列，不改写已有数据）。
- 运行中排队消息需要 Server 执行 `v2_56` 数据库迁移（只新增两张表，不改写已有数据）；排队在 Web、Desktop、Android 和 iOS 上可用，旧版客户端的行为不变。（[#658](https://github.com/anywhere-labs/Agents-Anywhere/pull/658)、[#659](https://github.com/anywhere-labs/Agents-Anywhere/pull/659)）

### 会话创建与消息交付
- 升级内置 Antigravity 原生模式、Codex 独立桌面后台服务与思考强度排序：在「设备设置 › Agent › Antigravity」可按需启用实验性原生模式并一键安装/更新桌面端插件（`0.1.6`，默认仍保持 ACP），大幅加快长会话加载（4–15 倍）并恢复跨进程超长对话历史避免误显示空白；Codex 桌面集成（默认关闭）改为独立常驻后台服务（支持一键安装/更新/启动/卸载并自动保留和还原 `~/.codex/config.toml` 备份），界面开关仅控制业务附着，切换开关或重启应用不再干扰后台服务；全端（含 WorkBuddy 与全部原生/ACP 适配器）思考强度选项现统一按从弱到强单调排序。（[5f133f9](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/5f133f9)）
- 修复设备端内置 Agent 来源识别、更新结果复核、Antigravity 安全替换与受管 npm 并发安装问题：统一识别应用内置、受管安装、真实 Homebrew Cask/Cellar、pnpm/bun/yarn 与外部 npm 来源（Homebrew Node 下的 npm 安装不再误走 `brew upgrade`，缺少原包管理器时不再静默改用系统 npm 装出第二份）；更新后按真实版本与可执行状态严格区分更新成功、已是最新、未生效、待确认与失败，并复核 Agent 重启真实状态；Antigravity 原位更新前校验二进制头并在替换验证通过前保留备份、异常时自动恢复原文件与运行态；同步修复 `anywhere-cli orches` 参数校验前置、更新检查并发 fingerprint 串用、安装超时强杀定时器失效、多 Agent 并发受管 npm 目录竞争、首装包完整性校验、Windows `%` 路径转义、端口预览关闭竞态以及 WorkBuddy 自定义路径透传与冷启动去重。（[#1254](https://github.com/anywhere-labs/Agents-Anywhere/pull/1254)）
- 修复服务端云盘并发上传预留可能突破账号容量配额的问题（现按账号在单事务内原子校验并预留额度，预签发失败自动回滚）、修复 `orches` CLI 传入非法参数（如 `--wait --timeout 0`）时仍先发送消息或新建对话再报错的问题，以及修复鸿蒙客户端移除最后一台设备后仍残留旧会话或空白设备卡片的问题。（[#1252](https://github.com/anywhere-labs/Agents-Anywhere/pull/1252)）
- 同步最新内置 AAP 协议与全部内置 Agent 适配器：修复 Codex 对话已停止后再次发送仍报 `Cannot steer: no active turn to steer`、模型列表分页截断、历史会话恢复误提权以及新建默认模型与思考强度不准的问题；修复 Claude Code 0 轮回退误先改写磁盘文件再报错及忽略本机/项目默认配置的问题；修复 Pi 0 轮回退或空闲重建后丢失所选模型与思考强度及统计残留问题；修复 ACP 适配器打开历史会话污染新建默认值、重复/禁用项触发报错及旧式模式/模型变更通知被丢弃的问题（Antigravity 默认保持 ACP 连接、Codex 默认保持托管后台不启用实验性桌面交接）。（[#1249](https://github.com/anywhere-labs/Agents-Anywhere/pull/1249)）
- 修复全端（Web、Desktop、iOS、Android 与 Connector）新建对话与回退（Rewind）后的参数状态错乱问题：移除设备端与客户端本地缓存的旧版选择器配置（改由各 Agent 适配器直接提供真实最新目录与默认值、仅在设备端统一记忆非权限类偏好并支持多协议模型网关前缀），不再因本地粘滞记忆把历史权限模式或旧模型错误带入新建对话；修复 Web 回退历史较早轮次或当前分页窗口首轮时误将整段对话清空到 0 轮、移动端回退 0 轮后旧消息残留、快速切换会话或连续调整选项导致参数跨会话串写或界面弹跳，以及权限提示色/图标失真、思考强度滑条误显与只读会话选项未禁用的问题。（[#1246](https://github.com/anywhere-labs/Agents-Anywhere/pull/1246)）
- 支持 AI 在对话回复与文档预览中引用可点击的应用内导航链接（规范 `aa://` 协议及白名单应用内路由），覆盖会话（`aa://sessions/<device>/<session>`）、设备与指定标签页（`aa://devices/<device>?tab=...`）、新建对话预填、云盘、Orches、设置分区与帮助中心；点击后在 Web、Desktop、iOS 与 Android 全端直达目标页面（自动收起浮层或侧栏面板、在 Web/Desktop 原地打开设置弹窗，且严格拦截越权路径与路径穿越、不影响本地文件与 `drive:/` 链接）。（[#1239](https://github.com/anywhere-labs/Agents-Anywhere/pull/1239)）
- 升级官方 `agents-anywhere` Agent Skill 与 `orches` CLI 输出：重写中英双语意图导向触发描述与防绕过规则（用户要求调用/审阅/衔接其他编码 Agent 或对话时稳定通过 `orches` 编排而非直接调用裸 CLI），在 `orches` 命令输出中自动附带可直接引用的 `Link: aa://...`，并将 Skill 自动同步范围扩展至全部 13 类主流 Agent 技能目录（新增 Gemini/Antigravity、Qwen Code、WorkBuddy、CodeBuddy、Pi、Oh My Pi、Kimi Code 与 Copilot CLI）。（[#1239](https://github.com/anywhere-labs/Agents-Anywhere/pull/1239)）
- 「Orches」页面现已在 iOS 与 Android 原生侧边栏上线（云端登录与局域网模式下均可用），并在 Web、Desktop、iOS 与 Android 全端支持为名下在线工作电脑远程一键安装、更新、重新同步或卸载 `orches` / `anywhere-cli` 命令行工具与官方 Agent Skill（仅限设备所有者操作，自动跳过共享设备、尊重系统已安装命令、清晰提示旧版设备升级，端到端加密设备仅在配对后可管理且保持云端隔离）。（[#1236](https://github.com/anywhere-labs/Agents-Anywhere/pull/1236)、[#1251](https://github.com/anywhere-labs/Agents-Anywhere/pull/1251)）
- 修复通过任意入口（侧边栏新建项目、新建对话、分叉对话、切换模型供应方续聊、Orches/MCP 或本机 CLI 首次打开新目录）创建的新对话与新项目在手动排序、跨设备自定义排序或取消归档恢复时沉到底部的问题：全端（Connector、Web、Desktop、iOS 与 Android）现统一将新建/恢复的项目与对话优先置顶，启动时自动修复历史沉底项目排序键，并统一多端置顶排序与运行中项目的最新活跃破平规则。（[#1235](https://github.com/anywhere-labs/Agents-Anywhere/pull/1235)）
- 升级服务端推送队列与设备端待办进度推送以配合 iOS 灵动岛自动展开并大幅降低后台更新延迟：服务端推送工作线程改为 Redis 阻塞拉取消除最高 2 秒的空闲轮询延迟，设备端待办进度上报节流从 2.5 秒缩短至 1 秒；服务端同步支持按客户端偏好在「等待确认」「回复完成」「执行出错」时触发灵动岛自动展开（完成与出错采用先展开、5 秒后按版本号校验安全收尾的两步推送，且自动跳过已由灵动岛覆盖的同一台 iPhone 重复普通通知横幅，其余设备照常提醒），并支持在开启「进度更新时展开灵动岛」时按 5 秒冷却附带无声展开提示（端到端加密设备严格保持无明文红线且兼容旧版 iOS）。（[#1230](https://github.com/anywhere-labs/Agents-Anywhere/pull/1230)）
- 重做全端（Web、Desktop、iOS 与 Android）的「导出对话上下文」功能并迁移至设备端自动生成：打开弹窗即在设备端自动加载完整对话历史并智能生成最多 8 档最近轮数刻度（默认落在约 50% 中间档位，不再需要手动点击「加载全部历史」），主界面采用单右侧推子胶囊滑条配合精简实时统计，默认仅导出对话正文、修改文件列表（不含 Diff）与工具运行次数摘要，将思考过程、任务计划与工具详情程度等细项收进「高级筛选」二级弹窗/子页；连接尚未支持该能力的旧版设备端时会清晰提示升级。（[#1222](https://github.com/anywhere-labs/Agents-Anywhere/pull/1222)）
- 修复 `docker/v3` 反向代理（Caddy）对 `/api/control/*` 下长连接 SSE 事件流默认启用 `zstd` 压缩导致每条长连接常驻 ~3–4 MiB 内存、并发用户增多时 Caddy 内存暴涨的问题：现仅对普通 JSON/文本响应启用压缩并跳过 `text/event-stream` 与 `/mcp` 流式路径。（[#1216](https://github.com/anywhere-labs/Agents-Anywhere/pull/1216)）
- 按 OAuth 2.1 / RFC 8252 规范严格校验 MCP OAuth 回调地址协议与格式：服务端客户端注册、授权与换码流程及网页端授权确认页现仅接受 HTTPS、本机回环 HTTP（`localhost` / `127.0.0.1` / `[::1]`）及受支持的原生客户端自定义协议回调地址。（[#1212](https://github.com/anywhere-labs/Agents-Anywhere/pull/1212)）
- 控制面支持可选的离线 Ed25519 无状态 JWT 签发模式（通过 `AA_CONTROL_ROUTER_JWT_PRIVATE_KEY` 等环境变量启用，同步将 `docker/v3` 内置 `aa-router` 升级至 `meshcall-router v0.5.2`）：签发设备与客户端路由令牌零 RPC、零 Router 令牌槽位占用、抗 Router 重启，删除设备时通过 `revoke_principal` 立即踢断并拦截已吊销令牌，未配置私钥时自动沿用续期复用模式并保持全端客户端零改动兼容。（[#1208](https://github.com/anywhere-labs/Agents-Anywhere/pull/1208)）
- 修复控制面重复签发而不复用 Router 临时令牌导致在线设备或客户端频繁重连时触发路由令牌容量上限的问题：同一设备与客户端现通过续期复用令牌并在删除设备时立即吊销，默认令牌有效期调整为 30 分钟，同时将 `docker/v3` 默认 `MESHCALL_ROUTER_MAX_TOKENS` 提升至 `262144`。（[#1206](https://github.com/anywhere-labs/Agents-Anywhere/pull/1206)）
- 修复重新启用 Agent、刷新外部新建对话或切换配置后，对话在手动排序模式下全部沉到每个项目最底部的问题：新发现与重新发现的对话现按最后活跃时间插入对应的位置，并在升级后自动修复历史上已沉底的排序记录而不影响已有置顶与手动顺序。（[#1205](https://github.com/anywhere-labs/Agents-Anywhere/pull/1205)）
- 全面修复 Windows 与多款内置 Agent 的安装、探测、登录态与模型网关兼容问题：受管 npm 一键安装与更新现始终使用内置可控 Node 与隔离 npm 运行时（不再依赖系统 Node / npm，同时修复 Windows 包装脚本误判导致安装假成功找不到程序的问题）；补齐 Goose 的 Windows 一键安装与更新、Amp 的 npm 安装与 Cursor CLI 版本检测及原生更新；限制并发版本探测并放宽 Windows 探测超时，检查更新缺少版本时按需补测；修复 Qoder 在 Windows 下重启冷启动水合与分叉失败、CodeBuddy 重启历史为空及未登录静默空回复、Qwen Code 不可用工作流切换与 Pi 小会话压缩报 500 错误；修复 Kimi Code 模型网关默认配置路径、MiniMax Code 恢复误判以及本机地址（如 `127.0.0.1`）模型网关配置误标为外部代理导致 Codex / OpenCode 误报未登录的问题，并修正 MiniMax、CodeBuddy 与 DSH 的登录状态检测。（[#1195](https://github.com/anywhere-labs/Agents-Anywhere/pull/1195)）
- 修复 CodeBuddy 等 ACP v1 Agent 切换模型时因配置项缺少 `type` 字段报 `-32602` 错误的问题，并补齐 ACP v1 的 `fs/read_text_file` 反向文件读取能力，修复挂附件时 Agent 无法读取本地文件的问题。（[#1176](https://github.com/anywhere-labs/Agents-Anywhere/pull/1176)）
- 修复 Windows 上扫描 Agent 版本时对 Electron / 桌面 GUI 类 `.exe`（如 `DSH NEXT.exe`）执行 `--version` 触发单实例激活、把最小化窗口拉回前台抢焦点的问题：探测前解析 PE 子系统头，对 Windows GUI 可执行文件自动跳过 `--version` 启动探测。
- 优化 WorkBuddy 接入与 Windows Agent 一键更新稳定性：在 macOS / Windows 启用或连接已安装但未启动的 WorkBuddy 时，自动在后台拉起 WorkBuddy 桌面端并等待就绪（无界面环境自动安全跳过，无需先手动打开）；加固 Windows 下 Agent 一键更新与版本检测——PowerShell 更新前自动刷新系统与用户 `PATH` 并补齐目标程序所在目录（新装 Node.js 后无需重启桌面端即可更新），解包 `.cmd` 版本检测命令避免 `spawn EINVAL`，并修正自定义目录下 `claude.cmd`/`pi.cmd` 的 npm 来源识别避免误走原生自更新。
- 修复拒绝 Claude Code 工具审批后会话底部弹出原始 `[ede_diagnostic]` 红色报错气泡的问题（现正常标记为「已停止」），同时修复审批卡片中输入拒绝反馈文本时可能被丢弃的问题，修复 Windows 上 npm 安装的 Pi（`pi.cmd`）因版本探测未解包触发 `spawn EINVAL` 导致连接失败的问题，并将 Android 审批卡片反馈输入栏统一为与 iOS 一致的单行胶囊输入配圆形发送按钮及中文文案。（[#1133](https://github.com/anywhere-labs/Agents-Anywhere/pull/1133)）
- 在 Web、Desktop、iOS 与 Android 的「选择目录」弹窗中新增「新建文件夹」入口，支持在设备当前浏览目录下直接创建并进入新子文件夹，并兼容旧版 Connector 优雅提示升级。（[#1132](https://github.com/anywhere-labs/Agents-Anywhere/pull/1132)）
- 内置支持 Oh My Pi（`omp`）：自动探测本机安装路径（含 `~/.local/bin/omp`、`$PI_INSTALL_DIR/omp`、`~/.bun/bin/omp`、Homebrew 及 Windows 预编译二进制路径），支持官方免 Bun 脚本、Homebrew 与 npm 一键安装、版本检查（`omp update --check`）与一键更新（`omp update`），通过原生 ACP（`omp acp`）驱动会话、模型与思考强度切换及计划模式；接入双路径鉴权检测（`~/.omp/agent/agent.db` 凭据库、`models.yml` 与环境变量）与 `omp login` 终端登录，新增 `~/.omp/agent/models.yml` 与 `config.yml` 原生多协议模型网关直写与无损恢复驱动（支持 `anywhere-cli config` 全套命令），并同步补齐 Web、iOS 与 Android 的 Oh My Pi 品牌图标、默认临时目录及帮助中心说明。（[#1131](https://github.com/anywhere-labs/Agents-Anywhere/pull/1131)）
- 修复 Windows 桌面版启动或扫描 Codex 等 npm 封装 Agent 时频繁弹出黑色命令行窗口的问题：自动解包多层 `.cmd` 包装并将 Codex、GitHub Copilot 等自带原生程序的封装直接指向底层 `.exe`，为其余 Node.js 封装 Agent 注入隐藏窗口保护，同时优化受管 npm 工具包装优先使用系统 `node.exe` 并为 PowerShell 安装命令启用隐藏窗口模式。（[#1119](https://github.com/anywhere-labs/Agents-Anywhere/pull/1119)）
- 优化安装 Agent 体验并改进首次引导「显示更多 Agent」流程：一键安装现实时显示分阶段进度条、百分比或已用时与可展开日志，并在进度区明确提示「安装会在设备后台继续进行，关闭此窗口不会中断」（关闭弹窗、切换页面或刷新后后台安装仍会继续完成并同步状态）；首次引导中的入口现更名为「显示更多 Agent」并改为二级弹窗展示，关闭后直接回到引导页继续后续步骤，不再跳过登录与设备设置。（[#1119](https://github.com/anywhere-labs/Agents-Anywhere/pull/1119)、[#1136](https://github.com/anywhere-labs/Agents-Anywhere/pull/1136)）
- 已发送与排队中的 `@` 资源引用消息现在在对话气泡、排队条与新建会话预览标题中以与输入框一致的内联引用胶囊展示（完整还原 Agent / 文件夹 / 文件 / 加密锁图标与设备标识色），支持点击会话、设备或本机文件胶囊直接跳转或打开右侧预览，复制消息仅复制干净的 `@名称` 文本，编辑排队消息或回溯重写可完整还原可编辑的 `@` 引用胶囊（仅适用于新发出的引用消息，历史旧格式消息保持原样），同时优化引用提示词以引导 Agent 使用 `orches` 标准输入发送多行文本并复用幂等键防重。（[#1124](https://github.com/anywhere-labs/Agents-Anywhere/pull/1124)）
- 增强 `orches` CLI（原生 Go 版与 `anywhere-cli orches`）的防重复投递与低冗余会话寻址体验：`sessions send` 与 `sessions create` 默认自动生成并输出幂等键（支持 `--client-msg-id` / `--idempotency-key`），云端与本机 MCP 均按 15 分钟 TTL 自动去重避免弱网或中断重试造成重复发消息或重复建会话；新增稳定短句柄（`s1` / `s2`）、最近列表序号（`1` / `2`）、隐式「上一次会话」默认目标、8 位 ID 前缀与标题寻址，并大幅精简默认自然语言输出（`--json` 仍保留全量 ID）；所有写操作遇到歧义前缀或重名标题时拒绝执行并列出候选，同时始终完整回显解析到的设备名、会话标题、短句柄与短 ID；帮助文档与 Agent Skill 同步突出 `--stdin` / `-` heredoc 与 `--prompt-file` 多行安全发送用法。（[#1123](https://github.com/anywhere-labs/Agents-Anywhere/pull/1123)）
- 全面升级 Pi 为第一方原生深度适配（不再依赖 `npx` 与外部 ACP 桥接包）：直接零进程读取并索引本机 Pi 会话与完整树形历史，按会话按需拉起隔离的 `pi --mode rpc` 工作进程并支持空闲回收与多会话并发；内置权限审批与计划模式（支持完全访问、询问写入、全部询问、计划模式、只读模式实时切换及计划审阅卡片）、Pi 项目信任交互确认与持久化管理、原生会话改名/分叉与无损树形回溯、实时上下文压缩进度卡片与自动重试提示、`!` / `!!` 快捷终端命令、`/compact` / `/stats` / `/export` / `/reload` 快捷指令、文件编辑 Diff 展示、完整 `off` 至 `max`（含 `xhigh` / `max`）思考强度配置、Pi 扩展事件桥接，以及更准确的 `auth.json` OAuth 过期 / `models.json` / 订阅环境变量登录检测与原生 `pi update --self` 一键更新。（[#1115](https://github.com/anywhere-labs/Agents-Anywhere/pull/1115)）
- 重构「模型网关」为自研原生直连配置引擎并推出统一命令行工具 `anywhere-cli`：彻底移除第三方本地代理守护进程与端口依赖，直接按原生协议将筛选后的干净模型、显示名与推理强度原子写入 12 款内置 Agent（Claude Code、Codex、Gemini CLI、Antigravity、Pi、OpenCode、Kilo Code、Kimi Code、Qwen Code、Goose、MiniMax Code、GitHub Copilot）真实配置文件，退出 Agents Anywhere 后在外部终端照常直连可用，同时对 7 款自有账号工具（DeepSeek Harness、Cursor、WorkBuddy、CodeBuddy、Qoder、Amp、Auggie）提供只读状态诊断；首次接管前自动保存不可覆盖的原始备份（随时可一键无损恢复），自动检测并支持一键清理残留的本机本地代理地址（`127.0.0.1` / `localhost`）；Tokens Anywhere 卡片展示实时可用余额与「充值」快捷入口，跨设备 × 多 Agent 应用矩阵与单 Agent「模型」页默认保护已有官方登录并支持按模型厂商 / 单模型精细筛选与旗舰模型推荐（自动兼容 `v3.0.0-beta.7` 旧端）；原 `aa-connector` 命令行与 npm 包统一收口更名为 `anywhere-cli`（随包提供 `anywhere-cli` 与 `orches` 命令，新增在线/离线双模式 `anywhere-cli config status|apply|set|diff|restore` 与 `anywhere-cli profile list|add|show|remove` 子命令），桌面端一键安装到 PATH 同步切换为 `anywhere-cli` 与 `orches` 并自动清理旧版 `aa-connector` 入口，帮助中心与设备接入指引已同步更新。（[#1112](https://github.com/anywhere-labs/Agents-Anywhere/pull/1112)）
- 云盘新增「复制下载链接」功能：可在文件列表菜单、右键菜单、文件详情页及预览窗口为非加密文件生成 12 位短码公开下载链接（形如 `https://<域名>/d/<短码>`），支持自选有效期（1 小时 / 24 小时 / 7 天 / 随文件过期）、查看实时下载次数、随时再次复制或一键撤销，打开短链无需登录即可直接触发下载，文件删除、到期或链接撤销后立即失效（端到端加密文件不允许生成公开下载链接）。（[#1106](https://github.com/anywhere-labs/Agents-Anywhere/pull/1106)）
- 全新系统 Setup 式首次启动引导：欢迎屏右侧展示 Mac 桌面工作台预览并在后台静默扫描本机 Agent，跳过或关闭时自动启用已装主力 Agent；本机 Agent 页采用无边框极简列表（Claude Code、Codex 内置零系统 Node 托管 npm 安装且自动测速择优国内镜像，DeepSeek Harness 直连下载并自动复检，Antigravity 官方脚本安装），支持实时分阶段安装进度条与后台不中断提示，点击「启用更多 Agent 与设置」直接在页内弹出完整 Agent 管理窗口（可开关、安装、更新或打开任意 Agent 设置与终端，关闭后继续完成引导而不跳过后续步骤）；账号页改为单按钮唤起标准登录弹窗，无论登录还是选择「暂不登录」都会连贯进入「设置此设备」（预填主机名与 16 色标识）再到达双语完成屏；未登录的桌面端侧边栏底部常驻「在手机上继续」向导入口，后续登录时连贯确认设备名称、保护级别并自动合并离线保存的模型凭据，紧接着展示手机扫码登录。（[#1105](https://github.com/anywhere-labs/Agents-Anywhere/pull/1105)、[#1136](https://github.com/anywhere-labs/Agents-Anywhere/pull/1136)）
- 升级设备 Agent 页面登录状态检测与两段式登录配置弹窗：修复 Claude Code 与 Codex 原先假报「已登录」的问题，综合校验模型凭据、原生配置文件、环境变量与官方 CLI 登录态，并在设备 Agent 页唯一展示「已登录」/「未登录 / 未配置模型」状态与「登录 / 配置」入口（新对话页保持纯净不再弹出登录干扰条）；两段式弹窗分别提供「命令行登录」与「模型凭据管理」（支持一键「使用 Tokens Anywhere 登录」或进入已解锁离线可用的「模型凭据」管理页），同时全部内置 npm Agent 统一接入内置运行时与国内镜像择优托管安装及一键更新。（[#1105](https://github.com/anywhere-labs/Agents-Anywhere/pull/1105)）
- 新对话页底部居中新增克制的单行「功能提示」（Hint）轻提示条：不挤压或顶动中央输入框，遇断连报错或移动端软键盘弹起时自动隐去，单条关闭后永久记忆并进入 24 小时冷却，渐进引导 `@` 跨对话引用、本地端口预览与快捷键、手机接续及 GitHub Star，可在「设置 › 通用」中随时开关「显示功能提示」。（[#1105](https://github.com/anywhere-labs/Agents-Anywhere/pull/1105)）
- 内置支持 CodeBuddy CLI：设备页可自动发现本机已安装的 `codebuddy` 与配套 `codebuddy-acp-server`（若缺少 `codebuddy-acp-server` 会提示并提供一键 npm `@tencent-ai/codebuddy-code` 安装），默认以 ACP v1 协议启动并支持模型、权限模式、思考强度与内置斜杠命令，提供环境变量与 ACP 登录状态检查、终端交互式登录、版本检测与一键更新，并同步补齐 Web、桌面端、iOS 与 Android 的 CodeBuddy 图标、默认临时目录及帮助中心说明。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 修复 DeepSeek Harness（DSH）会话打开右侧工作区「新标签页」时持续转圈并报错 `Unknown method aap.v1.Sessions.watch_slots` 的问题，新增对运行中后台命令日志任务的「停止」按钮（配合新版 DSH 插件同时支持按 DSH 语言显示权限与模式名称、在对话内直接定位子代理并实时查看/停止后台任务），并在设备端为所有 AAP / ACP Agent 的实时流式输出增加统一的合并与节流保护。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 修复 Pi、MiniMax Code 等 ACP Agent 历史对话在设备端重启后更新时间全部被覆写为重启时间（如统一显示「2 小时」）的问题，现有异常记录会在下次刷新时自动恢复为真实历史时间。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 修复 MiniMax Code 切换或更新模型凭据（如 Tokens Anywhere）后新建对话仍报错「managed OAuth bearer is not synced for provider "minimax"」的问题：切换或编辑当前模型凭据时自动清除旧模型记忆并重启运行中进程，自动忽略与当前托管凭据不匹配的旧官方模型记忆，并将已配置的托管凭据模型排在模型选择器最前。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 优化侧边栏「工作设备」与跨设备「项目」排序体验：「工作设备」默认按设备名自然字典序排列并支持拖拽与菜单手动调整顺序；多设备混排的「项目」列表现支持跨设备拖拽到任意项目上下方（包括拖过其他设备的展开项目）及菜单上移/下移，自定义顺序持久保存并在同设备内同步更新。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 修复移动端「同步加密 (PIN)」等设置页底部的「设备设置」提示卡片在窄屏下被右侧提示语挤成单字竖排的问题，统一将模型凭据应用弹窗离线设备说明、凭据危险操作区、云端同步横条、Agent 安装引导底部栏与 Orches 提示条在窄屏下改为上下堆叠展示，并修复 iOS 推入内嵌设置子页时首屏标题被顶部液态玻璃导航栏遮挡的问题。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 重构 Web 与桌面端顶栏渐变模糊为对标 iOS 27.2 柔和边缘的双尺度两层模糊与 S 型余弦遮罩：将原先 10 层串行模糊精简为 2 层（大幅降低滚动与渲染时的 GPU 合成开销），收紧顶栏雾区高度不再笼罩首行正文，浅色与深色主题下均保留柔和的色彩透射与自然呼吸感，并同步优化关闭「顶栏模糊效果」及底栏遮罩的 S 型过渡曲线与安全区适配。（[#1103](https://github.com/anywhere-labs/Agents-Anywhere/pull/1103)）
- 内置支持 Qoder CLI：设备页可自动发现本机已安装的 `qodercli` 或一键通过官方脚本 / npm 安装，支持账号登录状态查询、版本检测与一键更新，并同步补齐 Web、桌面端、iOS 与 Android 的 Qoder 图标、默认临时目录及帮助中心说明。（[#1100](https://github.com/anywhere-labs/Agents-Anywhere/pull/1100)）
- 改进 Antigravity 与 Claude Code 的上下文压缩进度展示：Claude Code 在压缩期间立即显示「正在压缩上下文」并在完成后原地过渡为含压缩前 token 数的摘要卡片；Antigravity 手动执行 `/compact` 时明确展示进行中、完成、失败或取消状态，自动压缩触发完成后在当前回合实时呈现带 token 变化与可展开摘要的压缩卡片，无需刷新重进对话。（[#1100](https://github.com/anywhere-labs/Agents-Anywhere/pull/1100)）
- 在「设备设置 › 分享 › 协作者」实时显示每位协作者当前是否连接到这台电脑（「已连接」绿点与活跃连接数 / 「未连接」灰点，标准保护与端到端加密设备均支持，面板打开时自动静默刷新）；并在「设置 › 通知 › 共享与协作」新增默认关闭的「接收共享与协作通知」开关（跨设备同步，关闭时静默协作者在你设备上触发的端侧提醒、云端推送与未读角标，同时静默他人共享给你的设备在本机产生的提醒与角标）；此外，手动点击停止/打断导致的对话或 Orches 回合结束不再弹出完成通知或标记未读。（[#1093](https://github.com/anywhere-labs/Agents-Anywhere/pull/1093)）
- 桌面端升级全链路体验与启动观感：更新弹窗与设备设置远程更新卡片改为以 Markdown 完整渲染 GitHub Releases 更新日志（修复原先直接显示原始 `<h2>`/`<p>`/`<code>` HTML 标签的问题）；侧边栏左下角账号行内新增紧凑型更新状态图标（发现更新图标 → 下载进度圆环 → 校验安装旋转图标 → 就绪重启图标，悬停展示详情、点击打开弹窗）；Windows 桌面版更新改为静默原位替换安装并自动重启（不再弹出交互式安装向导）；新增与 iOS / Android 一致的冷启动轻量 Wordmark 启动页（静默启动不受影响），并全面加固窗口位置、大小与最大化状态的跨显示器记忆与防最小化误写保护。（[#1091](https://github.com/anywhere-labs/Agents-Anywhere/pull/1091)）
- 修复通过网页端「添加设备 › 打开本机桌面端并登录」唤起本机桌面端登录后，桌面端无法使用「手机扫码登录」的问题：深链登录与同账号升级现完整授予用户级权限，且当桌面端此前以受限设备会话登录时，扫码登录弹窗直接提供一键补授权升级入口。（[#1091](https://github.com/anywhere-labs/Agents-Anywhere/pull/1091)）
- 修复对话与文档预览中本地图片（`file://`、Windows / POSIX / 相对路径）、`data:image/*` 内联图片、协议相对 CDN 图片与 `drive:/` 图片被误拦截显示 `[Image blocked: ...]` 的问题，支持经设备隧道按需加载与大图灯箱查看。（[#1091](https://github.com/anywhere-labs/Agents-Anywhere/pull/1091)）
- 校准 Windows 11 启用「亚克力」侧边栏透明材质后的三档遮罩透明度，使其与 macOS 原生毛玻璃三档（55% / 32% / 12%）保持一致，同时移除帮助中心顶栏左侧多余的手写体 `Agents Anywhere` 标志。（[#1091](https://github.com/anywhere-labs/Agents-Anywhere/pull/1091)）
- 修复 Windows 环境下部分 Agent 经由 npm/pnpm `.cmd` 封装脚本启动或安装包损坏时启动失败的问题：优先解包透传 `.cmd` 并直接拉起底层原生 `.exe` 可执行文件，并对安装/更新产物补齐可执行文件完整性校验。（[#1091](https://github.com/anywhere-labs/Agents-Anywhere/pull/1091)）
- 恢复全端（Web、桌面端与移动端）对话中工具调用、思考过程与步骤分组的平滑展开/收起过渡动画：移除误伤嵌套步骤的 `[data-instant]` 过渡禁用规则（已展开步骤在虚拟滚动重新挂载时仍保持直接落位无跳动）。
- 修复弱网、移动端切网或高频大输出场景下实时订阅可能丢弃工具完成态、审批关闭态或导致内存与 CPU 持续飙升的问题：在流式订阅链路全面启用按实体合并、背压传导与超限自动重推完整快照自愈机制，并为 Antigravity、ACP 及 Codex 终端输出补齐流式节流攒批，连接恢复后界面状态完整一致不再卡死转圈或残留过期审批框。（[#1082](https://github.com/anywhere-labs/Agents-Anywhere/pull/1082)）
- 修复 Codex 对话首轮未正常结束（中断/失败）或尚未生成自动标题时，附带文件附件或工作区文件引用的对话标题回退显示本机工作区/附件绝对路径的问题：现在统一清洗预览标题中的内部附件路径与本机工作区前缀，并在自动命名采样时拒绝返回原始路径。（[#1079](https://github.com/anywhere-labs/Agents-Anywhere/pull/1079)）
- 修复 Windows 上一键安装或更新 Codex 及其他 npm 作用域包 Agent 必定失败的问题：PowerShell 执行安装/更新命令时启用 `-ExecutionPolicy Bypass`、改用 `npm.cmd`/`pnpm.cmd` 并对 `@scope/pkg@latest` 与含逗号参数做单引号转义避免触发 PowerShell `@` 展开语法报错；同时补全 Windows 下 `nvm4w`/`nodejs`/自定义全局目录/`pnpm`/`bun` 及 `.cmd` shim 识别，更新 Codex 前自动停止后台 `codex app-server daemon` 并在遇到瞬时文件锁（`EBUSY`/`EPERM`）时自动重试。（[#1081](https://github.com/anywhere-labs/Agents-Anywhere/pull/1081)）
- 修复使用共享设备打开对话、新建/重命名/分叉/回溯对话或切换模型与推理强度时报错「Outside this tunnel's scope」的问题：修正服务端协作者隧道作用域与设备端权限白名单中的会话方法名映射（仍严格禁止协作者执行彻底删除会话、查看运行日志与修改设备设置）。（[#1080](https://github.com/anywhere-labs/Agents-Anywhere/pull/1080)）
- 修复曾手动添加与新内置 Agent（如 `workbuddy`）同名自定义 Agent 的设备升级后无法读取 Agent 列表的问题：内置 Agent 现自动优先于历史同名自定义记录并完成扫描去重，不再触发主键冲突或劫持内置适配器。（[#1077](https://github.com/anywhere-labs/Agents-Anywhere/pull/1077)）
- 新增独立「帮助中心」（`/help`，共 17 页，中英双语），可在工作台左下角菜单、登录界面、`⌘K` 命令面板，以及设置页中标准保护与端到端加密、同步加密（PIN）、三处网络代理、设备共享和模型凭据旁的「了解更多…」链接直接打开（移动端在系统浏览器中直达对应章节）；支持离线站内搜索与深浅色真实界面配图，系统涵盖入门与运行模式、iOS / Android 原生客户端特性（含系统版本要求、灵动岛实时活动与后台连接说明）、设置分工与远程桌面应用更新、三处独立网络代理、安全加密与配对、内置 Agent 版本检测与一键更新、模型凭据工作台与统一应用矩阵、设备共享权限边界与排障，并为 Claude Code、Codex（含自动标题、异步提问与写锁冲突只读接管）、Antigravity、DeepSeek Harness、WorkBuddy 以及含 Kilo Code / Goose 在内的更多 ACP / 原生 AAP Agent 分别撰写独立指南。（[#1078](https://github.com/anywhere-labs/Agents-Anywhere/pull/1078)）
- 重构 Orches 页面为面向日常用户的「一键安装并启用」与 `@` 协同互动教程：点一次即可同时安装命令并同步 Agent Skill，通过「@对话 接力」「@电脑 派活」「多 Agent 互审」「跨电脑取文件」四个对话示例直观演示 `@` 引用胶囊用法，无界面服务器命令收进折叠问答。
- 修复右侧文件预览与云盘图片预览无法顺畅跟随触控板双指捏合（含 Safari 手势与桌面端）以及移动端双指触控缩放的问题：改用非被动原生事件监听阻止整页缩放串扰，按真实适应视口比例连续跟手缩放并锚定光标/双指中心点，同时避免移动端底部抽屉误触关闭，并补充缩放后鼠标拖拽平移与双击切换适应/放大。
- Connector v3、Web / Desktop v3、iOS v3 与 Android v3 现已内置支持 WorkBuddy：自动发现本机已登录并开启远程访问的 WorkBuddy 桌面版（无需额外插件或二次扫码），支持新建与恢复会话、流式回复与思考过程展示、工具调用参数与输出详情（本机自动补全）、审批与提问表单、运行中排队/插话、模型/思考强度/权限/模式/专家切换、计划清单与内置斜杠命令，并配齐单色 WorkBuddy 图标与接入引导。
- 云盘「传输任务」可跨设备查看网页上传、设备文件和 Git 改动转存、对话大附件及 Orches 转存的进度和速率，传输中每秒刷新，设备直传在云盘确认接收后才显示 100%，加密附件隐藏原文件名，同时修复 `orches drive save --folder` 的目标目录和文件引用错误。（[#1070](https://github.com/anywhere-labs/Agents-Anywhere/pull/1070)）
- 设备设置新增「应用更新」远程升级控制：设备所有者可在任意客户端远程查看在线桌面端设备的最新版本，一键触发后台下载并实时查看下载进度与速率、随时停止下载，下载完成后远程点击「重启到最新版」即可静默完成升级重连（纯命令行 Connector 与协作者不开放该入口）。（[#1070](https://github.com/anywhere-labs/Agents-Anywhere/pull/1070)）
- 新增终端独立代理、Agent 安装/更新代理以及内置 Agent 版本检查与一键更新：在「设备设置 › 通用 › 终端网络代理」可单独为交互式终端与远程命令配置「跟随系统 / 自定义 / 保持默认（不注入代理环境变量）」；安装或更新 Agent 时自动复用本机服务代理；打开设备页自动在后台检查各内置 Agent 新版本（设备端缓存 6 小时）并在设备页 Agent 列表与「Agent 设置」中提供一键更新入口（暂不支持自动检测的 Agent 明确展示状态）。（[#1070](https://github.com/anywhere-labs/Agents-Anywhere/pull/1070)）
- 新增本机服务代理与各 Agent 独立代理设置：在桌面端「设置 › 通用 › 网络代理」可单独设置本机连接 Agents Anywhere 服务时的网络方式（支持「跟随系统 / 自定义 / 不使用」，覆盖登录、远程连接、网盘与自动更新，且与各 Agent 进程完全隔离互不串扰）；在任意设备的「Agent 设置 › 通用 › 网络代理」可为每个 Agent 独立设置「跟随系统 / 自定义（HTTP/HTTPS/SOCKS5 及绕过列表）/ 不使用（显式屏蔽终端遗留代理变量）」，对应 Agent 的订阅用量查询同步遵循该 Agent 代理策略。（[#1070](https://github.com/anywhere-labs/Agents-Anywhere/pull/1070)）
- 修复对话输入框模型选择器子菜单在鼠标正常点击时「按下展开、松开即关闭」的问题：拦截 Portal 浮层冒泡至输入框工具栏的合成点击事件，避免误将焦点抢回编辑器导致子菜单收起。（[#1070](https://github.com/anywhere-labs/Agents-Anywhere/pull/1070)）
- 新增「分享设备」跨账号协作功能：设备所有者可在「设备设置 › 分享」开启「允许分享这台电脑」开关（关闭后会断开并移除所有协作者、撤销全部有效链接），开启后点击「生成分享链接」在二级弹窗中选择链接有效期即可生成不限邮箱的可复用分享链接（有效期内可供多名协作者加入，链接过期不影响已加入协作者的访问权限），并随时管理或移除协作者（移除后立即断开活跃通道，端到端加密设备会本机撤销对方密钥，离线设备上线后自动补清）；收到链接的成员打开 `/share/accept` 确认后，共享设备以专属多人图标配可本地自定义的彩色圆点显示在侧边栏「工作设备」中，点击进入独立二级侧边栏查看该项目与对话，不混入个人主列表；端到端加密共享设备需在宿主桌面端经带「协作者接入」标识与请求人信息的 8 位安全码核验后方可连接；协作者可使用对话、文件、终端与私有端口预览，不可修改设备设置、查看运行日志、管理 Agent 或推送模型凭据，共享对话中其他成员发出的消息与审批始终显示发送人名称。（[#1063](https://github.com/anywhere-labs/Agents-Anywhere/pull/1063)、[#1065](https://github.com/anywhere-labs/Agents-Anywhere/pull/1065)、[#1067](https://github.com/anywhere-labs/Agents-Anywhere/pull/1067)、[#1068](https://github.com/anywhere-labs/Agents-Anywhere/pull/1068)）
- 扩充设备标识色可选项至 16 种配色（在原有 8 色基础上新增青瓷、湖青、晴空、靛蓝、丁香紫、品红、青柠与明黄，以双行 8 列整齐排布并显示当前颜色名称；未手动设置颜色的已有设备保持原默认配色不变），并全端同步至 Web、桌面端、服务端推送与 iOS 通知徽标。（[#1061](https://github.com/anywhere-labs/Agents-Anywhere/pull/1061)）
- 优化订阅用量加载与缓存体验：打开模型选择器或 Agent 设置查看订阅用量时优先直接展示设备端与本地缓存的用量快照（10 分钟内复用缓存不再重复发起耗时查询，超期时先立即展示缓存并在后台静默更新）；即使用户因等待较久关闭弹窗或取消等待，设备端仍会在后台把该次用量请求跑完并写入本机缓存供后续秒开，且异常失败不会覆盖已有可用缓存；整体视觉保持不变，仅在刷新按钮旁以文字标明快照距今时间（如「刚刚」「8分钟前」）。（[#1060](https://github.com/anywhere-labs/Agents-Anywhere/pull/1060)、[#1066](https://github.com/anywhere-labs/Agents-Anywhere/pull/1066)）
- 网页端「添加设备 › Agents Anywhere Desktop」新增一键唤起本机桌面端登录（Deep Link）：点击「打开本机桌面端并登录」即可通过 `dev.agentsanywhere.desktop.v3://` 唤起本机离线桌面端，并在网页端点击「批准登录」双向确认后完成账号登录与上线引导（若本机已登录其他账号会先提示确认切换）。（[#1058](https://github.com/anywhere-labs/Agents-Anywhere/pull/1058)）
- 桌面端升级为标准跨平台应用图标实现：macOS 改用 Apple Icon Composer `.icon` 源码由 `actool` 编译输出原生 `Assets.car`（支持 macOS 26+ 液态玻璃与深浅色/着色外观）及标准回退 `icon.icns`，并在正式打包版不再用静态 PNG 覆盖程序坞原生图标；Windows（多尺寸 `icon.ico`）与 Linux（`icon.png`）移除原有的 macOS 留白缩放，改用满幅连续圆角图标，解决 Windows 任务栏、桌面与窗口标题栏图标偏小的问题。（[#1056](https://github.com/anywhere-labs/Agents-Anywhere/pull/1056)）
- 修复桌面端点击系统通知（macOS / Windows）有时只将窗口拉到前台却不跳转到对应对话的问题：保留活跃通知实例防止被回收丢弃点击回调、避免内嵌预览帧加载错误重置深链就绪状态，并在跳转时自动收起已打开的弹窗浮层。（[#1055](https://github.com/anywhere-labs/Agents-Anywhere/pull/1055)）
- 将「设备设置 › 外部控制」拆分为独立的「允许本机外部工具」与「允许云端外部工具」两个开关（命令行对应 `aa-connector mcp local on|off` 与 `aa-connector mcp cloud on|off`）：端到端加密模式下可单独开启本机外部工具，云端外部工具开关明确置灰关闭并提示原因；同步修复开关切换后回读校验、本地接入配置陈旧状态以及隧道刷新干扰保存反馈的问题。（[#1053](https://github.com/anywhere-labs/Agents-Anywhere/pull/1053)）
- 修复运行中插话（Steer）发送较长用户消息时不会自动折叠的问题：插话消息现与普通用户消息一致，超出高度或行数时自动折叠并提供「展开全文 / 收起」按钮及悬停复制操作。
- 对话中 AI 读取图片文件（如 PNG、JPEG、WebP、GIF、SVG 等）时，展开对应「读取」步骤即可直接内联预览图片（按需加载、透明背景网格切换、分辨率显示、SVG 支持一键切换源码），点击图片支持全屏大图灯箱（移动端调用原生大图查看器）或直接打开所在文件。（[#1047](https://github.com/anywhere-labs/Agents-Anywhere/pull/1047)）
- 修复设备标识色、保护级别、Agent 列表与已配对设备的多端实时同步问题：清除本机设备标识色回默认时不再被旧云端色或旧缓存顶回，定时心跳也不再把旧本机色覆写回服务端；离线切换标准保护 / 端到端加密后重新上线会自动与云端对齐模式和公钥；在任意端启用/禁用 Agent、修改临时对话目录或增删改名自定义 Agent，都会实时同步到其他已打开客户端的侧边栏与设备页，断线重连后也会自动刷新已批准设备列表；桌面端启动时严格校验预发布版本号，避免意外附着到旧测试版 Connector；移动端嵌入设备设置同步支持直达「已隐藏」页签。（[#1052](https://github.com/anywhere-labs/Agents-Anywhere/pull/1052)）
- 修复端到端加密设备的名称、标识色与多端状态同步问题：从任意客户端（Web、桌面端、移动端或离线重连）修改设备名称或清除标识色都会实时双向同步至云端与其他客户端（不再被旧心跳覆盖，离线期间的远端改名在设备重新上线时自动对齐，不再被旧本机名顶掉）；「设置 › 高级 › 已信任加密设备」、移动端嵌入设备设置、iOS 灵动岛以及重连后的已配对加密设备均实时显示最新设备名；新增设备级实时状态流，使项目新建/改名/置顶/隐藏/恢复/排序、设备排序模式、已配对设备变更、设备上下线切换以及新对话页面的可用 Agent 列表都能在所有在线客户端间即时同步。（[#1046](https://github.com/anywhere-labs/Agents-Anywhere/pull/1046)）
- 统一项目与对话的整理操作为「隐藏」：移除侧边栏、设备页与对话顶栏中原先分散的归档项目、移除项目与删除对话入口，改为一键「隐藏项目」与「隐藏对话」（支持通知栏一键撤销）；隐藏项目时会同时隐藏该项目下所有未置顶对话，已置顶的对话仍保留在「置顶」分组中；所有已隐藏的项目与对话均可在对应设备的「设备设置 › 已隐藏」（以及 `⌘K` 快速搜索）中随时找回并恢复显示。
- 桌面端新增「侧边栏透明效果」（默认开启，可在「设置 › 通用 › 外观与语言」中开关及调节）：Windows 11 22H2+ 默认启用系统 Mica 材质（可选切换「亚克力」材质，不兼容设备自动回退至 Mica），macOS 启用通用窗口模糊效果，支持「微透 / 适中 / 通透」三档通透程度（按 macOS 原生毛玻璃、Windows 11 Mica 与亚克力分别校准叠加透明度，Windows Mica「通透」档零额外遮罩直透原生材质），并采用单条内嵌细线平滑衔接主内容区，避免出现重复或加粗分割线。
- 对话输入框现已支持输入 `@`（或从 `+` 菜单选择「引用资源」）内联引用跨设备的会话、项目、Agent、设备与文件：在输入框内以可整体退格删除的内联胶囊展示（支持分类筛选、文件实时检索与目录浏览，兼容中文输入法组词），发送时自动展开为精确路径与标识并在末尾附带对应的 `orches` CLI（或 Orches 内置工具）调用指引。
- 抬高对话消息流底部的固定留白高度，避免悬浮待办胶囊与「回到底部」按钮遮挡最后几行正文文字（无论当前是否有待办均保持充足呼吸空间）。
- 修复桌面端自动更新与手动检查更新失效的问题：主更新源不可达时自动回退至 GitHub Releases 检查并下载对应通道（含 `beta` 预发布与正式版）更新与增量包，不再在 `/healthz` 正常时静默吞掉更新源错误假报「已是最新版本」；修复后台检查进行中点击手动检查不弹出结果、已有就绪更新被重复重置的问题，并在菜单栏检查已是最新版本时给出明确提示、在设置页展示具体失败原因。
- 修复对话位于最底部时尝试向上滚动出现抖动并被弹回底部的问题：只要检测到滚轮、触控或键盘向上滚动即立刻解除吸底锁定，并改为基于内容相对坐标稳定锚点，流式输出或上方消息展开时不再把用户拽回底部。
- 修复右侧工作区面板标签栏无法使用鼠标滚轮横向滚动的问题（兼容 Windows 桌面端标题栏拖动区与触控板原生横向手势）。
- 优化桌面端托盘与全端通知图标：Windows / Linux 系统托盘现改用与浏览器标签页一致的 `>_` 图标（并随系统任务栏深浅色自动切换），托盘菜单项同步配齐原生图标；桌面端与 Web / PWA 通知图标统一升级为与侧边栏一致的「Agent 图标 + 设备彩色圆点」徽标，并在 Connector 与 Server 推送契约中透传 `agent_id`、`device_color`（加密设备严格剥离 `agent_id`）及 iOS `mutable-content: 1`，供原生 Android / iOS 客户端渲染同款通知图标。
- 桌面版「设置 › 开发者选项」新增「允许调试工具」开关：开启后可在系统托盘菜单（以及视图菜单）中一键启动浏览器调试工具。
- 桌面版现已锁定 100% 界面缩放：移除菜单缩放项并禁用 `Ctrl`/`⌘` + `+`/`-`/`0` 与滚轮/双指页面缩放，同时自动重置历史残留缩放倍率，避免桌面端字号与布局异常。
- 桌面版单设备界面精简与快捷入口：即使桌面版仅有 1 台设备，侧边栏仍始终展示「工作设备」分组（方便随时管理本机与添加本地直连设备），同时新对话页隐藏多余的设备下拉选择器，改为在左上角直接展示当前设备（点击即可进入设备页面）；桌面端左下角菜单倒数第二个分组精简为单行「打开设备设置」入口，同时在全局设置弹窗左侧导航底部新增带右上角箭头的「此设备设置」直达按钮，点击可直接跳转并打开本机设备设置。（[#1057](https://github.com/anywhere-labs/Agents-Anywhere/pull/1057)）
- 优化侧边栏项目与对话列表：全面淘汰两行项目与对话显示，统一改用设备彩色圆点标识所属设备（覆盖同名项目、置顶项目、置顶对话与跨设备对话，完整路径与 Agent 汇总收进悬停提示）；将「项目」旁的筛选按钮图标改为三点图标；当项目收起且内部有正在运行的对话时，项目行右侧自动显示同款运行中加载图标。
- 修复本机 MCP、云端 MCP 与 `orches` CLI 将运行中会话（`turn_running`）误判为只读的问题：严格区分真正只读/外部写锁（如 `locked_by_other_writer`）与运行中可排队/可插话（`queue` / `steer`）状态，不再在 `orches sessions read` 输出误导性的只读禁止提示并给出对应的 `--delivery` 建议，同时修复 `wait_session` 对运行中的 Antigravity / ACP / Codex / Claude 会话提前误判为已结束（`settled`）的问题。
- 桌面端与 Web 端现已完整支持实时通知与离线推送：在「设置 › 通知」中可统一控制通知总开关、等待审批 / 回复完成 / 运行出错三类提醒场景、提示音（支持现场试听）、「仅在后台或非当前对话时提醒」、一键发送测试通知，以及 Web / PWA 的 Service Worker 离线推送订阅；收到提醒时自动同步桌面端程序坞 / 任务栏角标、PWA 应用角标与浏览器标签页未读数，点击通知可直接聚焦窗口并跳转至对应对话。
- 新增服务端 Web Push 推送通道（支持 VAPID 配置、浏览器订阅管理、短窗口去重与失效订阅自动清理）以及 Connector 实时事件推送触发：当设备上的会话进入等待审批、回复完成或运行出错时自动发送云端推送（加密设备继续严格剥离会话标识与正文内容，并忽略用户主动中断产生的状态切换）。
- 优化服务公告体验：桌面版未登录前也会自动读取已配置服务器的服务公告；已登录账号确认公告后会自动在多设备间同步已读状态（不再在手机和电脑上重复弹出）；公告弹窗防止点击遮罩或误按 Esc 关闭，需显式点击「知道了」或关闭按钮；服务端连续编辑公告时严格递增发布时间，确保新公告必触达。
- 优化 Orches 落地页、对话工作区、侧边工作区面板与 Orches 设置体验：CLI 落地页补齐移动端顶部渐变模糊、消除桌面端首帧状态闪烁、为卸载 CLI 增加二次确认、为 FAQ 折叠加入平滑展开动画并支持键盘横向滚动演示终端；Orches 对话页将加密解锁条改为不遮挡正文的流式布局并支持密码显隐、修正「已锁定」角标文案并优化移动端抽屉间距；侧边文件编辑器切换标签页时不再静默丢失未保存草稿、Markdown 预览态有改动时也可直接保存、删除工作区文件增加二次确认且移动端无需悬停即可看到操作按钮；Orches 设置页补齐 CLI 状态错误重试、PATH 配置提示与中文化 MCP 权限说明。
- 优化通用设置与设备设置体验：通用设置按「外观与语言 / 对话与发送 / 系统与界面」分组并修复窄屏分段按钮横向溢出；切换设置页签自动回到顶部；账号页去重头像下重复信息、授权应用页补齐 `approvals:answer` 权限中文名称并改为按页签按需加载与骨架屏展示；设备设置离线时不再静默隐藏休眠/排序/默认目录与权限页签，改为清晰提示，配对设备列表统一展示密钥指纹并补齐确认弹窗加载态与错误处理。
- 升级「设置 › 账号与云端 › 模型凭据」为统一模型凭据保管与分发工作台：采用双列卡片网格统一管理 Tokens Anywhere（内置一键登录模板，支持自动发现全部协议端点与可用模型）与自定义多协议配置（按需勾选 Anthropic Messages、OpenAI Responses、OpenAI Chat Completions 与 Google Gemini 端点并支持共用或独立密钥，提供手动填写与自动拉取模型目录、模型显示名称与默认思考强度，支持写入 Claude Code、Codex、Pi、OpenCode、Kilo Code、MiniMax Code 与 Qwen Code 的原生配置文件）；点击「编辑」直接于设置面板内进入二级页，点击「应用」打开跨设备统一应用矩阵并按协议与设备精准追踪配置变更（离线设备与本地代理接管状态清晰提示，未受影响的协议不误报）；同步升级单个 Agent 设置「模型」为「官方登录 / 我的模型凭据 / 仅此设备配置」三段式直选，并收敛「Orches 编排」设置中的重复模型入口（已有 Orches 自定义模型自动迁移至统一凭据库）。
- 单设备模型供应商管理全面扩展至全部 11 个支持自定义供应商的内置 Agent（Claude Code、Codex、Google Antigravity、Pi、OpenCode、MiniMax Code、Kilo Code、Kimi Code、Qwen Code、Goose 与 GitHub Copilot）：统一采用单活切换并自动将配置写入各 Agent 真实原生配置文件或启动环境变量，切回「官方登录」时仅清理 Agents Anywhere 托管项并恢复原有默认配置；同步支持 Codex 协议切换（Responses / Completions）、Google Antigravity OpenAI 协议与多模型列表，以及基于 Agent 能力动态渲染的 API 协议选择、必填模型校验与多模型编辑表单。
- 全面修复并增强各 Agent 的设置、启动方式与账号登录闭环：修复 Claude Code 与 Codex 的启动命令/参数被原生适配器静默忽略、内置 ACP Agent 填写参数误覆盖 `acp`/`--acp` 导致无法启动，以及编辑 Antigravity 供应商模型时未更新可用模型列表的问题；移除无效的旧网关字段，补齐 Claude 超额用量展示、真实安装依赖检测与设备页「已自定义」标识；在 Agent 设置「账号」行实时展示当前登录状态，补齐 Claude Code / Antigravity / OpenCode / Kimi Code 的内置登录命令，并为支持的 Agent（Claude Code / Codex / Antigravity / Cursor / MiniMax Code）新增带二次确认的「退出登录」操作。
- 桌面版操作本机设备的文件与文件夹时，现已支持原生系统「使用默认应用打开」、「打开方式」（macOS 读取系统关联应用列表并支持「选择其他应用…」，Windows 展示已装常用编辑器并支持拉起系统「打开方式」弹窗）与「在访达 / 文件资源管理器中显示」；针对本机文件夹额外提供「在访达 / 文件资源管理器中打开」与编辑器打开方式，覆盖文件浏览器、预览顶栏、大文件/二进制占位卡、侧边栏项目、右侧面板标签与改动文件，以及对话内的本机文件链接与附件。
- 优化 Agent 设置与设备 Agent 列表体验：修复自定义 Agent 误标「已自定义」且点击「恢复默认」必报错的问题；内置 Agent 的「启动方式 › 恢复默认」不再误清模型供应商与临时对话目录；补齐设置加载失败重试、未保存修改关闭确认、离线状态明确提示（不再一直显示骨架屏）、登录弹窗空态与统一下拉组件、环境变量回车直接添加与待添加提示，以及设备列表中的报错/待重启高亮提示。
- 桌面版现已支持「开机自动启动」与「开机静默启动」设置，以及 `--hidden` / `--silent` / `--background` 静默启动参数：静默启动时在后台托盘运行本机服务且不自动弹出主窗口（macOS 在打开主窗口前自动隐藏程序坞图标），重复带静默参数拉起不会抢占当前焦点。
- 优化移动端输入框模型与子选项弹窗交互：点击展开模型列表、选择模型或返回时，弹窗会保持底边贴合输入框向上平滑伸展或向下回弹并衔接内容过渡动画，自动适配系统的减少动态效果设置。
- 桌面端 PWA（Chrome / Edge）现已支持标题栏下沉（Window Controls Overlay）：在 macOS 与 Windows 上均自动读取窗口控制区几何尺寸，动态避让左侧交通灯与右侧 PWA / 窗口控制按钮，支持顶栏拖动并随应用明暗主题实时同步标题栏配色。
- 修复 Windows 桌面版右上角窗口控制按钮（最小化 / 最大化 / 关闭）出现不透明纯色背景块遮挡顶部渐变模糊与滚动内容的问题，现改为完全透明叠加。
- 输入框上方已粘贴或选中的图片附件与文本/代码/Markdown 附件（512 KiB 以内）现支持点击预览：点击图片缩略图可打开大图灯箱（支持直接删除），点击文本类附件可弹出可复制的全文预览窗口。
- 优化侧边栏各分组标题栏：将折叠箭头统一移至右侧与新增按钮并排对齐，并将「项目」旁的筛选按钮更换为独立的筛选图标（激活时附带高亮圆点），避免折叠与筛选箭头混淆。
- 设置 › 通用中新增「发消息时自动调整对话顺序」与「发消息时自动调整项目顺序」两个独立开关（均默认开启）：手动排序模式下发送消息时自动将对应对话与项目移至所属分组第一位（不跨越置顶分组）；同时优化排队消息托盘样式，与输入框等宽并以同心圆角嵌套贴合。
- 修复新建对话页面切换模型后思考强度选项与默认值未随之重新计算的问题，现在切换模型会即时刷新该模型对应的思考强度列表并在创建会话时准确生效。
- 设置中新增「更新日志」页面，并建立基于仓库根目录 `changelog/<version>/changelog.md` 的编译期更新日志管线：构建时自动纳入截止当前版本的所有结构化版本记录，支持离线查看。
- 修复桌面端会话页与 Orches 页顶栏空白区域无法拖动窗口的问题，并优化桌面版窗口失去焦点时自动关闭顶栏渐变模糊、聚焦后自动恢复以降低后台 GPU 占用。
- 设备设置中的远程吊销操作统一更名为「在此设备上登出」：从 Web 或其他客户端执行后，目标在线设备会实时收到登出指令（离线或休眠设备在恢复连接时也会立即感知），自动销毁本地云端凭据、回到离线模式并弹出标准登录弹窗。
- Connector v3 与 Web / Desktop v3 现已内置支持 MiniMax Code（`mcode acp`）：自动发现本机通过官方安装脚本或 npm 全局安装的 `mcode` CLI，支持新建与恢复会话、模型/思考强度/上下文窗口/权限模式/Plan 模式切换、斜杠命令与图片附件。
- 大幅瘦身会话列表与首屏加载流量：会话列表不再携带命令与配置清单；大文件修改改为自动压缩为紧凑补丁下发（同时修复 600 行以上大文件修改误显示全量增删行数的问题）；斜杠命令列表改为输入 `/` 或打开命令菜单时按需加载，命令日志与产物文档等非内联面板数据改为打开右侧面板时按需订阅，后端仍完整维护所有状态且兼容旧版客户端。
- 附件区域禁止上传文件夹（远端设备与 Web 端拖入文件夹会直接提示不支持，云盘拖入同样拦截文件夹）；在桌面端操作本机对话时，拖入或选择的本机文件夹与普通文件会自动转为路径引用（免上传复制），本机图片文件与剪贴板截图仍走上传保留副本，点击对话中引用的文件夹可直接于侧边栏浏览目录。
- 修复运行中插话（Steer）发送带图片或文件附件的消息时不显示附件、仅发送附件无文字时出现空白气泡的问题，现在插话消息会正常展示附件缩略图与文件卡片。
- Google Antigravity 的 Agent 设置现已支持选择「对话保存位置」（默认「CLI 数据目录」`~/.gemini/antigravity-cli`，可切换为「桌面版数据目录」`~/.gemini/antigravity` 使新建对话同步出现在 Antigravity 桌面版对话列表中）；切换即时生效无需重启，且两边已有的历史对话仍会同时显示。
- 修复打开 Google Antigravity 历史对话时经常要等待数秒以及标题丢失的问题，大幅加快超长历史对话的首次打开速度，并修复首次打开时所有子代理记录全部堆在对话末尾的问题，现在子代理会回到实际发起它的那一轮对话中。
- 新增原生 Go 编写的 Orches CLI（`orches`，零依赖、10–25ms 响应、无 Electron 冷启动与日志噪声）与更新后的官方 `agents-anywhere` Skill：默认输出为面向 Agent 与人类的紧凑自然语言（内联精确 ID/路径、显式只读/审批约束与 `Next:` 后续命令，`--json` 仍输出严格结构化 JSON）；支持本机目标回环直连快路径与跨设备云端自动路由、设备名模糊匹配、默认设备（`orches use`）、会话创建/追问自动有界等待（`--wait`）、远程文件分块拉取/写入、`exec` 命令退出码透传、任意 MCP 工具直调（`orches call`）、`orches skill install` 与 Shell 自动补全；同时修复云端 `list_sessions` 按 `--agent` 筛选会话失效的问题。
- 修复 Google Antigravity 与支持表单提问的 ACP Agent 提问时退化为纯文本的问题，并同步补齐 Claude Code、Codex 的 MCP 表单/URL 授权交互卡片与授权完成后的自动关闭。（[#937](https://github.com/anywhere-labs/Agents-Anywhere/pull/937)）
- 云端与本机 MCP 工具面统一升级为 22 个编排工具：补齐 `list_agents`、`list_projects` 与有界等待 `wait_session`，新增设备文件读写（`list_files` / `search_files` / `read_file` / `write_file`）、设备文件直传云盘（`list_drive_files` / `save_to_drive`）、一次性非交互命令（`run_shell`）与持久交互式 PTY 终端（`list_terminals` / `open_terminal` / `terminal_read` / `terminal_write` / `close_terminal`），`create_session` 支持直接附带首条 `prompt` 与 `selections`，`read_session` 透出只读锁状态，`answer_approval` 支持结构化表单回复；登录账号后 Orches 始终自动使用远程云端 MCP 端点并自动续期，云盘默认空间提升至 2 GiB 且客户端直传改为流式上传并跟随当前用户云盘上限；同时提供官方 `agents-anywhere` Skill、接入指南与 Orches 动态系统提示词。
- 优化 Orches 助手中的 MCP、脚本与工具调用展示：步骤折叠汇总与单步摘要均改为自然语言显示，不再直接平铺原始工具名与参数键值对，展开后仍保留完整格式化参数与输出。
- 修复 Windows 会话中点击 Markdown 文件链接（如 `file:///D:/...`）时盘符前导 `/` 被错拼为 `C:\D:\...` 导致右侧文件预览报「找不到文件」的问题，并同步兼容裸 Windows 盘符路径、UNC 共享路径与标签/最近文件去重。
- 优化超长历史对话的首次打开速度：首帧只拉取最近几轮对话并控制单帧体积，其余历史可在滚动到顶部或点击「加载更早的消息」时按需续载。
- 修复 Google Antigravity 历史长对话中上下文压缩记录全部堆在最后一条消息末尾的问题，并补齐 `/compact` 触发后的实时压缩状态与摘要展示；Codex 现已支持 `/compact` 压缩上下文。
- 回溯（Rewind）一条用户消息后，该消息内容会自动填回输入框并聚焦，方便修改后重新发送。
- ACP Agent 的思考内容会与助手正文分开展示，并支持折叠查看；Pi 已导入的会话也会按同样方式显示，只发图片不带文字的消息不再从时间线里消失。（[#736](https://github.com/anywhere-labs/Agents-Anywhere/pull/736)）
- Agent 运行中，Web、Desktop、Android 和 iOS 都可以继续发送消息：消息会排队，当前任务结束后按顺序自动发出，在所有设备上看到的是同一份队列；排队的消息可以编辑、删除、立即发送（打断当前任务），也可以选择「打断并发送」，Codex、Pi、Hermes 还能选择「引导当前任务」把消息直接交给正在运行的任务。上一个任务出错时队列会暂停，点「继续发送」后再发出。（[#658](https://github.com/anywhere-labs/Agents-Anywhere/pull/658)、[#659](https://github.com/anywhere-labs/Agents-Anywhere/pull/659)）
- 在工作设备安装并配置对应 CLI 后，可以在 Web、Desktop、Android 和 iOS 选择 Command Code、OpenCode、Google Antigravity、MiniMax Code、CodeBuddy Code 和 MiMo Code 新建会话，并按 Agent 支持的能力发送消息、处理审批、中断和恢复 AA 会话。（[#629](https://github.com/anywhere-labs/Agents-Anywhere/pull/629)）
- Google Antigravity 中创建后还没发过消息的空会话，不再每次刷新都排到会话列表最前，列表按会话的实际时间排序。（[89b920bc](https://github.com/anywhere-labs/Agents-Anywhere/commit/89b920bcea812f4456354b9daeb7502d2cefed3f)）
- Google Antigravity 的会话不再把每条后台命令日志都堆在最新一轮对话的末尾；这些日志仍然可以在侧边面板里打开查看。（[95ab98ba](https://github.com/anywhere-labs/Agents-Anywhere/commit/95ab98bae6cb4554fb88be78d8c90c164dde0408)）
- Google Antigravity 列表里不再出现打不开的「Untitled session」：没有历史可载入的空会话不再列出，没有标题的会话改用第一条消息的预览命名。（[3967ba07](https://github.com/anywhere-labs/Agents-Anywhere/commit/3967ba078aaa4af7ec04a8b5282780a04279464a)）
- Google Antigravity 的会话不再把历史产物（artifact）逐条显示在最新一轮对话里；产物仍然可以在侧边面板里打开查看。（[ed443ac2](https://github.com/anywhere-labs/Agents-Anywhere/commit/ed443ac27df22d17b201cacd1ce399c8b33685f1)）
- 新建对话选择 Google Antigravity 时，现在可以选择模型和思考级别；模型列表直接来自 Agent 并在本机缓存，打开新对话不再等待命令行联网查询。（[f2dbd0a5](https://github.com/anywhere-labs/Agents-Anywhere/commit/f2dbd0a588fd7e2635354339b7d7d6c8b398b246)）
- Pi 会话现在支持 `/plan`，可以从首条任务开始规划、审阅和修改计划，并在同意后按原有工具权限继续执行。（[#631](https://github.com/anywhere-labs/Agents-Anywhere/pull/631)）
- worktree（例如 `meshcall/.claude/worktrees/swift-client`）里的会话归到它所在的仓库项目下，不再单独成项目，也不再收进「临时对话」；系统临时目录（`/tmp`、macOS 的 `/private/tmp` 和 `/private/var/folders`、Windows 的 Temp）里的会话统一收在「临时对话」下，不再显示成项目。（[8df1c502](https://github.com/anywhere-labs/Agents-Anywhere/commit/8df1c5023287e3bec333d8e47207e367ed75772d)、[80de7a7a](https://github.com/anywhere-labs/Agents-Anywhere/commit/80de7a7aaf85cf22e0df4d90ca9439a7a8ed4c72)、[3de4e425](https://github.com/anywhere-labs/Agents-Anywhere/commit/3de4e425)、[fdab980a](https://github.com/anywhere-labs/Agents-Anywhere/commit/fdab980a)、[22fead2c](https://github.com/anywhere-labs/Agents-Anywhere/commit/22fead2c)）
- 向上滚动查看历史、或更早的内容插入到上方时，对话不再被拽走。（[a88da21d](https://github.com/anywhere-labs/Agents-Anywhere/commit/a88da21d998d2863848ca07090da572059946c7c)）
- 修复一轮对话失败后错误提示被吞掉、发送后看起来毫无响应的问题；原 worktree 或工作目录已被删除的 Claude Code 历史会话在发消息时会立刻提示目录不存在并保留输入草稿。（[a95fd362](https://github.com/anywhere-labs/Agents-Anywhere/commit/a95fd36213c923f0abb72573f4033bd836bdcca0)、[6b295649](https://github.com/anywhere-labs/Agents-Anywhere/commit/6b2956499d19ec4e63243ae883b2a38591f94455)）

### Codex 与 Claude

- 修复 Codex 分叉对话有时收到原对话子代理的审批和提问，以及已跳过的问题在分叉中再次弹出的情况。（[#1259](https://github.com/anywhere-labs/Agents-Anywhere/pull/1259)）

- 修复 macOS 上 Codex 来自 ChatGPT 桌面端或 Codex 应用自带 CLI 时「一键更新」必定失败的问题：这类由桌面端管理的安装不再提供一键更新并改为提示在对应应用中更新，更新失败时也会直接显示命令输出的首行原因，而不再只显示退出码。（[#1240](https://github.com/anywhere-labs/Agents-Anywhere/pull/1240)）
- 修复 Codex 对话列表只显示当前激活供应商下的对话、缺少其他供应商历史对话的问题：现列出 Codex 全部供应商的未归档历史对话；当某条历史对话绑定的供应商当前未在 Codex 中配置时，与 Codex 桌面版一致保持只读浏览并锁定输入框，同时在 Web、Desktop、iOS 与 Android 提供交互选择 Codex 当前已启用的供应商基于原历史创建续聊。（[#1205](https://github.com/anywhere-labs/Agents-Anywhere/pull/1205)）
- 修复为 Codex 应用模型网关配置后原有 ChatGPT 登录状态消失的问题：本机已有 Codex 登录态时写入配置不再使其退出登录，请求仍使用所选模型配置的密钥，未登录设备则仍可免登录直接使用。
- Codex 新对话首轮成功后默认额外调用一次当前模型生成标题，保留手动命名，可在工作设备的「Codex › 通用」中关闭「自动生成对话标题」。（[#1074](https://github.com/anywhere-labs/Agents-Anywhere/pull/1074)）
- 修复 Codex 压缩完成后仍显示「正在压缩上下文」的问题，即使当前任务还在继续，提示也会及时变为「已压缩上下文」。（[#1073](https://github.com/anywhere-labs/Agents-Anywhere/pull/1073)）
- Codex 的异步提问现在会显示为可回答的表单，任务继续运行时、结束后或重新打开会话时都能补答，已回答或跳过的问题不会重复弹出。（[#1072](https://github.com/anywhere-labs/Agents-Anywhere/pull/1072)）
- 修复浏览或重新打开 Codex 历史对话时侧边栏排序异常跳动的问题：不再仅因查看历史对话而改写 Codex 本机记录或抢占写锁，并改用 Codex 对话实际活跃时间排序，升级后也会自动修正此前受影响的对话时间。（[#1059](https://github.com/anywhere-labs/Agents-Anywhere/pull/1059)）
- 当 Codex 对话正被其他 Codex 客户端占用（写锁冲突）时，打开会话不再直接报错，而是自动降级为只读浏览并在底部提示占用状态，提供「重试接管」按钮且在前台自动轮询同步最新历史与解锁。
- 打开 Claude Code 的历史会话时可以直接选择模型，并显示这条会话已用的上下文。（[6e5eca3e](https://github.com/anywhere-labs/Agents-Anywhere/commit/6e5eca3e0f759dce03a1a04f689f4052f110a9a4)）
- Codex 的权限档位改为 Codex 应用自己的三档「Ask for approval」「Approve for me」「Full access」，并从本机配置的档位开始。（[6e5eca3e](https://github.com/anywhere-labs/Agents-Anywhere/commit/6e5eca3e0f759dce03a1a04f689f4052f110a9a4)）

### DSH 同步

- 修复 DSH 插件短暂重载期间误报未安装及断连后停在错误态的问题：正在运行的 DSH 不会被瞬时扫描缺失覆写为未安装、显式启动遇未安装缓存时自动复检一次，并在 DSH 意外断连后采用递增退避自动重连已有实例（不重复弹出窗口，继续尊重手动禁用、`--no-start` 与 `--instance`）；同步统一安装扫描与连接对 `--home` 及 `DSH_AGENT_BRIDGE_HOME` 的目录解析。（[#1254](https://github.com/anywhere-labs/Agents-Anywhere/pull/1254)）
- Agents Anywhere 现会核验本机 DSH 插件的安装证明是否真实有效（不再被卸载或损坏后的残留文件误判为已安装），并在「安装 DSH」弹窗中直接提供 DSH 桌面版与命令行的插件安装步骤、一键复制与切回窗口自动识别。
- Agents Anywhere v3 现已原生接入 DSH：启用 DSH 桥接插件后可自动发现并连接本机 DSH 实例（未运行时按配置自动启动），并在对话中实时展示上下文压缩进度、结果与斜杠命令发送状态。（[#910](https://github.com/anywhere-labs/Agents-Anywhere/pull/910)）
- DSH 0.2.3 默认使用多文件补丁工具修改文件时，Agents Anywhere 时间线现在能直接展示增删改文件列表和代码差异卡片。（[#903](https://github.com/anywhere-labs/Agents-Anywhere/pull/903)）
- 在 Agents Anywhere 中切换 DeepSeek 官方路由模型的推理档位时，不再提供「关闭思考」选项（除非该模型默认关闭），与 DSH 保持一致。（[#903](https://github.com/anywhere-labs/Agents-Anywhere/pull/903)）
- DSH 0.2.3 中通过 `/side` 开启的侧边会话不再被扫描或同步到 Agents Anywhere 会话列表，仅保留在 DSH 中查看和继续；普通会话分叉不受影响。（[#892](https://github.com/anywhere-labs/Agents-Anywhere/pull/892)、[#903](https://github.com/anywhere-labs/Agents-Anywhere/pull/903)）
- DSH 的「插件」列表与详情页现在会展示「远程控制」插件的专属图标和中英文功能示意图，直观说明从手机、平板或 Web 远程连接本机多种 Agent 的能力。（[#880](https://github.com/anywhere-labs/Agents-Anywhere/pull/880)、[#882](https://github.com/anywhere-labs/Agents-Anywhere/pull/882)）
- DSH 0.2.3 在回复末尾附带的操作卡片（例如推荐启用某个插件）不再以一段 JSON 代码块出现在 Agents Anywhere 的会话里；卡片本身仍要在 DSH 中查看和操作。（[#829](https://github.com/anywhere-labs/Agents-Anywhere/pull/829)）
- 修复 DSH 0.2.3 中「远程控制」弹窗被压窄的问题：标签、说明文字和底部按钮不再挤得换行，运行日志页恢复原来的宽度，自建服务的地址输入框恢复原来的高度；在 DSH 0.2.3 里更新 AA 插件后，面板不用刷新页面也会用上新版样式。（[#829](https://github.com/anywhere-labs/Agents-Anywhere/pull/829)、[#830](https://github.com/anywhere-labs/Agents-Anywhere/pull/830)）

### Desktop

- 修复桌面端自动更新的异步失败卡死、版本来源混拼与跨服务串写问题：安装或校验异步失败时自动恢复本机服务与可重试状态，不再停留在安装中或误保留就绪提示；按单一候选整体选取版本号、通道与对应架构安装包（优先匹配本机架构与通用包，不再混拼不同版本的下载地址）；切换服务地址、关闭预发布通道或取消下载时立即使在途检查与迟到回调失效。（[#1253](https://github.com/anywhere-labs/Agents-Anywhere/pull/1253)）
- 加固桌面端外部登录确认与更新来源管理：通过外部链接唤起桌面端登录时一律先在本机确认账号与服务地址并明确区分官方与非官方服务；官方服务仅信任内置官方更新渠道，连接提供自定义更新源的自建服务时默认关闭后台自动下载并在更新详情中醒目标注来源域名，同时移除更新校验失败时的自动降级下载逻辑。
- macOS 桌面版安装包按芯片拆分为 Apple Silicon（`mac-arm64`）与 Intel（`mac-x64`）两个版本，体积更小；已安装 Universal 版的用户会通过自动更新换成与本机芯片对应的版本。（[#1114](https://github.com/anywhere-labs/Agents-Anywhere/pull/1114)）
- v3 桌面端退出前（托盘、菜单栏或 `Cmd+Q`）现会弹出确认提示，提醒退出后本机将离线并可改为直接关闭窗口留在后台托盘；系统关机、更新重启与冲突弹窗退出自动放行不阻塞。
- v3 桌面端启动时现会写入独立的本机安装发现记录（含版本号与静默启动参数 `--hidden`），且开发模式运行不会覆盖正式安装包的记录，供 DSH 插件识别已安装的桌面端并静默后台拉起；同时修复先启动 DSH 内置服务再打开桌面端时，外部服务让渡退出后桌面端停在「已停止」未自动接管的问题。
- macOS 桌面版首次读取或写入系统钥匙链前，现会先在程序内弹窗说明凭证将存储在系统加密钥匙链中，并引导用户在随后的系统授权弹窗中选择「始终允许」（仅在首次成功授权前提示，不会在后续正常启动时重复打扰）。
- 对话右上角「···」菜单新增「导出上下文」弹窗：支持限制导出轮数（一键拉取完整历史）、按需开关元信息/附件清单/思考过程/计划与摘要，以及按类型（读取与搜索、文件改动、终端命令、网页与其他、子代理）和详细程度（仅摘要或含输入输出与 Diff 截断上限）筛选工具调用，实时显示轮数、字数与预估 Token 数并支持折叠预览；支持直接「复制到剪贴板」、「下载 `.md`」或一键「交接给其他 Agent」（自动跳转到新建对话页、附加上下文 `.md` 附件并预填可编辑的交接提示语）（[#971](https://github.com/anywhere-labs/Agents-Anywhere/pull/971)）。
- 修复 Antigravity 对话右侧面板「命令日志」与产物列表折叠时并发拉取导致图标持续转圈的问题（现改为点击展开后按需加载，并支持失败重试）；修复同一进行中回合里前面已经结束的思考步骤仍持续显示「正在思考」的问题（后续工具或回复开始后立即切换为「想了一下」并自动收起）；修复非 Git 仓库目录触发 `git diff --cached` 报错的问题，同时将右侧「改动」面板的 Git 执行失败改为简洁的「Git 集成失败」卡片（支持点击展开完整原因与复制）；优化移动端与网页切回前台时的即时自动重连，并在顶栏正下方新增居中悬浮状态胶囊（统一收拢重连中、已恢复、断线报错、设备离线、目录缺失、历史加载失败及上滑看历史时的待审批跳转提醒，并在工作台全局共用）（[#970](https://github.com/anywhere-labs/Agents-Anywhere/pull/970)）。
- 修复端口预览连接本地开发服务器时 WebSocket（如 HMR 热更新、实时连接）无法建立的问题，并缩短预览首次打开的等待时间；自托管部署同时新增独立通配符证书续签方案（`docker/v3/compose.preview-wildcard.yml`，默认适配火山引擎 DNS 并与 Caddy 共享只读挂载卷自动热重载），消除每次新建预览子域名时现场签发证书的耗时（[#969](https://github.com/anywhere-labs/Agents-Anywhere/pull/969)）。
- 设备名称与设备标识色现已持久保存到本机设备并双向同步至云端控制面，换浏览器、换设备或设备离线时也能保持一致；首次引导新增独立的「命名与选色」步骤（带侧边栏实时预览），登录后开启远程控制弹窗也支持直接确认和修改设备名称与标识色。
- 优化对话界面渲染与滚动性能：移除底栏多层模糊改用轻量透明度渐变，在「设置 › 通用」新增「顶栏模糊效果」开关（关闭后仅显示透明度渐变以降低 GPU 开销）；对高频流式消息推送做按帧合并，隔离对话页顶栏、输入框与闲置侧边面板的无关重渲染，消除滚动锚定与虚拟化列表的同步回流，并拆分活跃步骤计时器与节流未闭合代码块的实时高亮。
- 简化对话页顶栏：取消点击标题直接重命名（统一从右上角「更多」菜单进入重命名），移除顶栏右侧冗余的设备名与项目名文字，改为与侧边栏一致的「Agent 图标 + 设备标识色圆点」区分所属设备。
- 修复 Windows 桌面端在展开右侧工具/Orches 分栏时，中间聊天栏顶栏按钮仍错误留出右侧窗口控制键空白而向左偏移的问题，并同步清理窄屏底部抽屉中多余的右侧留白。
- v3 桌面端启动时会自动登记本机安装信息，供 DSH 中的 Agents Anywhere 插件识别桌面端安装与运行状态。（[#958](https://github.com/anywhere-labs/Agents-Anywhere/pull/958)）
- 桌面端安装包现已内置 `frpc`（覆盖 macOS、Windows 与 Linux），开启端口预览时不再因本机未安装 `frpc` 而启动失败；独立 CLI 在缺少 `frpc` 时也会给出明确的安装与 `AA_FRPC_BIN` 配置提示。
- 桌面端安装包现已内置原生 Go 版 `orches` 二进制并支持一键将 `orches` 与 `aa-connector` 安装到本机系统、自动升级旧版 Electron 封装脚本以及同步官方 Agent Skill 到已安装 Coding Agent 目录，并在 macOS 主窗口与内置侧边浏览器启用原生弹性回弹滚动。
- 修复桌面端更新下载超时或重置数据时卡在「下载中」或残留过期安装包的问题：启动与版本切换时自动清理旧下载文件，恢复出厂设置前立即中止进行中的下载，同步修复托盘菜单频繁重建、侧边浏览器刷新/崩溃后视图残留、代理请求首包无限挂起与退出竞态。
- 修复电脑休眠唤醒后桌面端实时连接与自动更新检查停滞的问题：唤醒时同步唤醒前端断线重连退避并立即补检超时更新；修复自动更新安装失败后残留退出状态并停掉本机 Connector 的问题，调整 `/healthz` 检查早于更新源拉取以即时生效服务端下发的更新地址；修复刷新页面后深度链接丢失、外部跳转重复投递及退出前窗口位置未落盘的问题。
- 修复 Desktop 点击「退出登录」后看似无反应的问题，并在退出登录时自动从账号设备列表中注销本机、清理本地绑定并返回离线模式；移除账号菜单与设置页中的「上线 / 下线」按钮，统一为「允许远程控制此设备」和「使用端到端加密」两个开关，同时修复远端设备被删除或吊销后再次开启远程控制报内部错误的问题，并将桌面端浏览器登录轮询间隔缩短为 1 秒。（[#922](https://github.com/anywhere-labs/Agents-Anywhere/pull/922)）
- 修复桌面端连接本机 Connector 失败后一直显示「启动中」的问题，现在会显示错误并自动重试。（[5380aab7](https://github.com/anywhere-labs/Agents-Anywhere/commit/5380aab7c93c9683f65c649a5c20b17f78c862cd)）
- Desktop 登录后改为弹出居中的远程访问设置窗口，直接选择是否允许其他设备控制本机以及是否开启端到端加密，首页与设备概览页不再展示底层进程信息；开启上线时自动同步本机已设置的设备名称到远端（未自定义时采用系统设备名）。
- Desktop 的 macOS 状态栏托盘图标改为与 AA v2 一致的单色 `>_` 模板图标（支持 Retina 及明暗状态栏自适应），同时设置页与系统托盘不再提供「停止 Connector」入口，改为仅允许重启或重连本机 Connector，避免意外断开本地连接。
- 桌面端对话右侧面板新增内置「浏览器」标签页：支持多网页标签保活、地址栏输入网址或 `:3000` 这类本机端口快捷直达、一键打开常用本机端口与当前设备的活跃预览、前进/后退/刷新、自适应/平板/手机视口切换、独立开发者工具以及右键检查元素，并采用独立隔离会话与弹窗自动截图替身防遮挡。（[d73f2fa6](https://github.com/anywhere-labs/Agents-Anywhere/commit/d73f2fa692077d6aa007487218d7f801472d8b71)）
- Desktop 安装包自带 Pi 运行环境，第一次启动只需在本地复制，不再下载 Node 和 npm 依赖；准备失败时也不再停在启动页、点「重试」也进不去，Pi 会在第一次使用时再次准备并在会话里提示错误。（[#657](https://github.com/anywhere-labs/Agents-Anywhere/pull/657)）
- 调整 macOS 窗口红绿灯与 Windows 标题栏按钮的垂直位置，与对话顶栏和右侧面板顶栏居中对齐，展开侧栏时顶部的留白同步加宽避免遮挡标题。（[699d2229](https://github.com/anywhere-labs/Agents-Anywhere/commit/699d22297156e46d70e5a9fd4f7f8640a1f1c9ac)）

### 本机连接

- 新增全栈独立的 Alpha 测试通道与 `alpha/` 并行实验区：支持通过 `node scripts/alpha-dev.mjs` 与正式版在同一台电脑和手机上完全隔离并存运行（独立数据目录 `~/.agents-anywhere-alpha`、本地端口 `18941` / `17430`、应用包名与 URL Scheme），提供面向 `alpha.agents-anywhere.com` 的隔离部署栈与一键更新脚本，以及基于三方合并的 `scripts/alpha-sync.mjs` 双向同步工作流与外部 PR 隔离门禁。（[#1273](https://github.com/anywhere-labs/Agents-Anywhere/pull/1273)、[#1274](https://github.com/anywhere-labs/Agents-Anywhere/pull/1274)）
- 补齐非阻塞「Agent 提问」实时提醒与连续独立审批的逐条触发，并在设备端、服务端与客户端引入统一事件去重，避免短时冷却折叠独立审批或因重连、历史回放与分叉会话重复提醒，端到端加密设备继续严格保持无明文红线。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 修复局域网本地直连移除或重配对设备时，尚未完成的旧连接在返回后把已移除设备重新写回连接池与本地记录的问题。（[#1254](https://github.com/anywhere-labs/Agents-Anywhere/pull/1254)）
- 用 `chsh` 更换登录 Shell 后，新建终端会直接使用新的 Shell（例如 zsh 与 oh-my-zsh），与 SSH 登录一致，不再沿用 Connector 启动时的旧 Shell，也无需重启 Connector。（[#1193](https://github.com/anywhere-labs/Agents-Anywhere/pull/1193)）
- 新增「本地直连」与局域网单跳中转能力：在电脑的「设备设置 › 本地直连」（或命令行 `anywhere-cli lan enable`）可按需开启「允许局域网连接」（默认关闭，连接全程端到端加密且首次需扫码或核对 8 位安全码配对），支持自动发现同 Wi-Fi 设备及多网卡 / Tailscale、ZeroTier 等虚拟内网地址自动择优探测；桌面端侧边栏 `+` 菜单支持「添加本地直连设备」（免登录云端账号亦可用），并可在中转主机的「本地直连」页面为每台本地直连设备单独开关「允许远程访问本地直连的设备」（默认开启，支持经由你的云端账号中转或局域网直连控制，严格限制 1 跳且不对协作者开放，同时内置防绕路去重）；侧边栏与详情页清晰区分连接方式（局域网直连以彩色 Wi-Fi 图标标识，云端账号中转以独立彩色中转图标标识），经过中转的设备页与设备设置均提供一键跳转至中转主机的「本地直连」设置；移动端未登录启动页新增「在局域网内使用」单入口模式，扫码连接一台主电脑即可直接控制它和经由它中转的本地直连设备。（[#1136](https://github.com/anywhere-labs/Agents-Anywhere/pull/1136)、[#1137](https://github.com/anywhere-labs/Agents-Anywhere/pull/1137)、[#1138](https://github.com/anywhere-labs/Agents-Anywhere/pull/1138)）
- 端到端加密设备现已放开本机回环外部工具控制（Local MCP）：云端 MCP 与控制面扇出仍严格隔离，不再对服务端暴露任何加密设备数据；需要在本机使用 `orches` CLI 或本地 MCP 工具的用户，可在该电脑的「设备设置 › 外部控制」或通过 `aa-connector mcp on` 单独开启仅限本机访问的开关。
- 优化 `aa-connector login`、`orches login` 与 `aa-connector pair` 的命令行交互体验：登录默认连接官方云端服务、支持裸域名并自动补齐 `/api/control`、在桌面环境自动打开浏览器（支持 `--no-browser`，SSH 与无图形界面下自动跳过）且等待授权不再每秒刷屏；端到端加密配对新增交互式单命令向导 `aa-connector pair`（自动发现或等待新请求、确认允许、展示 8 位验证码并核对批准），同时 `pair allow`/`approve`/`reject` 支持省略唯一配对 ID 与 `--wait`，`pair approve` 默认要求提供 `--code`（或显式 `--yes`）以防误跳过验证码核对。
- 加固 v3 控制面认证、端口预览与 3 节点多 Worker 集群可靠性：刷新令牌轮换、设备码认领/轮询与推送重试晋升改为原子操作，OAuth 登录补齐单次 `state` 校验，为登录/注册/刷新/设备码/MCP OAuth 与按需证书探针补齐限流；修复修改设备名称或模式后旧连接误把在线设备标为离线，以及节点滚动重启时的全量在线态闪断；新增过期端口预览后台自动清理与停用账号拦截，补齐同集群路由 Token 去重与离线/超时自动故障转移，并提供 3 节点高可用 Compose 编排模板（对齐 Postgres 连接池配额与 2 GiB 云盘上传上限）。
- 修复 Connector 端口预览过期或崩溃后残留 `frpc` 持续每 20 秒重连报错、认证失效后仍高频重试 `POST /auth/refresh`（401）以及锁文件竞态、大文件云盘拉取整包入内存、休眠唤醒误杀活跃 Agent 进程等问题：启用 `frpc` 登录失败立即退出并启动清理孤儿进程，401/403 立即清退失效会话，锁文件与 SQLite 初始化改为原子且防锁冲突，文件下载改为流式校验与解密，并把日志/进程扫描改为异步非阻塞写入与有界队列。
- 修复服务端路由控制面调用无超时、离线设备误判及单点故障风险：为全部控制面路由 RPC 补齐有界超时与离线/超时分类（避免误触发熔断），支持多路由并发签发、自动故障转移与多 worker 分布式任务锁（`AA_CONTROL_WORKERS`），同步修复 Redis Pub/Sub 锁内网络阻塞、流写竞态与预热任务异常退出问题，并将默认路由空闲回收时间收紧至 `30s`。
- 修复云端路由重启后本机 Connector 持续复用已失效缓存 Token 导致设备假在线且无法自动恢复的问题：断线重连时始终向控制面重新申请 Token，实时反映底层路由真实连接状态，设备凭证被远端吊销时自动清理本地绑定并切回离线；同步修复 Windows 下管道回退终端启动 `.cmd`/`.bat` 脚本时因缺少命令行解析报 `EINVAL` 的问题。
- 修复多客户端持续在线后实时同步连接耗尽服务端连接池，进而导致全站接口 500、已登录设备在 Web 端显示离线的问题；同步修复设备重连瞬间旧连接延迟断开误将设备标为离线，以及访问离线设备时误触发控制面熔断的问题，并提升服务端与路由默认并发上限。
- 修复端到端加密设备已有配对流程进行中时仍允许并发发起新配对的问题：在当前配对完成、被拒绝或过期前，新的配对请求会被直接拒绝，并在客户端给出明确提示。
- 修复通过 npm 或官方托管安装器（`~/.pi/agent/install`）安装的 Pi 在 Windows 等平台启动时因适配器路径探测失败而出现「ACP connection is closed」的问题。
- 修复 Desktop 登录账号后开启远程控制、切换加密/普通模式、下线或退出登录时，因旧订阅流触发 30 秒等待而长时间卡住的问题，并将上线弹窗的设备列表刷新改为后台执行，启用远程控制可在 1 秒内完成。（[#920](https://github.com/anywhere-labs/Agents-Anywhere/pull/920)）
- 修复 Windows 下通过 npm 或 `.cmd`/`.bat` 封装安装的 Claude Code、Codex、Pi、Cursor 等 Agent 因优先命中无后缀脚本或缺少命令行解析而无法探测与启动的问题，停止时同步清理子进程树；Windows 设备概览页中未安装的内置 Agent（如 Amp、goose、DSH）现已正确归入「未安装」折叠区，点击后展示手动安装指引。（[#909](https://github.com/anywhere-labs/Agents-Anywhere/pull/909)）
- 普通模式（未加密）设备在首次接入云端或从加密模式切回普通模式时，现在默认开启「允许 MCP 外部调度」（加密模式仍始终关闭），仍可随时在本机手动开关。（[81c61e45](https://github.com/anywhere-labs/Agents-Anywhere/commit/81c61e458860c331c4ceb421a374974b1ce32112)）
- AA 插件退出登录前会弹窗确认，并提示退出后本机连接将停止。（[#789](https://github.com/anywhere-labs/Agents-Anywhere/pull/789)）
- 准备 Pi 时会复用本机 Node 22.19 及以上版本（包括 Node 24），不再强制下载；需要下载时，官方源连不上会自动改用 npmmirror，Python 安装源选了镜像的设备会优先使用 npmmirror；Windows 上多个进程同时准备不再报 `Resource deadlock avoided`，而是排队等待；数据目录通过 Junction 挂到其他盘时，不再误报「Node 安装包路径无效」；Node 下载失败时会提示检查网络。（[#657](https://github.com/anywhere-labs/Agents-Anywhere/pull/657)）

### Web 与 Desktop 界面

- 桌面浏览器与桌面端左侧边栏（以及命令面板）新增独立「手机连接」页面（移动端浏览器与原生客户端内嵌页自动隐藏）：展示跨桌面、手机、平板与折叠屏的多设备工作台视觉，提供「已下载，扫码登录」（直调手机扫码登录弹窗）与「扫码下载」（二维码直达官网下载页，支持打开官网与复制链接）两枚主入口，桌面端同步附「局域网直连设置」快捷跳转，并移除底部账号菜单中重复的扫码入口。（[#1283](https://github.com/anywhere-labs/Agents-Anywhere/pull/1283)）
- 上线「用户体验改进计划」（默认开启、按设备与客户端生效）：在桌面端登录后的「开启远程访问」弹窗、全端「设置 › 通用」与设备设置中均以单行紧凑开关配「了解详情」白话弹窗清晰说明收集内容、绝不收集项与本地脱敏/月度轮换匿名编号机制，随时一键关闭即刻停发并清空本地缓存；管理后台同步上线「产品体验洞察」看板，展示客户端版本、Android WebView 版本区间、内置 Agent 热度、连接延迟与稳定性聚合统计。（[#1276](https://github.com/anywhere-labs/Agents-Anywhere/pull/1276)）
- Web 与桌面端新增「Agent 提问」提醒开关（非阻塞提问默认静音，不打断运行）并支持将等待审批、Agent 提问、回复完成、运行出错、提示音与共享动态等偏好在登录后跨设备同步（离线或局域网模式下本机通知照常独立工作）；统一网页本地通知、浏览器离线推送与桌面系统通知的跨通道去重与前后台规则（正在前台查看的当前对话始终静音，切到其他对话遵循「仅在后台时提醒」），并修复桌面端聚焦内置侧边浏览器时被误判为后台而重复弹出系统通知的问题。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 修复 Web 端账号切换、Orches 协作与设备管理的多处状态一致性问题：切换账号或退出登录后在途令牌刷新不再把当前账号顶回旧账号或重新写回已退出的账号；Orches 工具审批改为精确匹配当前会话与请求 ID，不再跨会话误批，删除运行中的 Orches 对话或切换账号后不再被晚到的任务回写复活（手动停止仍保留部分回答）；Agent 一键更新与重启不再把未知版本伪造为最新版本或把启动失败误报为重启成功，并按设备与 Agent 隔离批量/单项检查序号、自动过期检查缓存与解耦安装后刷新失败；同步修复设备项目快照回写、已关闭端口预览被晚到事件复活、文件树展开子目录切换「显示隐藏文件」时旧结果覆盖，以及网页通用桌面版下载入口指向历史 `beta.9` 而非发布列表的问题。（[#1257](https://github.com/anywhere-labs/Agents-Anywhere/pull/1257)）
- 设备页与 Agent 设置中的更新失败提示现在会直接展示更新命令输出的首行原因（例如 `Could not detect the Codex installation method…`），完整输出仍可在更新日志中展开查看；由 ChatGPT 桌面端或 Codex 应用管理的内置 Agent 会显示对应的更新指引，不再出现必定失败的更新按钮。（[#1240](https://github.com/anywhere-labs/Agents-Anywhere/pull/1240)）
- 优化 Web 与 Desktop 顶栏柔和边缘（渐进模糊）视觉与滚动体验：主对话、Orches 阅读/会话页与移动端收起顶栏升级为静态缓存的三层光学模糊（0.65px 细纹柔化 + 2px 主体模糊 + 30px 环境晕染）配浅深主题校准的 sRGB 渐变底色，消除文字滑入顶栏时的锐利重影并在顶栏下沿约一行正文内恢复清晰可读；云盘、设备、端口预览、管理后台及右侧 Orches 面板采用更紧凑的轻量两层柔和边缘，终端与编辑器保持优先可读，底部输入框仍零模糊；列表处于顶端（或内容未超出首屏）时首行保持完全清晰并在前 16px 滚动内平滑启用软边缘（已滚动到底部的会话首帧即生效、无闪跳），同时保留设置开关、Desktop 失焦回落、无 `backdrop-filter` 浏览器纯渐变回退与移动端内嵌页顶部去重隔离。（[#1245](https://github.com/anywhere-labs/Agents-Anywhere/pull/1245)）
- 打磨设备页（「概览」「终端」「文件与 Git」「预览」）及对话首屏加载体验：统一「终端」为无套娃单卡双栏布局、收窄「终端」与「文件与 Git」默认左侧栏宽度并支持分隔线拖拽调宽及全屏模式（全屏时可继续收起侧边栏并通过顶栏右上角按钮退出全屏）；将「预览」整合为按端口排序的统一开关列表（开关旁直达预览链接，手动添加与端口范围收进弹窗）；消除设备「概览」Agent 列表从缓存到加载完成的行高跳动；对话加载新增骨架屏并先预拉超过一页再一次性贴底显示，Web / Desktop 上滑历史消息改为松手且速度归零后再插入（顶部提示「松手加载更多」），同时修复切换对话导致原对话草稿附件与预览缩略图失效的问题。（[#1227](https://github.com/anywhere-labs/Agents-Anywhere/pull/1227)）
- 修复 Markdown 预览与对话中中文/Unicode 页内锚点（`#标题`）、无 `href` 的 HTML 锚点标签（`<a id="...">`）与原生 HTML 相对/本地链接被误拦截显示 `[blocked]` 的问题，支持渲染 ```` ```carousel ```` 轮播代码块（含切换与一键展开全部），并在点击远程设备对话或 Markdown 中的 `localhost` / `127.0.0.1` 链接且服务端已开启端口预览时，弹窗询问一键开启私密端口转发并默认在右侧工作区浏览器打开（移动端直接跳转外部浏览器）。（[#1226](https://github.com/anywhere-labs/Agents-Anywhere/pull/1226)）
- 修复对话输入框未能应用连续圆角（`superellipse`）且圆角半径被压缩导致右下角发送按钮与外框不同心的问题：恢复多行富文本输入框的连续圆角曲率，并按发送按钮尺寸与内边距精确校准外框圆角，使其在支持连续圆角与不支持的浏览器上均呈现同心贴合效果。（[#1224](https://github.com/anywhere-labs/Agents-Anywhere/pull/1224)）
- 优化首次启动引导欢迎页视觉布局，并将 DeepSeek Harness（DSH Next）下载入口统一改为打开官网：欢迎页隐藏左上角小号标志并在「欢迎来到」下方以手写体展示 `Agents Anywhere`，右侧 MacBook 预览向右延展并在左下角叠放 iPhone Duo 界面预览（窄屏自动居中回落）；引导页与安装弹窗点击下载 DeepSeek Harness 时现直接打开 `dshdesktop.cn` 官网。（[#1218](https://github.com/anywhere-labs/Agents-Anywhere/pull/1218)）
- 优化全端对话中用户消息气泡的圆角形态与共享对话排布：单行用户消息（含排队中消息）现在显示为胶囊形态（Pill），多行用户消息采用更柔和饱满的大圆角并与单行胶囊自然衔接（窗口缩放或横竖屏切换时自动切换无跳动）；在共享设备或多人协作对话中，来自他人（包括设备主在本地终端/IDE 发起的历史消息）的消息统一显示在屏幕左侧并标注发送人，自己发出的消息（含乐观发送中与多端发送）保持右侧对齐。（[#1202](https://github.com/anywhere-labs/Agents-Anywhere/pull/1202)、[#1228](https://github.com/anywhere-labs/Agents-Anywhere/pull/1228)）
- 全面治理 Web 与桌面端界面一致性与布局瑕疵：将「设备设置」跨层提示卡、模型网关卡片/编辑器/应用矩阵、同步加密（PIN）、更新日志、添加设备、跨设备配对、云盘短链、导出上下文与 Codex 指令卡片统一为无边框极简色阶与标准字号，消除残余硬编码色值与孤立图标底框；修复「恢复出厂设置」弹窗在常规桌面高度下底部按钮被裁切及嵌套弹窗浅色缺少暗化遮罩层次的问题；修复分享邀请页在网页浏览器中误显绿色锁（严格遵守浏览器灰锁、桌面端绿锁规则）与法律条款页顶部品牌标志底部被裁切的问题；将工作台顶部重连状态胶囊移至桌面端顶栏居中安全区以避免遮挡 `/orches` 解锁条与 `/admin` 切换按钮；收紧「用户管理」操作列为「详情」与更多菜单消除 1440px 下横向溢出，并区分 `⌘K` 命令面板中两条 Orches 入口文案及统一钥匙链提示人称。（[#1199](https://github.com/anywhere-labs/Agents-Anywhere/pull/1199)）
- 修复桌面端、网页端与移动端（iOS / Android）对话界面中的滚动跳动与闪烁问题：消除流式代码块周期性黑白频闪、长回复跨越分段/步骤阈值时闪烁重绘、输入框增高或步骤收起后滚动错位、运行中发送排队/插话消息闪现跳动及断线重连截断已翻阅历史记录的问题；同时显著减少 iOS/Android/Web 向上回翻长对话时因虚拟列表卸载丢失子块精确高度、未测量块在惯性滑动中途展开、折叠/展开提示词与内嵌图片重挂载高度重算以及脱离吸底瞬间的锚点空窗导致的画面向下跳动，并确保无论当前浏览位置在哪，发送消息都会平滑滚动至对话最底部。（[#1198](https://github.com/anywhere-labs/Agents-Anywhere/pull/1198)、[#1229](https://github.com/anywhere-labs/Agents-Anywhere/pull/1229)）
- 在「安装 Agent」弹窗底部恢复「已经装好了？」程序路径填写区域：支持输入完整路径（支持 `/`、`~` 与 Windows 盘符路径）并在设备上校验可执行性后立即生效，使安装未找到程序时的「填在下面」引导形成闭环。（[#1195](https://github.com/anywhere-labs/Agents-Anywhere/pull/1195)）
- 重构桌面端外部链接登录确认页与非官方更新提示弹窗的界面样式，采用无边框摘要卡片与克制的语义提示层次，去掉重复的「非官方服务」标签并统一全宽按钮排版，同时修复页面加载时的状态闪烁。（[#1188](https://github.com/anywhere-labs/Agents-Anywhere/pull/1188)）
- 修复移动端内嵌工作区文件列表与文件预览中点击「下载」无响应的问题，改为调用原生下载与系统分享保存流程。（[#1181](https://github.com/anywhere-labs/Agents-Anywhere/pull/1181)）
- 优化对话与 Markdown 文件预览中的表格排版与移动端交互：改用单层圆角细线卡片与清晰的深浅色表头底色，消除双层边框套娃与长路径/代码挤压中文列的问题；新增左右边缘渐隐与滑动提示、移动端一键复制表格（走原生剪贴板与触感反馈）；同时修复 Android System WebView 144+ 下工作区弹窗内按住表格无法上下滚动文档的滚动链阻断问题，并新增横向滚动手势锁定信号以配合移动端侧边栏抽屉避让。（[#1178](https://github.com/anywhere-labs/Agents-Anywhere/pull/1178)）
- 对话里新建或修改文件的改动块现在按文件语言显示语法高亮。（[#1148](https://github.com/anywhere-labs/Agents-Anywhere/pull/1148)）
- 修复移动端嵌入设备页中对话操作菜单仍残留旧「删除」入口且确认弹窗标题显示未插值模板字符串、点击后报错失败的问题，与全端统一改为可撤销的「隐藏对话」。（[#1168](https://github.com/anywhere-labs/Agents-Anywhere/pull/1168)）
- 修复手机端 Web / PWA 浏览器中按软键盘回车键直接发送消息、无法换行的问题：触屏与移动设备下回车键现默认插入换行并同步标注软键盘 `enterKeyHint="enter"`（外接物理键盘仍可通过 `⌘/Ctrl+Enter` 发送），桌面端保持 `Enter` 发送、`Shift+Enter` 换行不变。（[#1169](https://github.com/anywhere-labs/Agents-Anywhere/pull/1169)）
- 修复并升级全端（Windows / Linux / macOS）终端复制与粘贴交互：统一采用类 Windows 终端的智能右键——选中文本时右键立即复制并取消选中、空白处右键直接粘贴（关闭左键划选自动覆盖剪贴板，按住 `Shift + 右键` 可呼出包含「全选」「清空终端」的右键菜单）；恢复 `Ctrl+V` 透传给终端（不破坏 Vim / 命令行程序控制键），Windows 与 Linux 快捷键粘贴走 `Ctrl+Shift+V` / `Shift+Insert`（复制走 `Ctrl+Shift+C` / `Ctrl+Insert`），macOS 继续支持 `⌘C` / `⌘V`；桌面端同步放行受信任应用内剪贴板读取并补齐主进程剪贴板桥接，浏览器权限受限时明确提示对应快捷键。（[#1164](https://github.com/anywhere-labs/Agents-Anywhere/pull/1164)）
- 优化多处发布前界面与引导细节：移除 Orches 介绍页底部的实验性旧助手引导块（仍保留「设置 › 开发者选项」中的开关，并修正历史直链提示的跳转目标至开发者选项）；改写桌面端「恢复出厂设置」说明与清单，明确告知仅清除本应用自身数据、不会触碰已安装的 Agent（如 Claude Code、Codex）与项目文件；模型网关「应用到设备」弹窗现自动过滤设备上已停用的 Agent，不再默认展示或误选已停用的工具。
- 修复侧边栏文件、图片、Markdown 内嵌图、子代理附件与云盘预览的手动刷新缓存失效问题：在文件预览、文件浏览器、改动页未跟踪文件、子代理侧栏、对话图片/附件预览与云盘预览中补齐手动刷新按钮及标签页右键「刷新」入口，手动刷新或重载对话时会一并清除前端预览缓存与附件图片缓存并强制向设备/云端重新拉取最新内容，同时为 Markdown 内嵌设备图片补齐后台变更校验与失败重试按钮。（[#1154](https://github.com/anywhere-labs/Agents-Anywhere/pull/1154)）
- 修复移动端对话与右侧工作区打开相对路径文件时误拼接到用户主目录导致「文件加载失败」的问题，并支持自动修复此前已保存的相对路径标签页与 Markdown 预览内链；调整右侧面板悬浮状态胶囊定位，避免报错提示遮挡文件名与工具栏按钮；同时修复移动端云盘在文件详情页点击「传输任务」标签无响应的问题。（[#1136](https://github.com/anywhere-labs/Agents-Anywhere/pull/1136)）
- 全面审校 Web / Desktop 界面文案与帮助中心文档：统一采用克制、直白的界面表达（修正设备上线弹窗与隐私条款说明、清除多处残留工程术语与旧称「模型凭据」/「Connector CLI」）；帮助中心新增「本地直连（局域网模式）」（`/help/local-direct`）与「谁能看到你的数据」（`/help/security/boundary`）专题页，修正标准保护与端到端加密的云端数据边界及协议说明（`AES-256-GCM`）、Antigravity / WorkBuddy / Kilo Code / Oh My Pi 等 19 款内置 Agent 与 13 款模型网关直写支持说明，补齐云盘短下载链接、新建文件夹、Orches CLI 提效参数与移动端最新特性文档，挂出独立 DSH 桥接插件仓库入口，并重截最新的「设备设置」（含本地直连与分享）和「模型网关」（含 Tokens Anywhere 余额）深浅色配图。（[#1125](https://github.com/anywhere-labs/Agents-Anywhere/pull/1125)、[#1136](https://github.com/anywhere-labs/Agents-Anywhere/pull/1136)）
- 优化「同步加密（PIN）」、「模型网关」与「授权应用」设置页体验：移除「同步加密（PIN）」与「模型网关」页签内的重复标题；用直白对比说明「标准保护」日常使用同样安全以及开启同步加密（PIN）的适用场景、保护范围与忘记口令无法找回的代价；重构「模型网关」主页面为内容优先的全宽配置卡片与统一底部同步状态栏；修复「模型网关 › 应用」弹窗及设备 Agent 模型页受后台设备心跳触发反复刷新与跳动的问题，改为进入时获取一次快照并支持手动刷新；修复「授权应用」列表长期堆积过期与已撤销 `Orches CLI` 授权记录的问题（服务端自动过滤已过期/已撤销授权并按机器复用客户端标识与覆盖续期，前端同步仅展示当前生效授权及时间信息）。（[#1120](https://github.com/anywhere-labs/Agents-Anywhere/pull/1120)）
- 修复输入框 `@` 引用菜单受后台状态刷新影响导致反复跳动、键盘方向键无法选择或按 `Esc` 后自动弹回的问题，并消除设备心跳、切换右侧边栏标签页、打开未读对话、置顶/重命名对话与修改设备名称或标识色等无关操作引发的全局对话列表刷新与 `⌘K` 命令面板跳动。（[#1128](https://github.com/anywhere-labs/Agents-Anywhere/pull/1128)）
- 设置「通用 › 对话与发送」新增独立的「侧栏子代理展开程度」选项（精简 / 紧凑 / 标准 / 详细，默认为最高档「详细」），与主对话「展开程度」互不影响；移动嵌入端侧栏同步默认「详细」并支持通过桥接偏好下发覆盖。
- 新建对话时首句仅作临时预览，反重力、DSH 等 Agent 生成标题后，侧边栏和对话页会自动更新。（[#1074](https://github.com/anywhere-labs/Agents-Anywhere/pull/1074)）
- 重构全局设置与设备设置架构并全面打磨中英双语文案：
  - 全局设置按「此应用（仅本端）」与「账号与云端（跨端同步，未登录时整体隐藏）」清晰分组，移除与设备设置重复的「本机」页签、将更新日志内嵌至「关于」页、合并云盘与端口预览至「云端服务」、将账号级云同步口令唯一收口到「同步加密（PIN）」，并新增「高级」与「开发者选项」页签。
  - 在「此应用 › 通用」、「同步加密（PIN）」、「Orches 编排」与「授权应用」底部新增跨层直达路牌，点击一键关闭全局设置并跳转打开对应设备的「设备设置」目标页签；命令面板（`⌘K`）同步支持直接搜索「端到端加密 / 外部控制 / 空闲休眠」等设备设置入口。
  - 开启远程访问弹窗取消对端到端加密的单边「推荐」标记，采用结构对称的「标准保护」与「端到端加密」双卡片呈现各自的便利、保障与代价；全端设置、设备与对话界面统一改用直白克制的表达，清理工程黑话与残留硬编码中文。
- 修复 iOS 独立 PWA 下点击左侧边栏对话条目可能无响应的问题：为移动端侧栏抽屉补齐跨轴手势隔离避免短列表或轻触微抖触发 `touchmove` 拦截点击、在移动端禁用对话与项目行原生 `draggable` 拖拽干扰、将侧栏内的重命名/删除/项目/配对弹窗移出移动端模态抽屉外以避免嵌套模态锁死，并为抽屉关闭过渡与路由切换补齐指针放行与自动收起。
- 右侧边栏标签页全面支持多端实时原子同步（新建、切换视图、关闭、批量关闭、拖拽排序与内置浏览器地址同步），仅同步标签页构成数据与排列次序，各端当前聚焦的标签页、侧边栏开关与宽度保持完全独立；内置浏览器同步到远端客户端时，若地址指向目标设备本地回环端口（`localhost` / `127.0.0.1`），已有端口转发时自动沿原路径打开，未开启时展示端口转发引导卡并支持一键「开启端口转发并打开」。
- 补齐跨平台用户消息与审批回复来源标识：桌面端、桌面网页端、手机网页端、iOS、Android、CLI 与 MCP 发送的消息或审批回复会在其他平台上自动标注来源平台（如「桌面端」「网页端」「网页端（手机）」），同一平台发送的消息自动隐藏来源标注。
- 修复思考内容在流式输出时淡入动画意外消失的问题：仅在切入并恢复已有大量输出的运行中会话时跳过首屏已有内容的逐字回放，新建对话、打开空闲对话及实时新生成的思考与回复块均保持顺滑的流式输出动画。
- 新建对话页面现会在每次选定设备、Agent、工作目录或模型/思考强度/权限等配置项后立即持久化，无需等到实际创建对话；下次进入或刷新新建对话页时自动沿用最近一次选中的默认选项。
- 打磨首次引导、右侧边栏标签栏、移动端输入框折叠与运行中会话首屏体验：首次引导欢迎页移除底部 Agent 列表，顶栏左上角「Agents Anywhere」字标对齐至与主界面左侧边栏完全一致的位置与字号；设备命名页移除多余的「侧边栏显示效果」预览框；账号已登录卡片移除「已连接」文字胶囊，仅保留简洁的绿色对勾；消除右侧边栏顶部标签栏切换时的横跳与新标签页重挂抖动；移动端或窄屏输入框优先将权限菜单折叠为单个图标以尽量保留模型菜单，仅当仍放不下时一并折叠模型菜单并更换为横向滑块设置图标；切入已有大量输出的运行中会话时首屏内容直接完整呈现，不再逐字回放漫长的流式淡入动画。
- 修复多题交互问卷在倒数第二题点击「下一步」时跳过最后一题直接提交的问题，并确保非最后一步在输入框按回车只切换到下一题而非提前提交；同时移除右侧边栏外层多余留白，让侧边栏浏览器、终端、文件预览、文件树与改动/子代理面板紧贴边框与底边铺满可用空间。
- 默认设备名称不再使用「This Computer」占位文本：桌面端与首次引导命名步骤会自动读取本机真实系统设备名（macOS 电脑名或主机名）作为输入框默认值，并在点击保存/下一步时持久化写入设备配置。
- 补齐 PDF 与 HTML 预览并打磨首次引导与通用设置：修复桌面端 `app://` 协议 CSP 拦截内联 PDF 预览及点击外部打开无反应的问题，云盘与设备 PDF 统一支持内联预览与调用系统默认 PDF 应用打开（Web 端新标签页打开）；新增 `.html` / `.htm` 文件的隔离沙箱预览（支持预览/源码/编辑切换、脚本开关、刷新、全屏放大及本机默认浏览器打开，严禁访问宿主源与本地密钥）；同步移除欢迎引导「账号已登录」卡片中的原始服务地址与登录远程访问弹窗中重复的设备名/标识色表单，并修复「设置 › 通用」中「运行中发送方式」按钮未翻译成中文且挤窄左侧文案的问题。
- 全面优化左右侧边栏与子代理面板的性能与布局：侧边栏子代理详情改用与主对话一致的展开程度设置，并补齐自动跟底滚动与「回到底部」按钮；为单轮内超长步骤列表、多段长回合、子代理时间线、文件浏览器目录树、改动/Diff 文件与代码行列表、新标签页搜索/概览（子代理、后台任务、任务日志与计划列表）、Orches 关联会话与工作区文件列表，以及左侧边栏展开后的大量项目/会话列表全面接入虚拟化渲染；同时将侧边栏新标签页的工作目录地址栏移至「最近打开的文件」之后，并将本机目录的打开图标升级为带「在文件管理器中打开」文案的线框胶囊按钮。
- 对话暂停、清单为空或所有步骤完成时，输入框上方会隐藏待办按钮，未收到进度时只显示「待办」，不再显示「待办 0/0」，展开后可查看实际进度。（[#1071](https://github.com/anywhere-labs/Agents-Anywhere/pull/1071)）
- 对话侧边栏概览将「命令日志 / 任务日志」移至最下方，避免遮挡「本对话改动」与「后台任务」，对话与 Orches 侧边栏顶部标签栏改为全宽显示，滑动时标签可移到右侧悬浮按钮下方，标签页的关闭按钮保持可见。（[#987](https://github.com/anywhere-labs/Agents-Anywhere/pull/987)）
- 修复在局域网非 `localhost` HTTP 等无 WebCrypto（缺少 `crypto.subtle` 与 `crypto.randomUUID`）环境下发送消息、新建对话、打开侧边栏标签页或执行 OAuth PKCE / MCP 授权校验时直接报错崩溃的问题：UUID 生成与纯 SHA-256 计算自动平滑降级，真正需要端到端加密（AES-GCM / 加密云同步）的场景改为给出明确需启用 HTTPS 或 `localhost` 的提示。
- 统一 RPC 直传与直下上限为 10 MiB，并全面优化大文件与附件传输：
  - 设备文件直下与内联媒体预览上限统一下调至 10 MiB，超过 10 MiB 的文件在预览顶栏、二进制/超大文件卡片以及文件浏览器的右键和更多菜单中自动将「下载」切换为「转存到云盘」（未开启云盘时展示明确提示），设备转存云盘同步升级为设备端直传对象存储，突破原有 256 MiB 浏览器中转上限并支持直传至当前账号云盘单文件上限（默认 2 GiB），完成后支持从提示一键打开云盘文件。（[#984](https://github.com/anywhere-labs/Agents-Anywhere/pull/984)）
  - 聊天附件 RPC 直传上限同步统一为 10 MiB（兼容旧版 Connector 上报的 5 MiB 上限），修复 5–10 MiB 历史图片附件重开对话时缩略图无法分片回显的问题；浏览器端非加密大附件与云盘网页上传改为 4 MiB 分片流式校验加原生文件直传（避免 1–2 GiB 大文件撑爆内存），并为设备端云盘拉取补齐按文件大小伸缩的 2–30 分钟长超时与移除附件时即时取消上传。
- 优化侧边栏与设备页中项目和会话的拖拽排序反馈：拖拽时不再用整行外框提示，改为在目标上方或下方间隙显示清晰的水平落点横线（带起始圆环，自动淡化正在拖拽的条目、过滤无实际移动的落点并阻止跨置顶分区误放）。
- 全面升级侧边栏与设备页文件预览体验与性能：
  - **加载与缓存优化**：打开文件前先检查修改时间与大小，未改动文件直接命中本地缓存，已知二进制文件直接展示下载卡片不再白拉大块内容；大代码文件自动启用虚拟滚动与语法高亮保护避免卡顿；切换侧边栏标签页保留文件树展开状态、滚动位置与未保存草稿；媒体文件自动分片读取（上限 10 MB，超大文件可一键转存到云盘），超 1 MiB 文本文件支持底部「继续加载」分页续读。
  - **阅读与定位**：代码预览新增固定行号、点击高亮行、自动换行、全文复制、文件内查找（`Cmd/Ctrl+F`）、相对路径展示与分类文件图标；点击对话中的文件行号引用可直接定位并高亮对应行；Agent 修改已打开文件时自动无感刷新（编辑中则弹出变更提醒而不覆盖草稿），加载失败统一接入悬浮状态胶囊。
  - **富格式预览**：修复 `.svg` 无法预览的问题并支持预览/源码/编辑切换；图片查看器新增缩放、适应窗口、1:1、棋盘格透明底纹与尺寸显示；新增原生音视频预览、PDF 移动端「新标签页打开」入口、CSV/TSV 表格预览、JSON 可折叠树与格式化视图，以及 Markdown 文档自动加载本地相对路径图片。
- 对话输入框的上下文用量弹窗新增「压缩上下文」快捷按钮：当当前 Agent 支持 `/compact` 时在进度条下方展示，桌面端仍支持悬停查看、桌面与移动端均可点击展开触发（同步兼容 ACP Agent 的 turn 型 `/compact` 指令，且不会误带草稿附件）。
- 修复移动端从对话点击文件或云盘链接进入预览时的视口跳动问题：站内文件/云盘链接改用按钮语义并为侧边栏预览内嵌 Markdown 补齐链接上下文，移动端预览抽屉同步跟随 `visualViewport` 高度；同时为 Web 与 Desktop 端所有主页面及侧边面板滚动容器补齐 `scrollbar-gutter` 预留，消除在无滚动条与有滚动条页面间切换时的水平轻微漂移。
- 在主对话界面输入框上方（「滚动到底部」按钮同一行）新增默认收起的悬浮待办胶囊（`待办 n/n`，点击向上浮出任务清单卡片，支持 `Esc`/点击外部关闭与实时进度同步），同时下沉支持 Google Antigravity 的 `update_steps` 工具（含 `failed` 失败态、实时流与历史/落盘回放），并与 Claude Code 的 `TodoWrite` 及通用 ACP `plan` 统一复用 AAP `checklist`；消息流中的 `update_steps` / `TodoWrite` 折叠为「更新任务步骤 n/n」精简单行，展开直接显示结构化清单而非原始 JSON。
- 为对话右侧面板同步流（命令日志/产物/清单与单条子代理流）、设备页连接与设备实时日志流补齐自动指数退避重连与前台唤醒恢复；同时推出分层悬浮状态胶囊（主工作区统一合并、右侧面板独立挂载），将右侧面板、设备页、新建对话、Orches 助手及管理后台的各类页面/连接/离线/未配对提示统一升级为顶栏下方居中悬浮的毛玻璃状态胶囊（支持自动重连进度、点击展开原因复制与一键重试），移除页面中杂乱的 inline 红框报错条，并精简新建对话界面中「正在向设备查询 Agent」「加载中」「正在开始对话」等与现有旋转图标和输入框提示重复的冗余状态文字。
- 优化对话首屏历史自动补全与异常设备标识：进入存在更早历史的对话时，若首帧消息不足以铺满当前视口并触发滚动，会自动向前补载历史消息直至首屏铺满且可滚动（避免停留在半空且无法上滑翻页的状态）；存在连接/状态读取/加密通道错误或会话拉取超时的工作设备，现会在侧边栏与设备选择器中的设备名后显示醒目的红色错误图标（悬停可查看具体原因），不再仅靠易与琥珀色设备标识混淆的黄点提示。
- 优化侧边栏项目交互：当前打开对话所属的项目行现在会始终显示右侧的「更多」与「新建对话」操作按钮（不再需要悬停才出现）；项目下的对话列表、展开/收起更多会话以及侧边栏分组展开收起现均配备平滑高度与淡入淡出过渡动画，并遵循系统的「减少动态效果」设置。
- 修复 Windows 桌面端打开左上角搜索（`Ctrl+K`）时弹窗被居中避让样式下推到下半屏并截断底部的问题，顶部锚定弹窗现恢复靠上显示并在矮窗口下自动避开系统标题栏与自适应滚动。
- 优化移动端与 PWA 滚动、键盘视口与防侧滑返回体验：彻底修复内容不满一页的对话页、空态与顶栏在移动端拖动时触发整页弹性回弹的问题，补齐 `visualViewport` 软键盘自适应、全屏安全区（`safe-area-inset`）与 PWA 元数据；在移动端与独立 PWA 下将站内路由跳转改为单层历史栈（用 `replace` 替代 `push`），从根源防止 iOS 边缘侧滑误退，同时地址栏始终保留真实路径以支持刷新留在当前页与直接复制分享链接；桌面端保持正常浏览器前进/后退并通过水平防过滚兜底屏蔽触控板双指误退。
- 修复开启 macOS 弹性滚动后，对话界面展开右侧栏或滚动侧边栏时整个对话界面跟着晃动的问题，各可滚动分栏现各自保持独立弹性回弹且不再带动整窗。
- 优化「添加设备」「配对设备」弹窗与 Orches 着陆页中的命令行指引：官方云端默认展示简洁的 `aa-connector login` / `orches login`（自托管自动隐藏 `/api/control` 后缀），无图形界面配对指引改为可一键复制的 `aa-connector pair`、`aa-connector pair allow` 与 `aa-connector pair approve --code <验证码>`，不再要求手动复制长配对 ID。
- Orches 页面默认展示全新的 Orches CLI 介绍与接入着陆页，内置对话式「Orches 助手」调整为「设置 › Orches」中的「实验性 · 测试中」可选开关（默认关闭，开启后直接替换 Orches CLI 页面为助手工作台）；同时重构顶栏与输入框底部渐进模糊曲线，消除深色气泡滚过顶栏时的明显过渡边界，并修复桌面端窄屏下顶栏拖动区遮挡导航与搜索按钮的问题。
- 修复打开「设置」弹窗触发高频死循环请求、登录态失效后持续刷 401/SSE 重连、心跳刷新反复重置端口转发与管理后台未保存表单以及 OIDC 刷新期间 `/auth/me` 瞬断丢失新 refresh token 的问题：稳定账号与设备状态引用，鉴权失效/会话不存在时立即停止轮询与流订阅，为 Agent 登录/准备与配对轮询补齐取消与退避上限，并串行化本地偏好设置写入以防止并发覆盖。
- 修复设备页、云盘页与端口预览页顶栏被顶部渐进模糊层遮挡的问题，同步修正会话页与 Orches 顶部提示条位置及窗口缩放下的红绿灯避让；全站统一区分「加载中」「连接/请求失败（提供重试按钮）」与「空数据」三态，避免设备连接超时、云盘读取或管理后台接口异常时误显为空列表、假状态或覆盖编辑内容；修复页面监听器、`IntersectionObserver`、图片预览 `blob:` URL、隧道连接与 Orches 切换账号时的多处前端资源泄漏。
- 修复 Web 与 Desktop 长连接及多标签页稳定性问题：改用动态凭证源避免 4 小时路由/隧道 Token 到期时强行切断活跃连接，修复并发 401 刷新互相覆盖、代理将过期连接掩盖为 `1006` 无法自愈以及终端附着未处理吊销与续期的问题；修复 Orches 事件流正常关闭时的零延迟死循环与多标签页被驱逐时的重连风暴，并新增跨标签页登录态同步、网络恢复即刻重连以及持久化 OIDC 登录状态（不再因桌面端重载丢失）。
- 修复账号套餐与权益（设备上限、云盘配额、端口预览权限等）未随登录实时刷新或被本地旧缓存覆盖的问题：每次通过 OAuth 登录、设备码授权、刷新会话或打开「设置」时都会直接从上游 OAuth 拉取并覆盖最新权益（支持降级与清空），不再被旧 Token 反写或因缓存过期回退，且客户端本地不再持久化或写死权益数值。
- 重构输入框模型与对话模式选择器：模型入口与思考强度合并为滑条上方的一行，模型列表与对话模式（如 DSH 的「Agent 模式」，位于「订阅用量」下方）均默认折叠，桌面端点击后从主卡片左右侧展开、移动端切换为带返回的二级页，不再拉长浮窗；下拉菜单、右键菜单与浮层统一改用实色背景，移除半透明模糊以消除闪烁与性能开销。
- 修复移动端浏览管理后台各页面时因图表间距、宽表格或固定宽度筛选栏导致页面整体可横向滚动的问题，以及移动端点击附件图片预览时图片向右偏移、底部路径与关闭按钮被裁切的问题。
- Windows 桌面端顶栏按钮不再弹出遮挡系统标题栏控件的悬浮提示，设置弹窗与各类高弹窗整体下移，避免右上角关闭按钮与系统窗口控制按钮重叠。

- Web 端 Orches「连接 Tokens Anywhere」支持选择国际站（`tokens-anywhere.com`）与中国站（`tokens-anywhere.cn`），并在服务端按用户所选站点持久化与自动续期/撤销授权；同步修复授权回调页因首帧账号引用尚未同步而误报「Not signed in」的问题。（[#921](https://github.com/anywhere-labs/Agents-Anywhere/pull/921)、[#922](https://github.com/anywhere-labs/Agents-Anywhere/pull/922)）
- 修复回溯或重连期间加载更早消息时，已经移除的消息可能重新出现在时间线的问题。（[fcdeebea](https://github.com/anywhere-labs/Agents-Anywhere/commit/fcdeebea40f56a38c4e48a0ef4f0d76c535f4ee8)）
- 修复 Windows 设备上同一目录因盘符大小写或斜杠写法不同而重复出现在侧边栏的问题，旧项目记录会合并并保留置顶和自定义名称。（[27aaccb9](https://github.com/anywhere-labs/Agents-Anywhere/commit/27aaccb961224edde17e7d7b7730b41a6242cdf8)）
- 支持解析并渲染 Codex 桌面端内置的 Markdown DSL 组件：将 `:codex-file-citation`（独立输出文件卡片与行内引用徽章）、`:codex-followup`（可点击填入输入框的后续建议）、`::code-comment`（带优先级与文件定位的代码评审卡片）、`::created-thread`、`::artifact-template`、`::browser-complete`、`::codex-inline-vis` 及 `codex://review` 链接渲染为原生交互组件，不再暴露原始指令文本。
- 优化无设备与侧边栏项目空态：侧边栏「项目」空态补充说明加密设备的对话不会在此显示；没有已连接设备时首页仍正常展示新对话界面（设备、Agent 与目录选择器置灰不可选），统一文案为「没有已连接的设备」，并附带可点击的下载桌面客户端与 CLI 登录指引。
- 支持从上游 OIDC（如 `account.agents-anywhere.com`）自动同步用户头像与昵称：Web 端与桌面端通过 `/auth/me` 按 5 秒节流拉取上游 `/oauth/userinfo` 或状态同步接口，清除上游头像后自动回退为首字母圆标，并在侧边栏、账号菜单、`/claim` 授权页、「设置 › 账号」、首次引导与管理后台用户列表中统一展示；切换回页面时自动刷新最新头像与资料。
- 重构设备码授权页（`/claim`）并与统一登录页视觉对齐：改为顶部导航加无外框居中布局，区分「输入授权码」「核对授权码与当前账号」「完成/失效结果」三态并支持页内切换账号；同时统一 `/sign-in`、`/claim`、`/oauth/authorize` 与 OIDC 回调页右上角的主题和语言切换控件，Web 端未登录访问 `/claim` 或 `/oauth/authorize` 时在 OIDC 模式下直接跳往统一登录页，省去多余的单按钮中转页。
- 修复输入框中模型名称和权限模式在空间充足时被提前截断、窄屏时挤出右侧发送按钮的问题：空间足够时完整展示模型与权限名称，空间不足时自动折叠为图标按钮；同时修复模型浮窗顶部标题与思考滑块重叠、长列表无法滚动，以及浮窗点击外部或选项后无法关闭与选中的问题。
- 管理后台直接复用主工作台侧边栏，切换进入或返回时与 Orches 一样在侧边栏内平滑水平翻页，并共享宽度调节、折叠展开（`⌘B`/`Ctrl+B`）、命令面板（`⌘K`）与设置入口（`⌘,`）；同步统一了筛选栏高度、用户选择器浮层、详情抽屉卡片及错误提示样式。
- 修复 Windows 桌面端打开 Orches 浮窗及右侧抽屉时右上角按钮被系统原生最小化/最大化/关闭标题栏遮挡导致无法点击关闭的问题；桌面端登录后在左下角账号菜单中新增「打开网页版」入口，并从左侧主导航栏移除「端口转发」入口。
- 重构对话右侧「浏览器」标签页的起始页布局，去掉多层嵌套卡片，改用与侧边栏其他页面一致的扁平地址栏、可折叠端口范围切换与细分割线端口列表。
- 为云端与本机 MCP 的 `list_devices`、`list_sessions` 与 `read_session` 加入默认分页、条件筛选（`agent`、`cwd`、`query`、`state`、`updated_after`、`before_turn_seq`、`role`）与字符预算裁剪（默认 20 条会话、6 轮消息 / 24k 字符并省略冗余思考与工具长输出），避免撑爆模型上下文；同时增强 Orches 工具调用展示，行内直接呈现关键参数与结果数量，展开可查看格式化 JSON 参数与结果、语法高亮 JS 沙箱脚本以及工作区文件 Diff。
- 桌面端与网页端对话右侧面板均已支持内置「浏览器」标签页（网页端使用 `<iframe>` 内嵌并支持自适应/平板/手机视口切换、前进/后退/刷新与新标签页打开）；浏览器启动页自动发现并列出设备本机指定端口范围内的真实运行中端口（支持自定义端口范围与常用/扩展范围切换）及手动开放的 FRP 端口用于快速连接，并修复私密预览打开时未自动交换认证码的问题。
- 侧边栏与命令面板新增「端口转发」页面，可在桌面端与网页端直接查看设备本机运行中的端口、一键开启 FRP 端口转发、手动新增转发规则，以及管理全部活跃预览隧道的私密/公开状态与链接。
- 新增沿用 v2 排版与逐句渐显动效的首次欢迎引导：欢迎页后分两步完成本机 Agent 启用配置与账号登录，支持跳过与离线直入，可在「设置 › 通用」或命令面板随时重开。
- 管理后台新增全量账号快速搜索、带用户详情抽屉的多维度排序列表、用户筛选联想组件，以及由后台定时预热驱动的活跃度/留存/增长/平台分布统计指标与图表。
- 移除回复中 Markdown 表格的全屏按钮，避免全屏后无法退出，保留复制与下载功能。
- 为桌面端全应用接入带统一 Lucide 图标的操作系统原生右键菜单（macOS 自动适配明暗与悬浮反白，Windows/Linux 跟随主题着色），并在网页端提供配套的键盘可导航右键菜单：在项目下的会话、置顶/最近会话、项目、设备、Orches 对话、对话标题栏、侧边面板标签页（含关闭其他/右侧/全部与浏览器标签操作）、改动文件、文件浏览器、云盘、终端画布与列表、端口预览、Agent 列表、排队消息、管理后台数据表，以及桌面端消息正文/代码块/链接与输入框中右键，均会弹出对应上下文操作；桌面端主窗口右键不再显示「检查元素」，默认与侧边浏览器右键菜单同步补全撤销/重做、拼写建议、链接与图片操作。
- 新增 v3 控制面服务端与配套管理后台：支持统一设备码登录、工作设备在线与安全模式管控、端口预览网关、云盘与 Orches 同步、MCP 外部调度，以及包含实时概览、多日活跃与使用趋势图表、用户与设备管理、云盘配额、端口预览策略、元数据审计日志、运行时开关与全站公告的管理后台界面。（[8d5d9425](https://github.com/anywhere-labs/Agents-Anywhere/commit/8d5d94251348a57fe8bcd5c839644e7ed905843e)）
- 重新设计 Orches 界面与对话生命周期：复用设备对话的时间线折叠步骤、悬浮输入框（支持直接切换模型、思考深度滑条、联网开关与工具审批级别）、输入框上方审批卡片以及右侧标签页工作区（查看连接的设备对话与预览/编辑工作区文件）；新建对话在收到有效输出前不再落库，首轮失败或提前取消会自动退回输入内容且不留空白对话，首轮自动生成简洁标题；桌面端离线模式下也支持在 Orches 首页与「设置 › Orches」通过弹窗选择国际站（`.com`）、中国站（`.cn`）或自定义地址一键设备码连接 Tokens Anywhere，已连接后可展开列表逐个开关模型并设置默认思考程度。（[06ccfd03](https://github.com/anywhere-labs/Agents-Anywhere/commit/06ccfd0360f480dc0a488e944aaab04a70286944)、[b6e420ba](https://github.com/anywhere-labs/Agents-Anywhere/commit/b6e420ba5e98e37eb223adc829b8a3402b0ba0cc)、[bb7cb88c](https://github.com/anywhere-labs/Agents-Anywhere/commit/bb7cb88c3fb76ff316c1a8129271780e0411e70d)）
- 回复和文件预览里的文件链接（`file://`、相对路径或绝对路径）不再显示成「[blocked]」，点击会在侧边面板打开该文件（带行号时定位到该行）。（[ba9ce6c6](https://github.com/anywhere-labs/Agents-Anywhere/commit/ba9ce6c6541c5c00833383161a39cda3bc6ca012)）
- 设置里新增「展开程度」，选择一轮对话的步骤一开始展开多少；粘贴的长消息和压缩后的摘要默认折叠，可以按需展开。（[13ec9345](https://github.com/anywhere-labs/Agents-Anywhere/commit/13ec93450a8d8d03a9a3243d94e7afe04807c3e0)）
- 侧边面板的新标签页（含命令日志、产物、子代理与后台任务）统一改用细分割线列表，行距和字号更紧凑；关闭最后一个标签页后进入「无标签页」空态，点击面板任意位置即可新建标签页，标签页支持中键关闭。（[9aa438f7](https://github.com/anywhere-labs/Agents-Anywhere/commit/9aa438f79604abe8c6728e23e686d38fa854c544)、[ff26acd1](https://github.com/anywhere-labs/Agents-Anywhere/commit/ff26acd18dfedf14cfdaa52685f49325b14fee74)、[a1c0cd44](https://github.com/anywhere-labs/Agents-Anywhere/commit/a1c0cd44d341815ed941622ad25a4afebe131641)）
- 侧边面板「改动」里的代码改动和新文件预览会按文件类型语法高亮，删除行和新增行分别按改动前后的文件着色。（[#936](https://github.com/anywhere-labs/Agents-Anywhere/pull/936)）
- 点击对话时间线或侧边面板新标签页中的子代理项会在右侧边栏打开独立标签页，集中查看该子代理的提示、工具调用步骤与回复，并在重新打开会话后保留标签状态。（[a1c0cd44](https://github.com/anywhere-labs/Agents-Anywhere/commit/a1c0cd44d341815ed941622ad25a4afebe131641)）
- 菜单里的选项不再被圆角胶囊包裹，选中状态只由勾选标记表示。（[cb6ce99e](https://github.com/anywhere-labs/Agents-Anywhere/commit/cb6ce99e502ed360beae00aacfcf9abb83fe722e)）
- 思考强度改成像开关一样可点击的滑条，悬浮可预览档位名称。（[e5cc0fba](https://github.com/anywhere-labs/Agents-Anywhere/commit/e5cc0fba6dd6afd54a75eef1f91671783e72b389)）
- 上下文用量只显示一个圆环，悬浮查看具体数字。（[83420527](https://github.com/anywhere-labs/Agents-Anywhere/commit/834205270a86dc204dac1a861fc57bbdb923ccd4)）
- 新对话页在读取设备的 Agent 列表时显示占位行，不再先闪一行文字。（[95a5b798](https://github.com/anywhere-labs/Agents-Anywhere/commit/95a5b7986c40636c2c615912071f1f797c028f3f)）
- 消息上方不再显示 `local_client:desktop`、`cli_web_…` 这类连接标识，改显示「桌面端」「网页端」等名称，其他客户端统一显示「另一个客户端」；自己当前客户端发出的消息不显示署名。（[858e95d7](https://github.com/anywhere-labs/Agents-Anywhere/commit/858e95d7)、[94501b69](https://github.com/anywhere-labs/Agents-Anywhere/commit/94501b69)）
- 侧栏里 Google Antigravity 的会话标题不再在服务端名称和第一条消息之间来回变化。（[7b1ffb4c](https://github.com/anywhere-labs/Agents-Anywhere/commit/7b1ffb4c)）
- 设备状态没有变化时不再重复拉取全部会话和项目；同时发生的刷新会合并成一次，后台请求明显减少。（[7b1ffb4c](https://github.com/anywhere-labs/Agents-Anywhere/commit/7b1ffb4c)）
- 原 worktree 目录已删除的会话在侧边面板的「文件」「改动」和「终端」中不再直接报底层错误，改显示目录已删除的说明，并可一键切到对应主仓库查看文件、改动或打开终端。（[6b295649](https://github.com/anywhere-labs/Agents-Anywhere/commit/6b2956499d19ec4e63243ae883b2a38591f94455)）
- 对话里 Agent 运行的命令会按 Shell 语法高亮，命令输出保留程序自带的颜色（如测试结果的红绿），不再夹杂乱码控制字符，反复刷新的进度条只显示最后的状态。（[#934](https://github.com/anywhere-labs/Agents-Anywhere/pull/934)）
- Web v3 新增移动端扫码登录弹窗与嵌入式静态导出支持（含原生桥接、虚拟滚动锚点稳态与零 Base64 二进制图片直传），为原生 iOS / Android v3 客户端复用对话、设备、侧边面板与云盘页面提供底座。
- 读取文件的代码块不再显示两列行号，部分读取时从实际起始行开始编号。（[#1150](https://github.com/anywhere-labs/Agents-Anywhere/pull/1150)）

### Android

- 升级 Android 实时通知支持多任务并发进度跟踪与按任务精准跳转，接入「Agent 提问」默认静音提醒、跨端去重与统一通知偏好同步，单条任务完成或手动停止不再影响其他进行中的实时通知。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 修复 Android 断线重连时可能重复发送消息或重复触发分叉/续聊的问题（发送重试统一复用同一条消息幂等标识，非幂等操作仅在确认未发出前才重试）；修复设备项目全量刷新与删除/排序并发时旧快照把已删项目写回的问题；修复应用更新取消下载后立即重试导致旧清理误删新临时文件及下载取消响应慢的问题，并在发现新版本但安装包校验清单暂未就绪时明确提示「安装包暂不可用」而非误报「已是最新版本」，切换预览版开关时立即作废旧通道检查结果。（[#1255](https://github.com/anywhere-labs/Agents-Anywhere/pull/1255)）
- 优化 Android 各类底部弹窗的弹出流畅度，消除弹出时的丢帧卡顿；在侧边栏中点击账号头像、更新提示、设备设置、安全码配对或共享邀请等入口弹出面板时，侧滑菜单现保持展开状态（关闭弹窗后直接回到侧边栏），不再提前收起。（[#1221](https://github.com/anywhere-labs/Agents-Anywhere/pull/1221)）
- 侧边栏新增「Orches」入口（云端账号与局域网模式均可用），支持查看使用指引并在手机上为名下在线工作电脑远程一键安装、同步或卸载 Orches CLI 与 Agent Skill。（[#1236](https://github.com/anywhere-labs/Agents-Anywhere/pull/1236)）
- 校准 Android 原生页面推入/返回与弹窗弹出/收起动效曲线并支持系统「减少动画」淡入淡出降级；液态玻璃按钮升级为按压触点跟手高光、慢衰减消散与校准膨胀反馈，且不触发背景重采样；对齐连续圆角轮廓与玻璃折射/高光边线，统一弹窗顶角圆角与左右圆形操作按钮同心对齐，并将手机半屏弹窗升级为左、右、底留白并随内容等比缩放的悬浮卡片（底角贴合屏幕圆角，上拉至全高与下拉回半屏连续过渡，弹起输入法时自动展开至全高）；新增列表弹性越界回弹阻力并在「设置 › 通用 › 显示与外观」提供「列表弹性回弹」开关（默认开启，且不干扰弹窗下拉关闭）。（[#1210](https://github.com/anywhere-labs/Agents-Anywhere/pull/1210)）
- 优化 Android 13+ 液态玻璃渲染效率：合并全分辨率高光与细边为单次合成绘制，在默认与重磨砂浓度下跳过多余的锐化邻域采样与平直中心区折射法线计算，在保持原有深浅色观感、折射轮廓与按压反馈的前提下降低玻璃绘制与显存带宽开销。（[#1210](https://github.com/anywhere-labs/Agents-Anywhere/pull/1210)）
- 全面修复 Android v3 界面与交互高优问题：将「设置 › 通用 › 液态玻璃」预览重构为黑白极简对话预览；将设备设置中的破坏性确认弹窗与「生成分享链接」统一升级为液态玻璃弹窗与底部面板；修复浅色模式下扫码相机授权页黑底黑按钮及看图器黑底亮色按钮的对比度问题，并为全屏看图补齐平移边界与下滑关闭；将侧边栏「待回应」与未读标识统一为规范圆点并修复加密设备二级页折叠与空态显示；为审批卡片补齐外部授权「我已完成授权」确认栏与密码输入自动掩码；将排队消息长按操作改为紧凑的液态玻璃上下文菜单；为退出登录、断开局域网、撤销外部应用授权与切换账号补齐二次确认，并为安全码配对补齐「不一致，拒绝」按钮；同步修复弹窗与居中新对话输入框键盘遮挡、运行中发送模式生效、中转设备通用设置路由及多处技术黑话文案。（[#1201](https://github.com/anywhere-labs/Agents-Anywhere/pull/1201)）
- 修复对话页流式输出时文字偶发倒退闪回、发送消息时收起键盘后页面掉到键盘后方或被来回拉扯、输入框多行增高与审批卡片展开引起抖动或短对话跳动，以及向上惯性滑动加载更早消息时页面猛跳或加载失败后持续转圈的问题。（[#1197](https://github.com/anywhere-labs/Agents-Anywhere/pull/1197)）
- 支持在对话工作区文件列表与预览中点击「下载」直接分段拉取设备文件（10 MB 上限）并呼起系统分享保存面板。（[#1181](https://github.com/anywhere-labs/Agents-Anywhere/pull/1181)）
- 优化对话中宽表格与代码块的横向滑动体验：查看宽表格右侧列后，从屏幕左边缘向右滑回首列时侧边栏抽屉与平板收起态边缘手势会自动让位不再误拖出（滑回最左列后恢复正常拖出侧边栏），同时收紧手机端左侧抽屉触发区宽度以减少对首列内容的侵入。（[#1180](https://github.com/anywhere-labs/Agents-Anywhere/pull/1180)）
- 配对成功后，「端到端加密连接已建立」前面显示对勾图标，不再显示问号。（[#1153](https://github.com/anywhere-labs/Agents-Anywhere/pull/1153)）
- 在图片预览中点按「分享或保存」不再闪退，现在会正常打开系统分享面板；无法分享时会给出提示。按钮也改为显示分享图标，不再显示问号。（[#1151](https://github.com/anywhere-labs/Agents-Anywhere/pull/1151)）
- 对话里新建或修改文件的改动块现在按文件语言显示语法高亮。（[#1148](https://github.com/anywhere-labs/Agents-Anywhere/pull/1148)）
- 修复搭载较新版 Android System WebView（M139+）的真机在对话页或终端面板弹出输入法时，底部键盘高度被重复计入导致整屏对话正文被顶出屏幕上方（显示大片纯黑空白、需下拉才可见）的问题，并加固两段式第三方输入法动画期间的底部高度测算与收尾兜底，同时保留云盘与设备设置表单的键盘自动避让体验。（[#1146](https://github.com/anywhere-labs/Agents-Anywhere/pull/1146)）
- 修复内嵌对话与侧边面板手动刷新设备图片/附件时可能命中 WebView 本地 HTTP 缓存的问题：携带强制刷新参数（`reload=1` / `v`）的设备图片请求现返回 `Cache-Control: no-store` 确保立即拉取最新内容。（[#1154](https://github.com/anywhere-labs/Agents-Anywhere/pull/1154)）
- 新增「设置 › 通用 › 侧栏子代理展开程度」独立设置项（默认「详细」，与主对话独立并实时同步至工作区子代理面板，同时修复主对话「步骤展开程度」设置未即时生效的问题）；优化对话发送体验，点击发送后立即清空输入框并按折叠态平滑收回键盘与对话区域，随后短时间内自动跟随新消息与首段回复滚至底部（用户触碰或切页立即交还控制权，上传或发送失败时自动无损恢复原草稿与附件）。（[#1138](https://github.com/anywhere-labs/Agents-Anywhere/pull/1138)）
- 统一梳理并润色 Android 原生界面文案：对齐「批准登录」「安全码一致，允许连接」「发送回答」「使用此目录」「继续」等精确按钮动作词，将配对页安全指纹收进可折叠的「查看安全指纹」入口，移除端到端配对、隐私说明、手动登录与设备设置中的底层协议及工程术语，并统一局域网模式引导说明为「离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）」。（[#1138](https://github.com/anywhere-labs/Agents-Anywhere/pull/1138)）
- 新增「在局域网内使用」单主设备模式与已登录账号中转访问：未登录启动页新增「在局域网内使用」入口，支持自动扫描附近局域网设备、扫码添加或原生翻页手动输入地址/粘贴 `aa-lan://` 配对链接（离线模式下也可使用，需保持在同一网络下如同一 Wi-Fi 或 Tailscale 内网，无一次性令牌时核对 8 位安全码）；通过扫码、系统深链或粘贴配对链接连接时先在「确认连接」页核对电脑名与地址，确认连接后再展示「已连接」结果页并由用户点击「进入工作台」；一次直连 1 台主电脑并在多地址间自动并发优选，连上主电脑后自动经由主电脑中转呈现其开放的其他本地直连设备；已登录云端账号时，名下在线主机开放远程访问的本地直连设备也会自动同步并经账号中转呈现（静默兼容旧版设备端，防重复绕路）；侧边栏与详情页统一采用单色 Wi-Fi / 中转图标叠右下角设备标识色圆点，直连设备页仅在离线或配对失效时弹出恢复横幅，设备设置仅保留「通用」（名称/标识色、只读连接信息与断开连接）与「已隐藏」；局域网免登录模式下侧边栏底部与新对话页右上角统一使用标准设置齿轮图标，「设置」页顶部精简为主电脑名称加「设备设置」与「断开连接」（断开后直接返回登录页）；同时全端强调与非强调玻璃按钮统一升级为 G2 连续胶囊轮廓与新版液态玻璃光学材质，修复部分按钮按压缩放被裁切的问题，并为会话内打开相对路径文件与图片增加按工作目录自动解析的端侧兜底。（[#1138](https://github.com/anywhere-labs/Agents-Anywhere/pull/1138)）
- 修复对话中弹出批准申请或交互提问卡片时，按钮、选项与输入框全部置灰无法点击提交的问题，并补齐单选/多选提问的自定义输入选项与选项说明展示。（[#1130](https://github.com/anywhere-labs/Agents-Anywhere/pull/1130)）
- 全面优化 Android v3 底部安全区、对话滚动跟手、弹窗交互与液态玻璃细节：输入框与侧边栏底部全面适配手势条、三键导航、隐藏导航栏与曲面屏底角；彻底修复滚动到底部后回缩、「到底部」按钮闪烁及 `@`/`/` 浮层引起的跳动，输入法展开与收起时对话正文逐帧平滑跟滚（翻阅历史或手动上滑后不再误推或回拉）；修复弹窗拖至半途或点击关闭按钮关不掉以及输入法展开时点击输入框菜单异常的问题，为弹窗补齐液态玻璃按钮材质与匹配系统屏幕圆角的 G2 连续圆角，顶栏按钮组与全端胶囊按钮同步升级为 G2 连续胶囊；加固对话侧边面板（文件、改动与终端）内嵌页面触摸防抢占并移除额外硬件层合成开销，使半屏与全屏滚动列表更稳定顺滑；修复输入框随键盘位移后玻璃错位采样上方内容及顶栏玻璃穿透柔和边缘采样锐利正文的问题；侧边栏顶部恢复柔和边缘模糊并严格收口在首行「+ 新对话」上方（静止在顶部时零模糊且不触发额外离屏绘制），底部移除边缘遮罩让列表延伸至屏幕最底端，并进一步优化侧滑抽屉打开与列表滚动流畅度；优化新对话页紧凑间距并在隐藏侧栏时于右上角展示账号头像，同时异步化主线程读写与着色器预热以消除交互卡顿。（[#1126](https://github.com/anywhere-labs/Agents-Anywhere/pull/1126)、[#1143](https://github.com/anywhere-labs/Agents-Anywhere/pull/1143)）
- 修复搭载 Android System WebView 144+ 的真机在对话右侧面板（文件列表、改动等）手指按住文件/目录名拖动时偶发划不动的问题：移除内嵌面板容器上作用于全部子元素的通配滚动限制，改为仅作用于真实滚动容器，避免截断文本（`overflow: hidden`）拦截触摸滚动链。（[#1129](https://github.com/anywhere-labs/Agents-Anywhere/pull/1129)）
- 适配新版原生「模型网关」与统一命令行 `anywhere-cli`：设置与共享权限说明统一更名为「模型网关」；补齐「设置 › 模型网关」内嵌二级编辑页（新建自定义配置、编辑配置与「应用到设备 / 保存」原生液态玻璃顶栏操作按钮及未保存提示），在设备 Agent 页面可直接使用云端同步的「模型网关」配置与 Tokens Anywhere 登录，并在应用/恢复 Agent 模型配置后自动刷新订阅用量缓存与清洗模型显示名。（[#1112](https://github.com/anywhere-labs/Agents-Anywhere/pull/1112)）
- 全面升级 Android v3 液态玻璃材质、柔和边缘与全端交互流畅度：按 iOS 光学参数重构折射、通透度三段过渡与「设置 › 通用 › 液态玻璃」中的通透度滑块及「柔和边缘效果」开关，为顶栏、底部输入框、弹出菜单与模态弹窗补齐真实阴影与玻璃背景；采用双尺度柔和边缘模糊与降采样重建大幅降低滚动、侧滑与日常渲染开销，同时修复顶部边缘少量像素漏字问题；优化手机侧滑抽屉快划手势（短促快划不再回弹）并修复大圆角卡片顶部与底部阴影断层；优化侧边栏加密/共享设备二级页翻页流畅度（翻页时不再打断主画面对话）与冷启动速度；平板模式弹窗恢复从底部滑入/滑出并支持下拉关闭且修复拖至半途卡住无法关闭的问题。（[#1107](https://github.com/anywhere-labs/Agents-Anywhere/pull/1107)）
- 新增版本更新检测与应用内更新：侧边栏底部与「设置 › 关于」会在发现新版本时展示更新状态与格式化更新说明，支持手动检查更新、开关「自动下载更新」与「接收预览版更新」；商店外直装版本支持后台自动下载安装包、校验完整性与签名后一键唤起系统覆盖安装（授予安装权限后返回自动继续），应用商店安装版本则一键跳转对应商店更新页面。（[#1107](https://github.com/anywhere-labs/Agents-Anywhere/pull/1107)）
- 原生「设置 › 通知与后台」新增「共享与协作」分组及「接收共享与协作通知」开关（默认关闭，支持与服务端双向同步并兼容旧版服务端）：关闭时静默他人共享设备与自己设备上协作者动态的端侧提醒、实时通知进度与未读角标；同时手动停止或打断对话时不再误弹完成或异常通知，并在「设备设置 › 分享」的协作者列表实时显示在线连接状态。（[#1094](https://github.com/anywhere-labs/Agents-Anywhere/pull/1094)）
- 修复云盘与内嵌页面操作菜单（下载、重命名、移动、复制引用、删除等）点击选项无效以及平板分栏下菜单弹出位置左偏的问题，并防止轻触确认/重命名弹窗内空白区域误关弹窗。（[#1089](https://github.com/anywhere-labs/Agents-Anywhere/pull/1089)）
- 原生「设置 › 此应用」新增「帮助中心」入口，点击后直接通过系统浏览器打开当前所连服务的帮助文档页面（`/help`），未登录时回退至官方云帮助中心，无可用浏览器时自动复制链接并提示。
- 对话与新对话输入框在就绪态按单行可用宽度自动适配「@ 添加上下文，/调用技能与指令」四档完整占位提示（窄屏或大字号逐级切换更短完整文案，不生硬截断；离线、只读、未配对、降级锁定与创建中保持原有状态提示），同时优化 `@` 引用菜单在大量历史会话与中文输入法组词下的流畅度。
- 全新原生 Android 手机 / 平板 / 折叠屏 v3 客户端现已合入：采用与 iOS 一致的液态玻璃顶栏、侧边栏/平板分栏、输入框（含 `@` 资源引用与队列管理）、审批操作栏、待办胶囊与 MiSans 统一字体，支持 OIDC / 扫码登录、用户头像自动同步缓存、端到端加密 8 位安全码配对与防降级确认、跨设备实时同步、分享设备管理与接受邀请、云盘统一传输任务进度上报、新对话首句预览与自动标题替换、状态栏实时通知及按需前台保活。（[#1075](https://github.com/anywhere-labs/Agents-Anywhere/pull/1075)）
- 没发出去的消息下方显示「发送失败」，点开可以查看原因并删除这条消息，不会再一直留在对话里。（[#660](https://github.com/anywhere-labs/Agents-Anywhere/pull/660)）
- 打开过文件后再进入会话，会直接显示对话，不再先停在「文件」页。（[#661](https://github.com/anywhere-labs/Agents-Anywhere/pull/661)）
- 在小米 15、小米 17 等已升级 HyperOS 4 的手机上，展开推理内容不再闪退；推理正文改用与其他文字相同的常规字重。（[#662](https://github.com/anywhere-labs/Agents-Anywhere/pull/662)）
- Agent 运行中输入框不再禁用：输入内容后点发送即排队，长按发送键可选「打断并发送」或「引导当前任务」，输入框为空时发送键仍是停止；输入框上方显示排队消息，点一条可以立即发送、编辑、删除或重试。（[#659](https://github.com/anywhere-labs/Agents-Anywhere/pull/659)）
- 读取文件的代码块不再显示两列行号，部分读取时从实际起始行开始编号。（[#1150](https://github.com/anywhere-labs/Agents-Anywhere/pull/1150)）

### iOS

- 升级 iOS 灵动岛与锁屏实时活动支持多对话后台持续更新（同屏最多展示 3 条并显示其余进行中任务数，按固定、审批、提问、最近打开与运行中排序），手动固定某条对话时其他对话的审批或提问仍可在保留已固定进度的前提下弹出临时提醒并准确跳转，在 iOS 17.2 及以上版本支持从电脑或网页启动任务时跨设备自动上岛，且单条任务结束或停止不再提前关闭仍有其他任务运行的灵动岛。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 修复 iOS 断线重连时可能重复发送消息或误重放分叉/续聊等非幂等操作的问题（发送重试统一复用同一条消息幂等标识，非幂等操作确认已发出后不再盲目重放）；将置顶、标为已读、重命名、归档与删除的乐观更新及失败回滚统一收口到会话合并层，切换排序不再丢弃未确认的本地操作且重命名失败可准确回滚；修复设备项目全量刷新与删除/排序并发时旧快照把已删项目写回的问题，以及后台更新检查超时或失败时覆盖用户刚刚修改的预览版开关或已忽略版本的问题。（[#1256](https://github.com/anywhere-labs/Agents-Anywhere/pull/1256)）
- 灵动岛支持在任务需要确认、完成或出错时自动展开提醒，且已上岛的对话不再在同一台手机上叠加弹出重复的普通通知横幅；「设置 › 通知 › 灵动岛」新增默认关闭的「进度更新时展开灵动岛」开关，开启后待办步数变化时以无声方式自动展开灵动岛；同时开启高频更新配额、取消本地待办变化节流、加固切后台时的令牌注册防中断保护，并在回到前台时合并服务端最新进度，大幅提升灵动岛进度刷新及时性。（[#1225](https://github.com/anywhere-labs/Agents-Anywhere/pull/1225)）
- 修复 iPad 横屏、倒置或旋转屏幕时「扫码登录」与局域网「扫码添加设备」弹窗中相机取景画面方向不正确的问题，并支持分屏/台前调度下平滑适配取景框尺寸与旋转。（[#1220](https://github.com/anywhere-labs/Agents-Anywhere/pull/1220)）
- 侧边栏新增「Orches」入口（云端账号与局域网模式均可用），支持查看使用指引并在 iPhone / iPad 上为名下在线工作电脑远程一键安装、同步或卸载 Orches CLI 与 Agent Skill。（[#1236](https://github.com/anywhere-labs/Agents-Anywhere/pull/1236)）
- 灵动岛与锁屏实时活动支持同时展示多个运行中对话：收起态保持极简，优先聚焦最近打开且正在运行的对话（有待办步骤时显示进度圆环，无待办或端到端加密设备保持静默）；展开灵动岛与锁屏卡片在存在 2 至 3 个活跃对话时以无框列表展示所有运行中与待确认对话（超出 3 条在底部提示「另有 N 个对话运行中」），每条支持独立进度圆环或状态胶囊并可分别轻点直达对应对话（加密设备仅显示「已加密」并按设备去重跳转），任意对话等待确认时外框亮起琥珀色提示；同时保持单对话原样展示及旧版服务端兼容。（[#1207](https://github.com/anywhere-labs/Agents-Anywhere/pull/1207)）
- 统一原生界面视觉规范与多处细节体验：修复「隐私政策」与「添加项目」弹窗在浅色模式下分组卡片融入纯白背景、深色模式下偏亮的问题；统一收口全应用开关的单色配色，保持激活态前景色轨道与背景色推子的全端一致风格；将全局顶部提示条升级为随深浅主题实时适配的液态玻璃胶囊；重做「发现新版本」弹窗与「设置 › 关于」更新区块，去除双层描边套娃卡片与底栏硬切分隔线并统一使用液态玻璃按钮；重构「生成分享链接」弹窗与设备保护级别降级提示按钮，补齐 iPad 表单尺寸适配与右上角统一关闭按钮；锁定全屏看图器为暗色外观与白色状态栏，修复浅色模式下提示文字与顶部按钮看不清的问题；同步修复新建对话「选择设备」中继设备名与宿主机名相互截断、局域网设置顶部按钮样式及设置内多处工程术语文案。（[#1200](https://github.com/anywhere-labs/Agents-Anywhere/pull/1200)）
- 修复对话页在发送消息、键盘弹起/收起与审批卡片切换时的滚动跳动、抖动及追底失效问题：发送后的内容增长避让键盘过渡动画并在交接给页面流式跟滚后避免双端争抢滚动位置；展开键盘时收到阻塞审批卡片直接平滑过渡至审批卡片高度，不再先掉到底部再弹回；延长收键盘过渡期的滚动意图抑制并延后同步底部留白，避免系统弹簧尾段误脱锚以及切后台长回复漏追底；从长对话高处点击「到底部」或发送消息时，即使键盘或审批卡片处于展开态也会稳定接力滚至真正最底部不被遮挡。（[#1196](https://github.com/anywhere-labs/Agents-Anywhere/pull/1196)）
- 修复在部分早期测试版 iOS 27.2 设备上冷启动渲染侧边栏或从后台恢复时直接闪退的问题；修复点击推送通知后直接闪退的问题，并补齐冷启动点通知时的自动跳转暂存；登录账号或回到前台且所连服务器支持推送时自动按系统授权状态申请通知权限或静默续登推送令牌；修复灵动岛在任务完成留存期、跨设备手动打断或快速切换对话后卡在「已完成」无法重新上岛的状态机死锁，配合后台 Todo 进度与打断收起推送；同时将端到端加密设备的灵动岛与锁屏卡片精简为无边框终端提示符 `>_` 图标与「已加密」极简视图，移除冗长的隐私提示标语与空占位。（[#1185](https://github.com/anywhere-labs/Agents-Anywhere/pull/1185)）
- 补齐灵动岛后台 Todo 进度实时推送与跨设备打断静默收起：设备端自动节流上报待办进度与当前步骤给服务端以实时刷新锁屏与灵动岛，在其他设备手动打断对话时静默立即收起灵动岛（不再弹出普通通知或残留「已完成」状态），同时将端到端加密设备的灵动岛文案精简为仅显示「已加密」。（[#1186](https://github.com/anywhere-labs/Agents-Anywhere/pull/1186)）
- 修复紧凑模式与折叠屏外屏切后台返回后黑屏、对话与新建对话页选择本地文件点「打开」无响应（并补齐读取失败提示），以及工作区文件面板点击「下载」无响应的问题（现分段拉取文件并呼起系统分享保存面板，支持 10 MB 上限保护）。（[#1181](https://github.com/anywhere-labs/Agents-Anywhere/pull/1181)）
- 修复在对话中右滑回滚已横向滑动的宽表格或代码块时容易误拉出侧边栏的问题：当触点位于尚未滑回最左列的横向滚动区域内时，左边缘右滑会先让表格或代码块自然滑回第一列，滑到底后再右滑则照常打开侧边栏。（[#1179](https://github.com/anywhere-labs/Agents-Anywhere/pull/1179)）
- 对话里新建或修改文件的改动块现在按文件语言显示语法高亮。（[#1148](https://github.com/anywhere-labs/Agents-Anywhere/pull/1148)）
- 修复内嵌对话与侧边面板手动刷新设备图片/附件时仍返回旧缓存的问题：携带强制刷新参数（`reload=1` / `v`）的设备文件请求现会绕过并覆盖本地二进制缓存并禁用 WebView 缓存，立即呈现设备端最新图片与大图查看内容。（[#1154](https://github.com/anywhere-labs/Agents-Anywhere/pull/1154)）
- 新增「在局域网内使用」与云端账号中转支持（支持中英双语）：未登录欢迎页提供「在局域网内使用」入口，打开即自动扫描同一网络（如同一 Wi-Fi 或 Tailscale 内网）中的附近电脑，底部提供带电脑端步骤引导的「扫码添加设备」与原生翻页的「手动添加」（支持输入地址端口或粘贴配对链接）；通过系统相机扫码、应用内扫码或粘贴链接配对时先经「确认连接」页核对目标电脑与地址再发起连接，成功后展示「已连接」结果页；连接 1 台局域网主电脑后即可离线免登录进入工作台（隐藏云盘与云端账号项，顶部与侧边栏统一使用设置齿轮图标，设备页正常在线时不显示冗余横幅与地址管理入口，设置页顶部仅展示主电脑与「设备设置」「断开连接」按钮）；已登录云端账号时自动发现名下在线主机开放远程访问的本地直连设备，统一以单色 Wi-Fi / 中转图标配右下角设备色彩角标清晰区分，并支持一键跳转至中转主机的「本地直连」设置页实时开关远程访问。（[#1137](https://github.com/anywhere-labs/Agents-Anywhere/pull/1137)）
- 优化登录与审批原生交互细节并统一界面文案：修复「手动登录」半屏弹窗选择连接方式后瞬间展开无动画的问题，支持展开与返回时的平滑高度过渡；统一所有弹窗推入二级页的深色纯黑与浅色纯白画布背景；修复审批卡片中带反馈拒绝旧版 Claude Code / Pi 时未按规范发送纯文本载荷的问题，并将常见英文审批按钮与输入提示统一本地化为中文；全面精简系统权限说明、配对安全码、设备信任、授权应用、底层报错与目录弹窗等原生文案并折叠安全指纹细节。（[#1137](https://github.com/anywhere-labs/Agents-Anywhere/pull/1137)）
- 优化侧边栏边缘与打开流畅度：顶部保留原生柔和边缘过渡以保证滚动时「Agents Anywhere」标题清晰可读，底部移除边缘模糊并延伸至屏幕最底端；同时彻底移除侧栏自定义离屏遮罩，消除打开侧滑抽屉首帧的侧栏重建、每帧路径分配与动画中途数据刷新。（[#1122](https://github.com/anywhere-labs/Agents-Anywhere/pull/1122)、[#1142](https://github.com/anywhere-labs/Agents-Anywhere/pull/1142)）
- 修复发送消息后不会自动滚动到对话底部以及输入框二次塌缩跳动的问题：点击发送即提前按折叠后高度预测目标留白并同步清空收起输入框（若发送或上传失败自动无损恢复草稿），与输入法收起同曲线一次滑落到位并跟随新发出消息与后续流式回复平滑贴底。（[#1121](https://github.com/anywhere-labs/Agents-Anywhere/pull/1121)）
- 在「设置 › 通用 › 对话与工作台」新增独立的「侧栏子代理展开程度」设置（默认「详细」，支持精简 / 紧凑 / 标准 / 详细实时预览），并同步将偏好下发至工作区面板内嵌视图，与网页端和桌面端保持一致。（[#1118](https://github.com/anywhere-labs/Agents-Anywhere/pull/1118)）
- 适配新版原生「模型网关」与统一命令行 `anywhere-cli`：设置入口、关于页与共享权限说明统一更名为「模型网关」，配对引导命令行提示更新为 `anywhere-cli login`；设备 Agent 页面可直接使用云端同步的「模型网关」配置与 Tokens Anywhere 登录，修复配置编辑页顶栏「应用到设备」按钮图标显示问题，并在应用/恢复原生配置后自动刷新订阅用量缓存与清洗模型显示名。（[#1112](https://github.com/anywhere-labs/Agents-Anywhere/pull/1112)）
- 修复对话页弹起/收起键盘或输入框高度变化时的页面抬升与回落逻辑：仅在当前位于对话底部（未显示「到底部」按钮）时才会随键盘或输入框增高抬升消息列表，向上翻阅历史消息时不再被键盘误推走；收起输入法时仅回落此前实际抬升过的位移，并消除输入框展开/收起高度变化与 `@`/`/` 浮层对收起动画的干扰和回弹跳动。（[#1109](https://github.com/anywhere-labs/Agents-Anywhere/pull/1109)）
- 上传或添加图片（相册、拍照、文件导入）时自动检测高动态范围（HDR / Gain Map / PQ / HLG）、高位深（> 8 bit）、CMYK 以及非通用格式（HEIC / HEIF / AVIF / TIFF / RAW 等），提前提示可能无法被部分 Agent 正确识别并提供一键「转换并添加」为通用标准 SDR 图片或「保留原图」（附件预览页同样支持随时一键补转），同时修正从相册选择 PNG/HEIC 图片时扩展名与 MIME 类型被误标为 JPEG 的问题。（[#1104](https://github.com/anywhere-labs/Agents-Anywhere/pull/1104)）
- 新增「设置 › 通知 › 共享与协作」统一开关「接收共享与协作通知」（默认关闭，跨端同步至账号并在旧版服务端下自动静默退化为本地保存）：关闭时自动静默他人共享设备以及协作者在自己设备上触发的本地提醒、未读角标与后台灵动岛；手动点击停止/打断会话（含跨设备停止）后不再弹出多余的回复完成或中断报错通知；原生「设备设置 › 分享」同步支持展示协作者实时连接状态（连接旧版服务端时自动隐藏）。（[#1095](https://github.com/anywhere-labs/Agents-Anywhere/pull/1095)）
- 新增应用内新版本检测与更新提醒：启动延迟静默检查、每 4 小时定期检查及在「设置 › 关于」手动检查更新（测试版默认开启「接收测试版更新」，可随时开关）；发现未忽略的新版本时在侧边栏底部账号按钮右侧显示安静的更新图标，点击或进入「设置 › 关于」可查看清洗后的更新内容并选择「忽略此版本」或「前往更新」（TestFlight 安装自动优先打开 TestFlight 并回退至版本发布页，其余情况前往 App Store 或 GitHub Release 页面）。（[#1090](https://github.com/anywhere-labs/Agents-Anywhere/pull/1090)）
- 修复带附件发送或新建对话时附件排在正文之前导致 Codex 会话预览开头显示附件路径的问题，现与网页端及 Android 一致先发送正文再附附件。
- 在原生「设置 › 此应用」与登录页底部新增「帮助中心」入口，点击即可在系统浏览器中打开当前所连服务器对应的帮助文档（自动剥离 `/api/control` 路径，未登录时默认打开官方云帮助中心）。
- 优化输入框占位提示与 `@` 资源引用菜单性能：就绪态输入框默认显示「`@ 添加上下文，/调用技能与指令`」，并在折叠胶囊、窄屏或大字号下自动降级为更短的完整文案；消除数百条历史会话下 `@` 菜单重复计算与日期解析导致的输入法卡顿，键入 `@` 后可即时弹出与筛选。
- 原生大附件上传与云盘直传接入统一「传输任务」队列，支持每秒实时上报进度与速率、区分移动端与附件来源、加密附件隐藏明文文件名，并在取消或失败时准确标记传输状态。
- 新建对话时优先在侧边栏与顶栏展示首句本地临时预览，Agent 自动生成正式标题或用户手动改名后自动切换为真实标题。
- 接入按设备的实时会话列表推送流（`watch_sessions`）并对齐 Web / Desktop 的实时更新体验：跨端新建、重命名、运行中/待审批/空闲状态切换、未读圆点、置顶、隐藏与删除均会即时同步到 iOS 侧边栏与灵动岛，切回后台自动暂停流以省电、回到前台或拉出侧边栏自动补齐最新会话与项目列表。
- 修复切换前后台、网络重连或隧道续期时偶发出现「unavailable: Client is closed」报错的问题：消除控制面与设备隧道池在并发重连和健康探测时误关闭新建连接的竞态，并为新建对话、目录浏览、项目/会话操作补齐单次无感重建重试与重连后自动恢复。
- 修复移动端对话时间线重复显示排队消息的问题，并重构原生排队栏使其宽度、厚度与底部输入框完全对齐，改用圆形图标完成插话、撤回编辑与取消排队操作。
- 对齐 Web / Desktop 统一「隐藏」与找回体验：侧边栏项目菜单合并原「归档项目」与「从列表移除项目」为「隐藏项目」，侧边栏与对话右上角原生「···」菜单改用非破坏性「隐藏对话 / 恢复显示」（均支持顶部浮动提示栏一键「撤销」，隐藏项目时已置顶对话保留显示），并在原生「设备设置 › 已隐藏」（标准与端到端加密设备均可用）中支持随时查看和一键恢复已隐藏的项目与对话（恢复隐藏项目下的对话时自动同步恢复所属项目）。
- iOS 和 iPadOS 在清单为空时会隐藏待办按钮，收到新任务后会重新显示，进度未知时只显示「待办」。（[#1071](https://github.com/anywhere-labs/Agents-Anywhere/pull/1071)）
- 优化 iOS / iPadOS / 折叠屏 v3 客户端灵动岛、推送状态提示、流式动效与输入框交互体验：灵动岛移除不准确的秒表计时与锁屏/展开态重复的「正在运行」文案，改为录屏式极简图标状态（无待办运行中时折叠态仅展示 Agent 图标，展开后显示「正在运行」）；修正服务器未开启推送或苹果推送时「设置 › 通知」的状态判断，如实提示「仅前台可用」与灵动岛后台更新受限；恢复对话中纯 GPU 合成的横向流光扫描与流式淡入动画；修复 iPad 与折叠屏分栏下 Agent 设置等全屏弹窗被挤到下半屏的问题；统一输入框空态与单行中英文展开高度，并修复对话页展开时液态玻璃容器动画脱节导致的定格、按钮裁切及左侧加号闪隐问题，实现跟手贴合系统键盘的顺滑展开与收起。（[#1034](https://github.com/anywhere-labs/Agents-Anywhere/pull/1034)）
- 大幅优化 iOS / iPadOS / 折叠屏 v3 客户端发热与耗电表现：将移动端运行态呼吸动效改为纯 GPU 合成以避免 60–120Hz 全屏重绘与液态玻璃反复模糊，消除灵动岛无变化时的 1.5 秒重复刷新风暴，限制小尺寸加载环帧率并在侧边栏收起或离屏时自动暂停动画，移除后台常驻预热 WebView 进程栈并暂停遮挡或空闲时的渲染与桥接轮询。
- 全新原生 iOS / iPadOS / 折叠屏 v3 客户端现已合入：采用液态玻璃导航栏、输入框、审批操作栏与待办胶囊，支持 OIDC 与扫码登录、端到端加密 SAS 配对、侧边栏与原生 iPad / 折叠屏分栏、零闪烁启动屏、自动适配输入框位置、灵动岛实时活动（含竖向折叠屏适配与服务端 APNs 推送）及离线通知图标。
- Agent 运行中输入框不再禁用：输入内容后点发送即排队，长按发送键可选「打断并发送」或「引导当前任务」，输入框为空时发送键仍是停止；输入框上方显示排队消息，可以立即发送、编辑、删除或重试。（[#659](https://github.com/anywhere-labs/Agents-Anywhere/pull/659)）
- 读取文件的代码块不再显示两列行号，部分读取时从实际起始行开始编号。（[#1150](https://github.com/anywhere-labs/Agents-Anywhere/pull/1150)）

### 文档

- 更新应用内「帮助中心」与中英双语架构、设计决策及协议文档，补充 Agent 提问提醒、连续审批独立提醒、统一偏好与前后台策略、跨通道去重、iOS 多对话灵动岛与跨设备自动上岛、Android 多任务实时通知以及端到端加密通知隐私边界与局域网本地通知说明。（[#1263](https://github.com/anywhere-labs/Agents-Anywhere/issues/1263)）
- 帮助中心同步补齐桌面端外部登录确认与更新来源分级、终端智能右键与粘贴快捷键、移动端工作区文件直接下载与宽表格一键复制，以及 iOS 通知权限自动引导与灵动岛实时进度（含端到端加密设备仅显示「已加密」）说明。（[#1188](https://github.com/anywhere-labs/Agents-Anywhere/pull/1188)）
- 重写应用内「帮助中心」的「模型网关」章节并统一全站中英文表述风格，用直白语言讲清便利与代价、操作步骤和常见问题；同步补齐中英双语自托管与进阶配置指南（含 AI 助手部署提示、对象存储 S3/MinIO、FRP/Caddy 端口预览与离线推送排障）及高密度双语架构、契约、开发与环境变量文档，并引入按块校对机制防止双语漂移。

## 2.2.0（2026-11-14）

[发布说明](docs/releases/2.2.0.md) · [与 2.1.0 的差异](https://github.com/anywhere-labs/Agents-Anywhere/compare/v2.1.0...v2.2.0)

### 升级须知

- 这是接口更新：Server、Web、Desktop、Android、iOS、Connector 和 DSH 插件的版本号都是 2.2.0。2.1.0 客户端仍可登录并使用既有会话；统一 Plan、Pi，以及需要新 Connector 或 DSH 插件的行为要一起升级到 2.2.0。（[#546](https://github.com/anywhere-labs/Agents-Anywhere/pull/546)）
- Pi 优先复用本机兼容安装的模型、认证和配置；已有受管模型网关配置保持隔离，用户也可明确选择受管环境。（[#484](https://github.com/anywhere-labs/Agents-Anywhere/pull/484)）
- Pi 接入需要 Server 执行 `v2_45` 数据库迁移，并配套更新 Connector 和使用此功能的客户端。（[#484](https://github.com/anywhere-labs/Agents-Anywhere/pull/484)）
- 统一 Plan 需要 Server 执行 `v2_46` 数据库迁移，并配套更新 Connector、客户端和 DSH Bridge；DSH 还需组合原生 Plan 插件。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 本版包含用 Agents Anywhere 账号登录 Tokens Anywhere（[#571](https://github.com/anywhere-labs/Agents-Anywhere/pull/571) 取代了未合并的 [#470](https://github.com/anywhere-labs/Agents-Anywhere/pull/470)），以及一键链接里的授权、申请 Key、模型网关、内嵌控制台和断开（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)、[#571](https://github.com/anywhere-labs/Agents-Anywhere/pull/571)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）。这些功能默认关闭，部署者配置后才会出现；Tokens Anywhere 地址没有内置的云端默认值，Agents Anywhere 云端这一版不开启。[#510](https://github.com/anywhere-labs/Agents-Anywhere/issues/510) 仍打开，跟踪云端与自部署实例的端到端联调。
- Connector 现在遵守系统代理的例外列表，并在只设置了 `NO_PROXY` 时继续使用系统代理：同一台设备连接服务器的路径可能因此改变（走代理改为直连，或反过来），不符合预期时可在「Connector 网络」里指定。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- Codex、Claude Code 统一目标模式需要 Server 执行 `v2_47` 数据库迁移，并配套更新 Connector 和客户端。（[#539](https://github.com/anywhere-labs/Agents-Anywhere/pull/539)）
- Server 执行 `v2_48` 数据库迁移：删除时间线表上不再使用的大索引，并为设备列表查询补上索引；已经手工调整过这两个索引的数据库执行后不变，请在停止 Server 和 worker 的维护窗口里运行，细节见[升级指南](docs/upgrading.md)。（[#553](https://github.com/anywhere-labs/Agents-Anywhere/pull/553)）
- Server 读数据库时不再给每次查询额外开启并回滚事务，从连接池取连接时的检查也只需一次往返，数据库往返和回滚数明显减少；升级后数据库统计里的提交数会上升、回滚数接近零，按提交与回滚比例设置的监控需要相应调整。（[#559](https://github.com/anywhere-labs/Agents-Anywhere/pull/559)）
- Server 执行 `v2_49` 数据库迁移：新增会话扫描记录，不重写已有会话；`sourceAvailabilityUpdatedAt` 改为来源状态最后一次写入的时间，详见[升级指南](docs/upgrading.md)。（[#557](https://github.com/anywhere-labs/Agents-Anywhere/pull/557)）
- 配置管理需要 Server 执行 `v2_50`、`v2_51` 和 `v2_52` 数据库迁移，升级前须停止旧 Server 进程，并配套更新 Server、Connector 和各客户端，旧 Connector 会保留原配置并提示升级；保存手动填写的 Key、链接 Tokens Anywhere 之前，部署者要把 `AGENT_SERVER_SECRET` 设为至少 32 个字符。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- 链接 Tokens Anywhere 需要设置 `AGENT_SERVER_TOKENS_URL`（或由管理员在实例设置中填写 Tokens Anywhere 地址），并用 `AGENT_SERVER_PUBLIC_ORIGIN` 指定实例对外的地址；Tokens Anywhere 一侧要设置 `TOKENS_SECRETS_KEY`，否则 AA 拿不回托管 Key。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- Runtime 配置中的模型网关 Key 改为只写，接口和实时快照不再返回已保存的 Key；旧版客户端编辑这类配置时需要重新填写 Key。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- Server 执行 `v2_53` 数据库迁移：会按已经记录的使用事件回填按小时的汇总，事件多的实例迁移耗时会更长。（[#473](https://github.com/anywhere-labs/Agents-Anywhere/pull/473)）
- Server 执行 `v2_54` 数据库迁移：为每个会话记下最新一条记录的摘要并从已有数据回填，耗时随会话数增长，请在停止 Server 和 worker 的维护窗口里运行；客户端无须升级，细节见[升级指南](docs/upgrading.md)。（[#595](https://github.com/anywhere-labs/Agents-Anywhere/pull/595)）
- 设备设置需要 Server 执行 `v2_55` 数据库迁移（只给设备表加一列，不改写已有数据）；关机行为要等 Connector 和 Desktop 也升级后才按设置生效，旧版 Desktop 关机时仍会弹窗确认。（[#596](https://github.com/anywhere-labs/Agents-Anywhere/pull/596)）
- Desktop 不再信任私钥已泄露的 eMudhra 中间证书，连接 Server、登录和下载更新时不会被用这些证书伪造的服务器冒充；Desktop 从此版本起需要 macOS 13 及以上，macOS 12 用户请停留在 2.1.x。（[#605](https://github.com/anywhere-labs/Agents-Anywhere/pull/605)）

### 统一 Plan

- 补齐 Web、Desktop、Android 和 iOS 计划卡片、审阅、阅读器及规划入口提示的中英文翻译，随客户端语言切换。

- 修复 Codex 规划模式调用旧写入路由接口导致首轮任务创建失败的问题，并避免异常日志展开运行时对象造成 Connector 卡顿和断连。
- 在 Codex、Claude Code 和 DSH 会话中可统一使用 `/plan`、`/plan <任务>` 与 `/plan off`；新会话首条任务即可进入原生规划，裸 `/plan` 只设置创建意图，不消耗空模型回合。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- Web、Desktop、Android 和 iOS 新增流式计划卡片，在输入区直接「同意并执行／修改计划／暂不执行」，不再弹出审批窗口；计划卡片与确认面板沿用审批卡样式，长计划可展开全文，「打开计划」后可复制和导出完整计划，Web 和 Desktop 支持与聊天并排阅读。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 计划按不可变版本保存，设备离线仍可查阅；旧版本批准、重复执行和结果未知后的自动重发会被阻止，批准计划继续使用用户当前权限设置。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 提交修改意见后的新计划作为同一份计划的下一版本（版本 2、3…），旧版本在时间线中收为一行，可随时打开；计划卡片按产生时间排在时间线中，批准后紧贴在实施内容上方，Codex 不再额外显示一条重复的计划系统消息。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 斜杠菜单在支持规划的会话中提供 `/plan`，并显示中英文说明；Codex 内置指令的说明随客户端语言显示。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- Runtime、工作区准备、会话创建和原生历史的错误改为按稳定错误码显示中英文文案，英文界面不再出现 Connector 或 Server 固定输出的中文；Android 新建会话的输入校验提示也随语言显示。错误码文案集中在 `contracts/runtime-errors/1.0/messages.json`，由脚本生成到四端。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 修复英文界面打开斜杠菜单时 `/plan` 说明文案解析失败报错；日期按应用语言而不是浏览器语言显示；Codex 与 Claude 的审批卡标题在中英文界面下各自显示对应语言。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 本机缺少 Pi 等启动前即可确定的工作区准备失败，改为明确的失败状态并显示对应原因，不再标记为「结果未知」后反复查询。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）
- 计划执行开始后不再在时间线末尾长期保留「计划执行已开始」，执行状态改由计划卡片显示；以冒号结尾的引导句作为计划标题时不再保留冒号。（[#490](https://github.com/anywhere-labs/Agents-Anywhere/pull/490)）

### 会话创建与消息交付

- Desktop 准备本机 Connector 时，依赖安装与启动分开进行：安装过程单独显示进度，时间较长不再被误报为连接超时，取消或启动超时会停掉对应进程；同时准备 Pi 适配器及依赖，已有缓存有效时直接启动，不再每次弹出依赖准备窗口，首次创建 Pi 会话不再临时下载适配器。（[#460](https://github.com/anywhere-labs/Agents-Anywhere/pull/460)、[#518](https://github.com/anywhere-labs/Agents-Anywhere/pull/518)、[#527](https://github.com/anywhere-labs/Agents-Anywhere/pull/527)）

- Connector 重连恢复期间，Web 与 Desktop 会等待 Agent 就绪后再允许创建会话，显示 Agent 启动、模型加载和空目录状态，加载失败时可查看原因并重试，且仍可切换设备与 Agent；运行时启动不再等待所有历史会话的能力刷新。（[#518](https://github.com/anywhere-labs/Agents-Anywhere/pull/518)、[#523](https://github.com/anywhere-labs/Agents-Anywhere/pull/523)）

- 附件上传与下载改为流式处理，发送或打开大文件时不再整包占用服务端内存；图片附件同时提供缩略图地址，浏览大图更省流量。（[#492](https://github.com/anywhere-labs/Agents-Anywhere/pull/492)）

- 修复 Codex 查看图片的记录显示为 `unknown` 的问题，现可点击图片路径打开预览。（[#491](https://github.com/anywhere-labs/Agents-Anywhere/pull/491)）

- 修复接入 Codex 已有会话后，补入的旧消息出现在最新消息下方、历史消息交错或重排后顺序没有更新的问题；升级后同步会自动校准已有记录。（[#480](https://github.com/anywhere-labs/Agents-Anywhere/pull/480)）

- Pi 接入：
  - Web、Desktop、Android 和 iOS 会话列表统一显示 Pi 官方单色图标，并随应用主题着色。（[#514](https://github.com/anywhere-labs/Agents-Anywhere/pull/514)）
  - 沿用 Codex 的 Agent、模型、权限和发送入口，各端自动加载工作区模型；
  - 支持首条及后续附件、工具审批、运行中追加指示和会话恢复；
  - 可以浏览本机原生历史，退出对应 CLI 会话后用「继续任务」恢复原会话；
  - 检测到外部历史变化时停止继续写入；
  - 附件卡片在历史同步和恢复后仍然保留，运行中追加的指示和扩展自动发送的消息各自单独显示，不会和你的消息混在一起；
  - 所选模型不支持图片时，各端在发送或新建前就会提示，会话仍可继续使用，在执行前被拒绝的消息显示为失败；
  - 本机 Pi 支持 1.2.0 及之后的 1.x 版本，不再只认 1.4.0；升级本机 Pi 后已有的 Pi 实例可以继续使用，遇到不兼容的版本会说明原因；
  - 本机 Pi 尚未登录或没有可用模型时，新建会话会提示先运行 `pi` 完成登录或模型配置，不再只显示「Agent 初始化未完成」。

  [#484](https://github.com/anywhere-labs/Agents-Anywhere/pull/484)、[#509](https://github.com/anywhere-labs/Agents-Anywhere/pull/509)

- Desktop 刷新本机设备列表时不再反复返回 Connector 启动页。（[#484](https://github.com/anywhere-labs/Agents-Anywhere/pull/484)）

- Connector 上报的时间线条目序号超出范围时只拒绝这条上报，同批其他消息照常保存，不再让整个会话之后的消息都存不进数据库；升级前已经积压的条目会按原顺序排到时间线末尾保存，持续写入失败的会话也不再每秒重试刷屏日志。（[#464](https://github.com/anywhere-labs/Agents-Anywhere/pull/464)）
- 现在可以把本机安装的 Hermes Agent 作为 Agent 使用：支持对话、工具审批、文本和图片附件、运行中追加指令、中断与恢复；暂不支持浏览 Hermes 的旧会话。（[#591](https://github.com/anywhere-labs/Agents-Anywhere/pull/591)）
- Hermes、Pi 等 ACP Agent 未安装、ACP 入口不可用、需要登录、无法创建或恢复会话时，Web、Desktop、Android 和 iOS 按界面语言显示统一说明，英文界面不再出现中文。（[#599](https://github.com/anywhere-labs/Agents-Anywhere/pull/599)）
- 会话很多或多个会话同时运行时，会话列表的实时刷新不再拖慢 Server 数据库：读取会话列表不再逐个去查每个会话的最新记录，同一用户的连续变化最多每 2 秒合并推送一次，部署者可用 `AGENT_SERVER_DASHBOARD_MIN_INTERVAL_SECONDS` 调整。（[#552](https://github.com/anywhere-labs/Agents-Anywhere/pull/552)、[#595](https://github.com/anywhere-labs/Agents-Anywhere/pull/595)）
- 处理变慢时，同一条流式消息的旧版本不再持续积压占用 Server 内存；长时间运行的 Server 内存缓慢上涨时，部署者可以设置 `AGENT_SERVER_MALLOC_TRIM_INTERVAL_SECONDS`（例如 `300`），让每个工作进程定期把已释放的内存还给系统；默认不开启。（[#586](https://github.com/anywhere-labs/Agents-Anywhere/pull/586)、[#616](https://github.com/anywhere-labs/Agents-Anywhere/pull/616)）
- Connector 断线重连或集中补传积压记录时，会话写入不再卡住数小时，也不再长期占着数据库连接、阻塞清理，进而拖垮整个服务；许多会话同时写入时，也不再全部报数据库连接超时。（[#556](https://github.com/anywhere-labs/Agents-Anywhere/pull/556)）
- 使用 Redis 的部署里，Connector 断线重连时个别会话不再约 5 分钟写不进新消息、同步反复失败。（[#592](https://github.com/anywhere-labs/Agents-Anywhere/pull/592)）
- Connector 刚连上或断开时开启接管，输入框不再仍显示只读、需要重新进入会话才能发送；这期间删除会话，也不再导致同一设备上其他会话的可用功能不刷新。（[#645](https://github.com/anywhere-labs/Agents-Anywhere/pull/645)）

### Codex 与 Claude

- 使用 Codex 时，Connector 长时间运行不再逐渐占满文件句柄，不再因「Too many open files」连不上服务器、设备变成离线；读写计划记录后也不再留下未关闭的数据库文件。（[#632](https://github.com/anywhere-labs/Agents-Anywhere/pull/632)）
- Claude 的动态唤醒在等待时会保留原进程，恢复会话后的首条消息会与旧后台任务通知区分，通知伴随消息且 Claude 未回复时会显示错误。（[#619](https://github.com/anywhere-labs/Agents-Anywhere/pull/619)）
- 修复 Codex 接管后原客户端离线导致发送失败、停止无效，以及任务已完成却仍显示运行中的问题；发送结果未知时不会自动重发消息，恢复旧任务状态时不会结束新回合或重复报告完成。（[#541](https://github.com/anywhere-labs/Agents-Anywhere/pull/541)）
- Codex 的定时会话扫描只写入真正变化的会话，会话数量较多的部署数据库写入明显下降，并减少这些写入拖慢其他请求的情况。（[#557](https://github.com/anywhere-labs/Agents-Anywhere/pull/557)）
- Connector 的 Codex 会话清单没有变化时不再重复上报，只每隔约 10 分钟核对一次；重连和启动时的扫描也会错开，故障恢复时不再集中冲击 Server。（[#555](https://github.com/anywhere-labs/Agents-Anywhere/pull/555)）
- Codex 回合失败后只显示错误卡片，不再锁住输入框：可以直接继续发送或重试，下一轮开始时卡片自动消失。（[#581](https://github.com/anywhere-labs/Agents-Anywhere/pull/581)）
- Web、Desktop、Android 和 iOS 可用 `/goal` 设置目标，在输入区上方编辑、暂停、恢复或清除；停止时阻止自动续跑，完成结果留在会话历史中，长目标栏与输入框保持同宽并自动截断正文。（[#539](https://github.com/anywhere-labs/Agents-Anywhere/pull/539)）
- 在 Codex App 或 IDE 窗口里处理审批后，Agents Anywhere 里的会话不再一直显示「等待批准」。（[#532](https://github.com/anywhere-labs/Agents-Anywhere/pull/532)）
- Claude 工具结果里的图片（例如读取截图）不再以原文同步到云端，会话中改为显示 `[Image omitted: image/png, 1.2 MB]` 这样的摘要，不再显示一大段乱码；含大量截图的历史会话不再因请求过大（413）而每轮同步失败。（[#548](https://github.com/anywhere-labs/Agents-Anywhere/pull/548)）
- Codex 和 Claude Code 的历史会话超过服务器单次请求上限时改为分批上传，不再因 413 一直同步失败；服务器仍然拒收的会话会暂停重试（从约 10 分钟起逐次加倍，最长约 6 小时），不再每轮重新读取和上传、拖慢同一设备上其他会话的同步，暂停期间会话标题和状态照常更新。（[#589](https://github.com/anywhere-labs/Agents-Anywhere/pull/589)）
- Server 上同一个会话的写入短暂排队时，Codex 和 Claude Code 的历史会话会在下一轮同步时重试，不再被当成拒收而暂停约 10 分钟以上，后台上报的实时变化也不再因此被丢弃；需要 Server 和 Connector 都升级到本版。（[#535](https://github.com/anywhere-labs/Agents-Anywhere/pull/535)）
- 本机模式的 Pi 不能使用模型网关，切换到 AA 网关时会另建一个受管 Pi 实例，本机 Pi 及其历史不受影响。接入模型网关后恢复 Codex 已有会话时，继续使用会话原来的模型。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- 接入模型网关后，Codex 中原本使用其他服务商（例如 kimi）的会话继续用原来的服务商，不再报「This chat uses …, but your current provider is …」；本机 Codex 是 0.166 或 0.167 时，配置了模型网关的 Codex 会改用 Agents Anywhere 自带的 Codex，避免重启后网关会话无法继续。（[#607](https://github.com/anywhere-labs/Agents-Anywhere/pull/607)）
- Codex 的自动审查（auto-review）记录不再显示为 `unknown`，时间线会写明审查的操作和结果（审查中、已批准、已拒绝、超时或已中止），有理由时一并显示。（[#642](https://github.com/anywhere-labs/Agents-Anywhere/pull/642)）

### 本机连接

- 网络抖动后 Connector 不再永久卡在连接池超时：连续几次拿不到连接时会换用新的连接池，即使实时连接一直没断，历史和 DSH 同步也会恢复上传，设备无需重启桌面端即可恢复在线。（[#580](https://github.com/anywhere-labs/Agents-Anywhere/pull/580)）
- 启用 DSH 时，桌面端启动后或之后再打开 DSH，都不再断开与 Connector 的控制连接，设备保持在线。（[#580](https://github.com/anywhere-labs/Agents-Anywhere/pull/580)）
- macOS 上 Desktop 或本机连接异常退出时，会自动回收残留的 Connector 进程，清理完成后可重新启动本机连接。（[#628](https://github.com/anywhere-labs/Agents-Anywhere/pull/628)）
- 电脑关机、重启或注销时，Desktop 不再弹出「退出 Agents Anywhere？」阻止关机，而是直接停止本机连接并退出；需要确认的用户可以打开「关机时询问是否退出」。在 Desktop 里手动退出时仍会确认。（[#596](https://github.com/anywhere-labs/Agents-Anywhere/pull/596)）
- Desktop 登录时静默启动会在本机连接正常或仍在准备时保持隐藏，安装器从后台重新启动也不会拉起隐藏窗口，遇到本机连接被占用、归属检查失败或设备凭据失效时会自动打开一次窗口，凭据失效时可在窗口中重新连接。（[#403](https://github.com/anywhere-labs/Agents-Anywhere/pull/403)、[#627](https://github.com/anywhere-labs/Agents-Anywhere/pull/627)）
- Desktop 和 DSH 插件的设置里新增「Connector 网络」，可选跟随系统、直连或自定义代理；Connector 的接口请求、实时连接和终端都走同一条路，日志里记录实际走的路径。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- 在系统代理里把服务器地址加入例外现在对 Connector 生效；只设置 `NO_PROXY` 不再让 Connector 绕过系统代理。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- 系统代理开关开着但本机代理软件已退出时，Connector 改为直连，不再一直连不上服务器。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- `NO_PROXY` 里出现 `[::1]` 或写法有误的条目时，Connector 不再启动失败。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- Windows 和 macOS 上 Connector 改用系统证书库校验服务器证书，不再因为 Python 自带或读到的证书过期而报「certificate has expired」；证书被拒时日志会说明可能是本机证书库的问题。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- Intel Mac 首次准备 Connector 环境时不再因为缺少预编译包而长时间卡在编译 `cryptography`。（[#549](https://github.com/anywhere-labs/Agents-Anywhere/pull/549)）
- 本机 Connector 持续无响应时自动重建后台并恢复连接，短暂故障或主动停止时不会自动重启。（[#522](https://github.com/anywhere-labs/Agents-Anywhere/pull/522)）
- Codex 版本检测不再阻塞发现和配置验证期间的心跳与本机控制，并避免 Windows 管道读取线程卡住导致检测超时失效。（[#522](https://github.com/anywhere-labs/Agents-Anywhere/pull/522)）

### 本机连接、所有权与日志

- 管理员删除用户时，会先删除该用户的设备及其项目和会话，不再留下无主设备；用户项目里还有会话时返回冲突提示，不再报服务器错误。（[#550](https://github.com/anywhere-labs/Agents-Anywhere/pull/550)）
- 在 Web 里停止或删除运行时实例后，Connector 不再每 30 秒为它打一条日志，重连服务器时也不再为每个这样的实例输出带 traceback 的 ERROR；因其他原因不可用的实例改为一条说明原因的 INFO。（[#398](https://github.com/anywhere-labs/Agents-Anywhere/pull/398)）

### DSH 同步

- 首次同步大量或很长的会话时，即使有 Agent 正在持续输出，也不再因事件积压反复从头同步、一直停在「正在同步 DSH 会话…」；积压过多时只重新校准占用最多的那个会话。（[#511](https://github.com/anywhere-labs/Agents-Anywhere/pull/511)）
- 上传同步数据（包括会话的完整历史）时连接偶尔中断或 Server 短暂返回 5xx，会先自动重试，不再立即中断并重新同步全部会话。（[#511](https://github.com/anywhere-labs/Agents-Anywhere/pull/511)、[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- 较长的 DSH 会话（历史在 45 MiB 以内）重新同步时一次提交完，Server 只改写有变化的消息，不再先删掉后半段历史再重新写入；同步中途出错，其他设备上也不会只剩前半段历史。（[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- 代理拒收过大的同步请求（413）时，Connector 会自动缩小分页重新上传，很长的 DSH 会话不再因此停止同步。（[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- DSH 上传很长的会话历史时，同一设备上 Codex、Claude 等其他会话的实时消息不再排队等它传完。（[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- DSH 会话流式输出时，连续的回复更新改为约每 0.25 秒提交一次，Server 的请求量和写入量明显下降。（[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- 被 Server 拒收的 DSH 会话改为按退避时间重试，不再每次有新变化就整段重新上传；DSH 同步重连或重建后也会记得这些会话，不会马上再传一遍。（[#525](https://github.com/anywhere-labs/Agents-Anywhere/pull/525)）
- DSH 0.2.2 的实验性 Computer Use 请求控制应用时，授权提问重新出现在 AA 里并以中文显示，可以在手机上选择允许或拒绝；这类提问只能从给出的选项中选择。（[#538](https://github.com/anywhere-labs/Agents-Anywhere/pull/538)、[#540](https://github.com/anywhere-labs/Agents-Anywhere/pull/540)）
- 在 DSH 0.2.2 上安装 DSH 插件时，不再提示 Cordis、Schemastery 版本不满足。（[#538](https://github.com/anywhere-labs/Agents-Anywhere/pull/538)）
- DSH 会话发消息后，如果这一轮出错，会话里会显示带原因的错误卡片；如果这一轮正常结束却没有回复，会显示「DSH 本轮没有回复」的提示，不再悄悄回到空闲。卡片不会锁住输入框，下一轮开始时自动关闭。因限流、超时、连接中断等可以重试的错误失败时，卡片上会出现「继续」，点一下 DSH 就接着生成，不用重新发送消息（需要 DSH 0.2.2-rc.3 及以上）。（[#644](https://github.com/anywhere-labs/Agents-Anywhere/pull/644)、[#649](https://github.com/anywhere-labs/Agents-Anywhere/pull/649)）
- Windows 上在插件设置里点「打开数据目录」或「打开日志目录」时，目录打开后不再同时提示「无法打开目录」。（[#637](https://github.com/anywhere-labs/Agents-Anywhere/pull/637)）
- DSH 插件的账号登录 7 天到期后，同步不再悄悄停止：重启 DSH 时 Connector 会用本机设备凭据继续连接，面板提示登录已过期并提供「重新登录」，只有手机连接等账号功能需要重新登录后才能用。（[#636](https://github.com/anywhere-labs/Agents-Anywhere/pull/636)）
- DSH 开机自启时网络或服务器还没就绪，插件会自动重试启动 Connector 直到上线，面板显示失败原因和下次重试时间，不再停在「运行异常」等手动点「连接」。（[#636](https://github.com/anywhere-labs/Agents-Anywhere/pull/636)）
- 修复安装主题等其他插件后「远程控制」面板无法通过关闭按钮、Esc 或遮罩关闭，以及焦点被无关浮层干扰的问题。（[#615](https://github.com/anywhere-labs/Agents-Anywhere/pull/615)）
- 经本地代理上传大批量会话时，不再因为等待服务器响应超过 60 秒而反复失败；上行很慢（低于约 64 KB/s）时每次重试会等得更久，不再在同一个大会话上反复重传、卡住后面所有会话的同步；上传失败的日志会写明错误类型、数据大小和耗时。（[#551](https://github.com/anywhere-labs/Agents-Anywhere/pull/551)、[#593](https://github.com/anywhere-labs/Agents-Anywhere/pull/593)）
- 连不上服务器时，DSH 插件会重发当前批次并在恢复后继续，不再断开同步后重新扫描全部会话。（[#551](https://github.com/anywhere-labs/Agents-Anywhere/pull/551)）
- Server 上同一个会话的写入短暂排队（等锁超时或数据库连接用完）时，DSH 插件会退避后重发这一批，不再断开同步、重新扫描全部会话，会话也不再一直显示「正在工作」；需要 Server 和 Connector 都升级到本版。（[#535](https://github.com/anywhere-labs/Agents-Anywhere/pull/535)）
- Connector 启动后短暂忙碌时，DSH 插件不再判定启动失败并关掉它（`Call deadline exceeded`），设备可以正常上线。（[#558](https://github.com/anywhere-labs/Agents-Anywhere/pull/558)）
- 停用后重新启用 DSH 插件不再报 `ID BridgePayload already exists in the registry`，不需要重启 DSH。（[#558](https://github.com/anywhere-labs/Agents-Anywhere/pull/558)）
- DSH 插件登录和绑定设备时遇到瞬时网络错误会自动重试；可能已送达的写操作不会重复发送。（[#558](https://github.com/anywhere-labs/Agents-Anywhere/pull/558)）
- 内置 uv 缺少执行权限时，DSH 插件会自动修复，不再提示找不到 uv。（[#558](https://github.com/anywhere-labs/Agents-Anywhere/pull/558)）
- 超过 45 MiB（或因代理限制被分页）的 DSH 会话完整同步时，不再把第一页之后的历史整段删掉再写回，只改写有变化的条目；上传中途失败时，服务器上也不再只剩前半段历史。需要 Server 和 Connector 都升级到本版。（[#590](https://github.com/anywhere-labs/Agents-Anywhere/pull/590)）
- Connector 忙碌或同步流被重建时，DSH 不再因 Agents Anywhere 插件的连接调用被取消或超时而整个退出（`Call was cancelled`、`Call deadline exceeded`）。（[#547](https://github.com/anywhere-labs/Agents-Anywhere/pull/547)）
- 本机管理锁的连接意外断开时，DSH 不再因此退出。（[#573](https://github.com/anywhere-labs/Agents-Anywhere/pull/573)）
- DSH 启动后首次同步、同步中断重试或重新同步期间，Runtime 保持「运行中」，Web、Desktop 和 Android 设备页显示「正在同步 DSH 会话…」；这段时间可以正常打开会话、回答审批、发消息和新建会话，不再报 `runtime is not running (status='starting')`，审批卡片也不会消失；只有 DSH Bridge 断开时才显示不可用。（[#512](https://github.com/anywhere-labs/Agents-Anywhere/pull/512)）
- 同步全部 DSH 会话时，DSH 中已打开或正在运行的会话先完成同步，正在使用的会话在同步过程中就能实时看到回复，不再等全部会话同步完。（[#512](https://github.com/anywhere-labs/Agents-Anywhere/pull/512)）
- DSH 同步批次被拒绝时，Connector 日志会记录拒绝原因和判定字段，日志中的错误也会带上完整堆栈，便于排查同步反复中断。（[#512](https://github.com/anywhere-labs/Agents-Anywhere/pull/512)）
- 首次导入或重新同步 DSH 会话后，会话列表按最后使用时间排序，和 DSH 桌面端侧边栏一致，不再按同步先后打乱。（[#404](https://github.com/anywhere-labs/Agents-Anywhere/pull/404)）

### Web 与 Desktop 界面

- 新标签页的搜索框现在会在工作设备上按文件名搜索这个对话的目录（跳过 `node_modules`、`.git` 等重目录），点结果直接在新标签页打开；新标签页还会列出其他打开的标签页、最近打开过的文件，以及 Git 分支和未提交的改动文件。（[0f41db2b](https://github.com/anywhere-labs/Agents-Anywhere/commit/0f41db2b1ad328a56dda984c7cd6105d654fb083)）
- 对话右侧的面板改成标签页，可以像浏览器一样新开、关闭和切换：空白标签页提供搜索框和打开文件、改动、终端的快捷入口，下面列出这个对话的计划、任务清单、产物、命令日志、后台任务和改动过的文件，点开即可查看；产物和日志默认收起，长对话也不会被大量日志淹没。打开文件会在新的标签页里显示，不再替换当前的文件标签，文件面板也改成可以逐层展开的文件树。（[e149b8b3](https://github.com/anywhere-labs/Agents-Anywhere/commit/e149b8b31d8dca3f4d18751016ca2783daceb75a)、[1b52cf52](https://github.com/anywhere-labs/Agents-Anywhere/commit/1b52cf52a007870635b6fe1da6d1f824cba37828)）
- 终端的控制栏移到了终端下方；没有人在控制的终端打开后会自动接管，不用再点「接管」或先敲一下键盘。（[1b52cf52](https://github.com/anywhere-labs/Agents-Anywhere/commit/1b52cf52a007870635b6fe1da6d1f824cba37828)）
- 面板开着的标签、当前标签以及终端和文件的绑定会随对话保存在工作设备上，换一个浏览器或客户端打开同一个对话，看到的是同一套面板；面板变窄时标签页只显示图标，快捷入口改为竖排。（[1b52cf52](https://github.com/anywhere-labs/Agents-Anywhere/commit/1b52cf52a007870635b6fe1da6d1f824cba37828)）
- 侧边栏的「最近」分组改名为「临时对话」，仍显示在项目下方，设备设置里临时对话目录的说明也一起改了；修复鼠标移到项目区域时，项目下所有对话都显示「更多」按钮的问题。（[1b52cf52](https://github.com/anywhere-labs/Agents-Anywhere/commit/1b52cf52a007870635b6fe1da6d1f824cba37828)、[6c172077](https://github.com/anywhere-labs/Agents-Anywhere/commit/6c172077185b233b84d6fda6f43ec61ad358754a)）
- 上下文用量悬浮窗里的进度条现在能看到未填充的部分。（[e149b8b3](https://github.com/anywhere-labs/Agents-Anywhere/commit/e149b8b31d8dca3f4d18751016ca2783daceb75a)）
- Web 对话里已经选中文字时，右键打开浏览器自带菜单；没有选中文字时仍可复制文本、item ID 和 item JSON。（[#416](https://github.com/anywhere-labs/Agents-Anywhere/pull/416)）
- 新建 ACP 会话时，模型加载状态显示在 Agent 旁边，不再出现在输入框上方。（[#606](https://github.com/anywhere-labs/Agents-Anywhere/pull/606)）
- Desktop 的「关机时询问是否退出」开关统一放在「设置 → 启动与通知」，不再出现在 Desktop 设备详情页；其他客户端修改的设置仍会同步，设备离线时修改，会在它下次上线时生效。（[#596](https://github.com/anywhere-labs/Agents-Anywhere/pull/596)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）
- Web 与 Desktop 切回最近查看的会话时立即显示消息并恢复阅读位置，随后补齐新消息和运行信息，修复重连时漏补消息，以及切换会话或刷新登录凭据时消息、审批与模型和权限选择的状态错乱；Web 在模型或权限列表不可用时保留历史，确认会话已删除或无权访问时清除旧消息与缓存。（[#609](https://github.com/anywhere-labs/Agents-Anywhere/pull/609)、[#618](https://github.com/anywhere-labs/Agents-Anywhere/pull/618)）
- Agent 连接断开后，没有原生历史的会话会显示「恢复会话」，不用新建会话就能接着用，未确认的消息不会自动重发。（[#591](https://github.com/anywhere-labs/Agents-Anywhere/pull/591)）
- Tokens Anywhere 可以用 Agents Anywhere 账号登录：Web 会先显示「登录 Tokens Anywhere」确认页，确认后才向 Tokens Anywhere 提供名称、邮箱和头像，选「取消」则不提供任何信息。部署者设置 `AGENT_SERVER_TOKENS_ANYWHERE_CLIENT_SECRET` 和 `AGENT_SERVER_TOKENS_ANYWHERE_REDIRECT_URI` 后开启。（[#571](https://github.com/anywhere-labs/Agents-Anywhere/pull/571)）
- 侧边栏新增 Tokens Anywhere 入口，仅显示官网手写体字标：已链接账户时直接在页面里打开 Tokens Anywhere 控制台，不用再登录；未链接时点「授权 Tokens Anywhere」一次即可完成链接，Desktop 页面不再重复显示侧栏折叠按钮。不需要时可以在页面上或「设置 → 外观」里隐藏。实例设置了 Tokens Anywhere 地址后才会出现这个入口，自部署实例不需要重新构建。（[#571](https://github.com/anywhere-labs/Agents-Anywhere/pull/571)、[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）
- 「设置 → 模型网关」可以选择默认网关，也可以手动添加模型服务；列表不单列「设备自带配置」，登录授权 Tokens Anywhere 后自动应用其网关，各端不再显示该账户的「应用」按钮，未登录时隐藏 Runtime 区域，退出后会自动切回设备自带配置；修复旧 Pi 受管实例重复切换及更新网关后仍以旧配置启动、核验失败的问题。保存时自动识别协议和模型，不调用模型。地址在内网、连不上或识别不出协议时可以改为手动选择，部署者也可以设置 `AGENT_SERVER_ALLOW_PRIVATE_MODEL_GATEWAYS=1` 允许识别内网地址。离线期间多次切换会在上线后追到最终网关。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）
- 管理员可以在「管理 → 常规」里填写或清空 Tokens Anywhere 地址；已有账户链接时地址会锁定，全部断开后才能修改。Anywhere 账户用「退出」结束链接：使用该网关的 Runtime 先切回默认网关，全部完成后再撤销授权。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- Beta 和实验性的 Runtime 会在状态旁显示「Beta」「实验性」标记。模型网关的 Key 保存后只保留开头和结尾几位；不改 Key 时可以留空，更换地址时需要重新填写。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- 新建会话输入框下方不再显示模型加载时返回的原始错误提示，保留模型状态和重试入口。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)）
- 管理看板打开更快：使用报表改为读取按小时的汇总，耗时不再随使用事件增多而线性增长；顶部的实时状态也不再随设备数和事件数变慢。轮次耗时和审批等待分位数改为统计范围内的全部样本，不再只取最新的 20 万条。（[#472](https://github.com/anywhere-labs/Agents-Anywhere/pull/472)、[#473](https://github.com/anywhere-labs/Agents-Anywhere/pull/473)）
- 点击会话中 Agent 回复的文件超链接（`file://`、带空格或中文的路径、`#L12`/`:行:列` 等）时，现在会在会话内打开预览标签页，不再新开窗口或跳回主页；不支持的格式或读取不到的路径在预览页里提示无法预览，仍可正常查看外链与页内锚点。行内代码里的文件引用也能识别，命令如 `ls -la 文件.pdf` 不会被误当成文件。（[#622](https://github.com/anywhere-labs/Agents-Anywhere/pull/622)）
- Desktop 的颜色主题选「自动（跟随系统）」后，系统外观在浅色和深色之间切换（包括 macOS 按时间自动切换）时界面会立即跟随，不用再手动点一次颜色。（[#638](https://github.com/anywhere-labs/Agents-Anywhere/pull/638)）
- 模型很多时，输入框的模型列表在窗口内滚动，不再伸到 Desktop 标题栏下面导致最上面的模型选不中、思考强度子菜单弹不出来；模型列表和按钮会显示更长的模型名，仍放不下时悬停可看到全名。（[#640](https://github.com/anywhere-labs/Agents-Anywhere/pull/640)）
- 新建会话时，输入框上方不再短暂显示「目标状态暂不可用」。（[#650](https://github.com/anywhere-labs/Agents-Anywhere/pull/650)）

### Android

- Android 会话可以显示 Markdown 图片和 HTML 图片，支持点击放大、双指缩放与加载失败后重试。（[#542](https://github.com/anywhere-labs/Agents-Anywhere/pull/542)）

- 修复开启接管后输入框有时仍提示「当前运行时状态下不可发送消息」、需要重新进入会话才能发送的问题。（[#519](https://github.com/anywhere-labs/Agents-Anywhere/pull/519)）

- Android 可以直接添加和管理 Agent，不必再去桌面端操作：
  - 设备页可以快速添加、配置、重命名、启停和删除 Agent，配置项按 Agent 类型自动生成，包括路径、模型 Gateway、环境变量和自定义模型等；
  - 连接设备后直接打开「为这台设备选择 Agent」，可一键配置；离开配对页后设备才上线时，也会提示添加 Agent；
  - 进入主界面仍没有 Agent 时会弹窗提醒，「添加 Agent」直接打开这个面板；已添加但离线的 Agent 不会误触发提醒；
  - 删除 Agent 配置前会说明关联的会话、消息记录和附件将被永久删除。

  [#513](https://github.com/anywhere-labs/Agents-Anywhere/pull/513)、[#521](https://github.com/anywhere-labs/Agents-Anywhere/pull/521)

- 终端文件页可以预览工作区图片；对话里工具和命令输出提到的工作区截图，点一下即可加载缩略图，再点可打开大图。（[#493](https://github.com/anywhere-labs/Agents-Anywhere/pull/493)）
- 在 Android 上新建会话时不改标题，会话不再全部叫「新建会话」，标题交给 Claude Code 等 Agent 自动生成。（[#364](https://github.com/anywhere-labs/Agents-Anywhere/pull/364)）
- 同步自 Codex 等的会话里，第一条用户消息不再被排到最后，按原来的顺序显示。（[#639](https://github.com/anywhere-labs/Agents-Anywhere/pull/639)）
- Android 13 及以上可以开启 Agents Anywhere 的通知：第一次打开会话时会请求通知权限，系统设置里的通知开关不再是灰色、无法打开。（[#641](https://github.com/anywhere-labs/Agents-Anywhere/pull/641)）
- 折叠屏展开或使用宽窗口时，可以在左侧切换项目和会话、在右侧查看消息，并按需收起侧栏；窄窗口保留手机单栏导航，切换会话或窗口宽度时保留各会话草稿和阅读位置。（[#478](https://github.com/anywhere-labs/Agents-Anywhere/pull/478)）
- 切回最近查看的会话时立即显示已加载的消息，保留历史阅读位置和展开状态，再补齐新消息、运行信息与计划状态；模型或权限列表不可用时仍可阅读历史，历史重建失败时自动重试，迟到的旧请求不会覆盖重建后的历史。（[#618](https://github.com/anywhere-labs/Agents-Anywhere/pull/618)）

- Desktop 设备的详情页新增「设备设置」，可以远程打开或关闭「关机时询问是否退出」。（[#596](https://github.com/anywhere-labs/Agents-Anywhere/pull/596)）
- Agent 连接断开后，没有原生历史的会话可以点「恢复会话」接着用。（[#591](https://github.com/anywhere-labs/Agents-Anywhere/pull/591)）
- Android 的「模型网关」与 Web、Desktop 相同：首页列出网关和「已应用」（不单列「设备自带配置」，退出 Tokens Anywhere 后自动切回），点进网关后再应用、查看配置和 Runtime；Tokens Anywhere 按「账户／模型与连接／Runtime」分页，可以退出账户。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）
- 所选 Agent 换了模型网关后，Android 新建会话页会重新准备并刷新模型列表，不再停留在旧网关的模型上。（[#587](https://github.com/anywhere-labs/Agents-Anywhere/pull/587)）
- Android 内置浏览器登录依赖视口高度的 OIDC 身份提供方时不再白屏，保留正常页头、页脚和登录卡片的布局，登录 URL 和第三方控制台输出不写入应用日志。（[#575](https://github.com/anywhere-labs/Agents-Anywhere/pull/575)）
- 点击会话中的文件链接可直接预览 Agent 生成的 PDF、Word、PowerPoint、Excel、CSV、HTML、Markdown、图片和文本文件，预览页底部提供「下载」「分享」「其他应用打开」，暂不支持预览的格式也可以下载原文件；Agent 回复提到的报告、演示文稿等文件会在消息下方显示为文件卡片。
  - 下载的文件保存到手机「下载/Agents Anywhere」，分享和用其他应用打开时保留原始文件名和扩展名，支持中文文件名和带空格的路径。
  - 设备和会话的文件浏览里点开文档同样进入预览页，文本文件预览页右上角也可以下载、分享或用其他应用打开。
  - Word 和 PowerPoint 97-2003（`.doc`、`.ppt`）只显示文字内容，`.docx`、`.pptx`、`.xlsx` 为简化排版；Markdown 中引用工作设备上的图片会一并显示；Excel 保留原始数值精度，PowerPoint 超过 300 页时提示预览范围，文档损坏、过大或受密码保护时按当前语言显示提示。

  [#567](https://github.com/anywhere-labs/Agents-Anywhere/pull/567)

- Agent 还在输出时往上翻到长回复开头从前往后读或浏览之前的消息，滑动与停留期间正在读的内容和回到底部按钮都不再随新输出跳动闪烁。（[#567](https://github.com/anywhere-labs/Agents-Anywhere/pull/567)、[#624](https://github.com/anywhere-labs/Agents-Anywhere/pull/624)）

### iOS

- Desktop 设备的详情页新增「设备设置」，可以远程打开或关闭「关机时询问是否退出」。（[#596](https://github.com/anywhere-labs/Agents-Anywhere/pull/596)）
- Agent 连接断开后，没有原生历史的会话可以点「恢复会话」接着用。（[#591](https://github.com/anywhere-labs/Agents-Anywhere/pull/591)）
- iOS 的「模型网关」与 Web、Desktop 相同：首页列出网关和「已应用」（不单列「设备自带配置」，退出 Tokens Anywhere 后自动切回），点进网关后再应用、查看配置和 Runtime；Tokens Anywhere 按「账户／模型与连接／Runtime」分页，可以退出账户。（[#515](https://github.com/anywhere-labs/Agents-Anywhere/pull/515)、[#598](https://github.com/anywhere-labs/Agents-Anywhere/pull/598)）
- 所选 Agent 换了模型网关后，iOS 新建会话页会重新准备并刷新模型列表，不再停留在旧网关的模型上。（[#588](https://github.com/anywhere-labs/Agents-Anywhere/pull/588)）

### 文档

- 项目许可证由 MIT 改为 Apache License 2.0，仓库提供许可证全文和 `NOTICE`；此前已发布的版本仍可按原 MIT 声明使用，DSH 插件的 npm 包也会附带这两个文件。（[#594](https://github.com/anywhere-labs/Agents-Anywhere/pull/594)）

## 2.1.0（2026-10-27）

[发布说明](docs/releases/2.1.0.md) · [GitHub Release](https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v2.1.0) · [与 2.0.3 的差异](https://github.com/anywhere-labs/Agents-Anywhere/compare/v2.0.3...v2.1.0)

### 升级须知

- **本机三端一起升级**：Desktop、Connector 和 DSH 插件之间的本机通道改用 MeshCall，2.0.x 与 2.1.0 互不兼容。只升级一端时，2.0.x Connector 会一直停在「等待 DSH」。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- **数据库迁移**：Server 需要执行迁移 `v2_42`–`v2_44`。`/api/v2/admin/dashboard/*` 已删除，2.0.x 的 Web / Desktop 打开看板会得到 404。（[#296](https://github.com/anywhere-labs/Agents-Anywhere/pull/296)、[#299](https://github.com/anywhere-labs/Agents-Anywhere/pull/299)、[#290](https://github.com/anywhere-labs/Agents-Anywhere/pull/290)）
- **移除 SQLite 和 v1 导入工具**：Server 不再支持 SQLite 后端，也去掉了 v1 导入工具。仍在 v1 的部署要先用 2.0.x 完成导入；部署配置里的 `AGENT_SERVER_DB_BACKEND` 可以删除。（[#299](https://github.com/anywhere-labs/Agents-Anywhere/pull/299)）
- **单独安装的 Connector CLI 和 DSH 插件**：PyPI 的 `anywhere-cli` 和 npm 的 `@agents-anywhere/dsh-bridge-next` 同步发布 2.1.0，在 Linux 上用 CLI 或手动安装插件的用户要一起升级。
- **手机端**：Android 和 iOS 的 2.0.3 仍然可以使用，但登录续期、按供应商分组模型、「未同步」状态等需要 2.1.0。

### 会话创建与消息交付

- 新建会话失败后保留草稿、附件和创建请求，可以返回编辑或手动重试；重试前会重新检查模型、权限和 Agent 模式。（[#368](https://github.com/anywhere-labs/Agents-Anywhere/pull/368)）
- 只有 Runtime 实际收到消息才算创建成功。被明确拒绝时清理空会话、暂存附件和运行标记；结果未知时保留会话入口，避免重复创建。（[#368](https://github.com/anywhere-labs/Agents-Anywhere/pull/368)）
- DSH 模型目录尚未就绪时禁止提交，加载失败的目录可以重新加载。（[#368](https://github.com/anywhere-labs/Agents-Anywhere/pull/368)）
- 修复退出登录后迟到的创建响应、后台创建成功时抢占当前页面，以及附件预览的生命周期问题。（[#368](https://github.com/anywhere-labs/Agents-Anywhere/pull/368)）
- 附件下载失败时，会话里会列出没送到的文件名；正文和其他附件照常发送，即使这条提醒本身发送失败也不影响任务。（[#270](https://github.com/anywhere-labs/Agents-Anywhere/pull/270)）
- 下载端断开或传输过期后释放上传任务，修复本地文件中转永久阻塞。（[#270](https://github.com/anywhere-labs/Agents-Anywhere/pull/270)）

### Codex 与 Claude

- 接入 Codex App / IDE 插件的 IPC 协议，在 Codex 窗口里打开的会话也能在 AA 中继续操作，包括发消息、中断、审批、切换模型和权限、发送附件；支持 macOS 和 Windows。（[#299](https://github.com/anywhere-labs/Agents-Anywhere/pull/299)、[#334](https://github.com/anywhere-labs/Agents-Anywhere/pull/334)）
- 新增 `/open-in-codex-app` 和 `/kill-chatgpt` 命令：前者在 Codex App 中打开当前会话，后者退出 App 以释放写锁。（[#299](https://github.com/anywhere-labs/Agents-Anywhere/pull/299)）
- 写入（包括 `/compact`）发往当前持有会话的一方；会话被 Codex App 占着、却没有窗口显示它时，先让正在运行的 App 打开这个会话再发送（由设置「把被锁定的线程交给 Codex App」控制），仍联系不上持有方才报错，不会和 App 抢写锁。（[#437](https://github.com/anywhere-labs/Agents-Anywhere/pull/437)、[#455](https://github.com/anywhere-labs/Agents-Anywhere/pull/455)、[#506](https://github.com/anywhere-labs/Agents-Anywhere/pull/506)）
- 只读取状态或在后台同步时不再接管会话，Codex Desktop 和 AA 可以在同一个会话里同时对话。（[#445](https://github.com/anywhere-labs/Agents-Anywhere/pull/445)）
- Connector 作为 IPC 路由时，为每个请求单独查找处理方，修复两端互相等待 10 秒、导致 AA 的写入被误拦截。（[#446](https://github.com/anywhere-labs/Agents-Anywhere/pull/446)）
- AA 新建的会话会立即出现在 Codex App 里，App 新建的会话也会被立即跟随，两边都不用重启。（[#334](https://github.com/anywhere-labs/Agents-Anywhere/pull/334)）
- 修复 App 发给 AA 会话的消息被吞、Connector 重启后发消息报 502、启动回合超时被误判为失败。（[#334](https://github.com/anywhere-labs/Agents-Anywhere/pull/334)）
- 模型或权限读不到时显示「未同步」，发消息时不再把界面上的回退值写回 Runtime；AA 改过的权限不再被旧值覆盖，切回工作区写入权限时保留目录范围。（[#438](https://github.com/anywhere-labs/Agents-Anywhere/pull/438)、[#334](https://github.com/anywhere-labs/Agents-Anywhere/pull/334)）
- 在 AA 或 Codex Desktop 里修改 Connector 持有会话的模型和权限会立即生效，不再等下一条消息；权限按配置名传递，Desktop 不再把完全访问显示成「请求批准」。（[#453](https://github.com/anywhere-labs/Agents-Anywhere/pull/453)）
- Codex 的异步提问显示为可以作答的表单，答案只投递一次，Connector 重启后仍保持已回答状态。（[#439](https://github.com/anywhere-labs/Agents-Anywhere/pull/439)）
- 实时消息和历史记录中的同一条目不再出现两次（例如搜索）；新一轮开始时就关闭上一轮的失败卡片。（[#433](https://github.com/anywhere-labs/Agents-Anywhere/pull/433)、[#351](https://github.com/anywhere-labs/Agents-Anywhere/pull/351)）
- Claude 的模型名显示实际版本和上下文窗口，兼容 Bedrock、Vertex 等模型 ID；没有标题的会话名会压缩空白、截到 48 字。（[#289](https://github.com/anywhere-labs/Agents-Anywhere/pull/289)、[#219](https://github.com/anywhere-labs/Agents-Anywhere/pull/219)）

### DSH 同步

- 同步时显示「启动中 · 正在同步」，不再显示为错误；同步期间的会话操作不会打断同步。（[#299](https://github.com/anywhere-labs/Agents-Anywhere/pull/299)）
- 被截断的 emoji、乱码等孤立的 Unicode 字符不再让整个同步卡住，同时兼容旧插件的哈希。（[#326](https://github.com/anywhere-labs/Agents-Anywhere/pull/326)）
- 大历史上传更可靠：
  - 超过 8 MiB 的快照分页上传；
  - 先写临时文件再流式发送；
  - 不再受固定 ACK 等待窗口限制；
  - 第一页失败时直接报错，只有后续页会重试。

  [#332](https://github.com/anywhere-labs/Agents-Anywhere/pull/332)、[#324](https://github.com/anywhere-labs/Agents-Anywhere/pull/324)、[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)
- 某个会话的历史被 Server 拒绝时只隔离这个会话，其他会话照常同步。（[#328](https://github.com/anywhere-labs/Agents-Anywhere/pull/328)）
- 状态上报失败不再结束同步任务，任务意外退出后会自动重建。（[#327](https://github.com/anywhere-labs/Agents-Anywhere/pull/327)）
- 同步进度只在数据真正写入后才推进，快照和批次按顺序处理；关闭同步时会取消正在进行的上传和重新抓取。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- 合并重复的失效通知，避免通知洪泛卡住首次扫描；适配 DSH 0.2.1 交互连接中本地所有者的改名。（[#339](https://github.com/anywhere-labs/Agents-Anywhere/pull/339)）
- 插件扫描历史会话后释放缓存，内存不再随会话数增长。（[#431](https://github.com/anywhere-labs/Agents-Anywhere/pull/431)）
- 0 字节的同步状态文件当作空状态处理，Connector 不再一启动就退出。（[#432](https://github.com/anywhere-labs/Agents-Anywhere/pull/432)）
- 没有保存默认 Agent 模式时，新建会话改为跟随 DSH 自己的默认模式，不再报错。（[#410](https://github.com/anywhere-labs/Agents-Anywhere/pull/410)）
- 内容哈希按实际传输的 JSON 计算，插件和 Connector 两侧算出的结果一致。（[#373](https://github.com/anywhere-labs/Agents-Anywhere/pull/373)）
- 插件所选的 PyPI 镜像缺少的包会自动从官方 PyPI 补齐，选清华、中科大、北外镜像时不再必然安装失败，与 Desktop 的处理方式一致。（[#451](https://github.com/anywhere-labs/Agents-Anywhere/pull/451)）
- 插件「设置 → 维护」新增「重装依赖环境」：依赖下载中断或环境损坏时一键删除并重新安装，进行中的安装会被中断，账号、设备连接和设置都保留。（[#452](https://github.com/anywhere-labs/Agents-Anywhere/pull/452)）

### Desktop

- 把本地文件夹拖进侧栏就能创建项目。重复目录、普通文件和一次拖入多项时会给出提示；拖拽结束或窗口失焦时，提示自动消失。（[#82](https://github.com/anywhere-labs/Agents-Anywhere/pull/82)）
- Connector 启动失败时显示真实原因，可以复制错误信息、打开日志目录。（[#294](https://github.com/anywhere-labs/Agents-Anywhere/pull/294)）
- 依赖下载失败时，可以在启动弹窗里切换 PyPI 镜像或 Python 下载镜像、重试，或者「清空缓存并重试」；所选镜像缺少的包会自动从官方 PyPI 补齐。（[#450](https://github.com/anywhere-labs/Agents-Anywhere/pull/450)）
- 启动之后的错误、后台进程退出、Connector 崩溃都会显示出来，后台退出后可以一键重新启动；后台起不来时立即报错，退出也不会再卡住。（[#450](https://github.com/anywhere-labs/Agents-Anywhere/pull/450)、[#383](https://github.com/anywhere-labs/Agents-Anywhere/pull/383)）
- 修复 Windows 中文用户名下首次启动卡在状态检查，以及 Node 或项目路径带空格时开发启动和打包失败。（[#380](https://github.com/anywhere-labs/Agents-Anywhere/pull/380)、[#384](https://github.com/anywhere-labs/Agents-Anywhere/pull/384)）
- 打包时排除用不到的 Router 二进制，修复 macOS universal 打包冲突，安装包也更小。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- 「立即更新」会从官网 www.agents-anywhere.com 下载对应系统的最新安装包（macOS、Windows），不再提示「更新下载暂未开放」。（[#458](https://github.com/anywhere-labs/Agents-Anywhere/pull/458)）

### 本机连接、所有权与日志

- 本机控制和 DSH 桥接改用 MeshCall：Router 意外退出后自动重启；状态和日志断线后接着上次的位置继续，不需要重启 Connector。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- 启动、停止、重启和保存配置按顺序执行，有操作正在进行时新操作直接拒绝；取消配对后，旧流程不会再保存凭据或自动连接。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- 插件管理锁和机器记录锁改为随机端口加连接核实，修复 Windows 保留端口导致的启动失败。（[#329](https://github.com/anywhere-labs/Agents-Anywhere/pull/329)、[#330](https://github.com/anywhere-labs/Agents-Anywhere/pull/330)）
- 插件能识别本地开发版 Desktop，并在关键阶段重新确认由谁管理 Connector，避免两边同时启动它。（[#366](https://github.com/anywhere-labs/Agents-Anywhere/pull/366)）
- 插件和 Desktop 的日志页统一读取集中日志，可以按来源筛选、分页查看，并展示结构化的异常信息；Connector 还没启动时也能看到本次的启动诊断。（[#361](https://github.com/anywhere-labs/Agents-Anywhere/pull/361)、[#365](https://github.com/anywhere-labs/Agents-Anywhere/pull/365)、[#369](https://github.com/anywhere-labs/Agents-Anywhere/pull/369)）
- 日志损坏时自动恢复，日志目录不可用时改为只在内存中记录，日志问题不再阻止 Connector 启动；日志中的 token 和认证头会被脱敏。（[#353](https://github.com/anywhere-labs/Agents-Anywhere/pull/353)）
- 修复代理环境下 `NO_PROXY` 里 IPv6 回环地址的兼容问题。（[#373](https://github.com/anywhere-labs/Agents-Anywhere/pull/373)）

### Web 与 Desktop 界面

- 跳过教程或未添加 Agent 就继续时会提醒配置，进入主界面仍无 Agent 时可直接在弹窗中添加，已添加但离线的 Agent 不会触发空配置提醒，添加期间设备离线也可关闭弹窗。（[#513](https://github.com/anywhere-labs/Agents-Anywhere/pull/513)）

- 管理看板重做：
  - 新增概览、用户、使用量、设备与 Runtime、运行质量视图；
  - 支持选择时间范围，并显示实时指标；
  - 统计改为按事件记录，打开看板时不再重算历史数据；
  - 新增会话读取次数和只读会话统计。

  [#296](https://github.com/anywhere-labs/Agents-Anywhere/pull/296)、[#319](https://github.com/anywhere-labs/Agents-Anywhere/pull/319)
- 管理页和设置页改为侧栏导航，公告、身份认证、邮件和服务配置各自成页；这两类页面不再加载工作区和推送数据。（[#317](https://github.com/anywhere-labs/Agents-Anywhere/pull/317)）
- 在主页和管理 / 设置之间切换时，侧栏左右并排滑动。（[#317](https://github.com/anywhere-labs/Agents-Anywhere/pull/317)）
- 身份认证页按手机和桌面客户端分组，并修正 OAuth 回调地址。（[#317](https://github.com/anywhere-labs/Agents-Anywhere/pull/317)）
- 有多个供应商时，模型列表按供应商分组，同名模型也能分清来源；从 2.0.x 升级的 Server 也会显示分组，Connector 上报的模型目录不再被当作冲突拒绝。（[#411](https://github.com/anywhere-labs/Agents-Anywhere/pull/411)、[#463](https://github.com/anywhere-labs/Agents-Anywhere/pull/463)）
- 修复回复已经结束却一直显示「正在工作」。（[#393](https://github.com/anywhere-labs/Agents-Anywhere/pull/393)）
- 长会话的流式输出更流畅，减少整页重绘和输入卡顿。（[#394](https://github.com/anywhere-labs/Agents-Anywhere/pull/394)）
- 多个任务并行输出时，侧栏里的项目不再反复跳动。（[#311](https://github.com/anywhere-labs/Agents-Anywhere/pull/311)）
- 置顶 / 取消置顶、归档 / 恢复归档分别使用不同的图标。（[#162](https://github.com/anywhere-labs/Agents-Anywhere/pull/162)）
- 代码块统一为新样式，修复开启「减少动态效果」时 Mermaid 图异常放大、初始显示空白。（[#436](https://github.com/anywhere-labs/Agents-Anywhere/pull/436)）
- 登录、注册和找回密码改用原生表单，密码管理器能正确自动填充；按 Enter 和点主按钮都会提交，其他按钮不再误触发提交。（[#375](https://github.com/anywhere-labs/Agents-Anywhere/pull/375)）
- 浏览器标签页图标跟随系统亮暗色切换。（[#401](https://github.com/anywhere-labs/Agents-Anywhere/pull/401)）
- 快速设置里每种 Agent 只显示一次；删除 Runtime 后会真正移除，不再占用配置名额。（[#290](https://github.com/anywhere-labs/Agents-Anywhere/pull/290)）

### Android

- 会话里的 Markdown 表格以卡片显示，支持复制、下载带时间戳的 CSV 和全屏查看，两列表格按内容调整列宽，多列表格可横向滚动，点击号码可呼叫、复制号码或添加联系人。（[#486](https://github.com/anywhere-labs/Agents-Anywhere/pull/486)）

- 扫码登录的 token 过期后自动续期，终端重连前也会刷新凭据，修复项目列表一直加载。（[#260](https://github.com/anywhere-labs/Agents-Anywhere/pull/260)）
- 输入框随软键盘上移，不再被键盘挡住。（[#255](https://github.com/anywhere-labs/Agents-Anywhere/pull/255)）
- Markdown 支持 LaTeX 公式；修复引用块里含代码块或公式时闪退。（[#382](https://github.com/anywhere-labs/Agents-Anywhere/pull/382)、[#390](https://github.com/anywhere-labs/Agents-Anywhere/pull/390)）
- 流式生成时保持当前的阅读位置。（[#428](https://github.com/anywhere-labs/Agents-Anywhere/pull/428)）
- 长会话流式输出的开销降低；模型设置里，不同供应商的同名模型不再被合成一项。（[#394](https://github.com/anywhere-labs/Agents-Anywhere/pull/394)、[#411](https://github.com/anywhere-labs/Agents-Anywhere/pull/411)）
- 「立即更新」会从官网 www.agents-anywhere.com 下载最新 APK。（[#458](https://github.com/anywhere-labs/Agents-Anywhere/pull/458)）

### iOS

- 跳过 Agent 配置或关闭连接引导时会提醒确认，进入主界面尚无 Agent 时可从提醒弹窗打开现有配置面板，没有设备时引导连接设备。（[#513](https://github.com/anywhere-labs/Agents-Anywhere/pull/513)）

- 启动和回到前台时展示公告，已读记录按服务器分别保存。（[#248](https://github.com/anywhere-labs/Agents-Anywhere/pull/248)）
- 模型选择器按供应商分组，与其他端一致。（[#449](https://github.com/anywhere-labs/Agents-Anywhere/pull/449)）
- 不再隐藏 Claude 的中断和空回复消息。（[#321](https://github.com/anywhere-labs/Agents-Anywhere/pull/321)）
- 设置里可以关闭文字浮现动画。（[#321](https://github.com/anywhere-labs/Agents-Anywhere/pull/321)）
- 本地归档改在后台读取，单条损坏的消息不再导致整份归档恢复失败。（[#321](https://github.com/anywhere-labs/Agents-Anywhere/pull/321)）
- 修复重新登录后头像和资料仍对应旧账号。（[#321](https://github.com/anywhere-labs/Agents-Anywhere/pull/321)）
- 流式输出和长会话性能全面优化：
  - 网络数据移出主线程处理，时间线增量更新；
  - Markdown 只重新解析还没写完的部分；
  - 界面只刷新实际变化的部分；
  - 缓存消息、代码高亮、头像和登录信息；
  - 断线重连后积压的消息一次性显示；
  - 只保存有变化的会话，发消息前不再等待全部会话写盘。

  [#321](https://github.com/anywhere-labs/Agents-Anywhere/pull/321)

### 文档

- README 补回 iOS TestFlight 下载入口，并注明 DeepSeek 官方的 DeepSeek Harness Desktop 不内置 AA 插件。（[#250](https://github.com/anywhere-labs/Agents-Anywhere/pull/250)、[#388](https://github.com/anywhere-labs/Agents-Anywhere/pull/388)）
- DSH 插件说明补充在 DeepSeek Harness Desktop 中安装插件的两种方式：在「插件」页面输入包名，或把提供的提示词发给 DSH 里的 AI 代装；同时说明了升级和卸载的方法。（[#457](https://github.com/anywhere-labs/Agents-Anywhere/pull/457)）

## 2.0.3 及更早

见 [2.0.3 发布说明](docs/releases/2.0.3.md) 和 [2.0.0 发布说明](docs/releases/2.0.0.md)。
