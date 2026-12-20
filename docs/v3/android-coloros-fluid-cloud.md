# Android：ColorOS 流体云适配调研与 UI 方案

> 状态：方案一与方案二已在 `android-v3` 实现（见「当前实现」），多任务沿用 #1271 的通知组；方案三、方案四为草案。实测设备：OnePlus Ace 6（PLQ110），ColorOS 16.0.3（PLQ110_16.0.3.502(CN01)），Android 16 / API 36。

## 结论速览

ColorOS 16 上进入流体云有两条路：

| 路线 | 需要什么 | 结论 |
| --- | --- | --- |
| A. 官方泛在服务 SDK（[文档 12658](https://open.oppomobile.com/documentation/page/info?id=12658)） | 接入 `SeedlingTool` / `SeedlingCardWidgetProvider`，用 OPPO 的 `.oml` 模板做卡片并打成 `.upk`，在潘塔纳尔服务库上架；常驻时长超过 5 分钟、主动展开面板需白名单 | UI 由 OPPO 模板渲染，App 只供数据；需要 OPPO 开放平台账号与上架流程，工作量与运营成本高 |
| **B. Android 16 原生「推广的持续通知」（Promoted Ongoing / Live Updates）** | 普通通知 + `requestPromotedOngoing` + 允许的样式 + 用户打开「实时更新」 | **已在真机验证可进入流体云**，无需 SDK、无需上架，并可用 ColorOS 私有 extras 微调胶囊和卡片 |

**建议走路线 B**：它同时是 Android 16 的标准 Live Updates，在原生 Android / Pixel 上表现为状态栏胶囊，在 ColorOS 16 上进入流体云，一份代码两边生效。路线 A 只在需要 OPPO 专属富卡片时再考虑。

## 路线 B 的生效条件（逆向 + 实测）

ColorOS 16 的 SystemUI 有一条 LiveAlert 管线，来源有三个：seedling（泛在服务）、classic（OPPO 自有）、`NotificationLiveAlertProvider`（普通通知）。普通通知要被它接住，需同时满足：

1. 通知是 ongoing，并且有标题；
2. 样式是 `ProgressStyle`、`BigTextStyle`、`CallStyle` 之一，或不设样式（Standard）；
3. extras 带 `android.requestPromotedOngoing = true`（`NotificationCompat.Builder.setRequestPromotedOngoing(true)`）；
4. 渠道重要性高于 `IMPORTANCE_MIN`，**`IMPORTANCE_LOW` 也可以**；
5. App 拥有 `POST_PROMOTED_NOTIFICATIONS`，即 `NotificationManager.canPostPromotedNotifications()` 为 `true`。

第 5 条是关键差异：在 ColorOS 16.0.3 上，这个权限对应的 appop（163）**默认是 `ignore`**，声明了权限也不会自动获得。

- 用户可以在「设置 › 通知 › <App> › 实时更新」中打开开关，开关写入 appop。
- **只有在 Manifest 中声明了 `android.permission.POST_PROMOTED_NOTIFICATIONS` 的 App 才会出现这个开关。**
- 可用 `Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS`（`android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS`，带 `EXTRA_APP_PACKAGE`）直接跳到该页。在测试机上，它解析到 `com.android.settings/.Settings$AppNotificationSettingsActivity`。
- 系统侧（非用户操作）走 `NMSExt.setPackagePromotePolicy`，推测是 OPPO 的白名单，第三方 App 无法自行获得。

### 实测记录

所有实测都用一个独立的探针包 `dev.agentsanywhere.fluidprobe`，测试后已卸载。未改动正式 AA 安装包及其设置。

| 实验 | 结果 |
| --- | --- |
| `ProgressStyle` + LOW 渠道，未授予实时更新 | `canPostPromotedNotifications=false`，flags 不含 `FLAG_PROMOTED_ONGOING`；**不进流体云**，并且 LOW 渠道的状态栏图标被 ColorOS 隐藏（`isOplusNormalSilent`） |
| 同上，授予实时更新后 | `canPostPromotedNotifications=true`，flags `0x4000a`（含 `FLAG_PROMOTED_ONGOING`）；SystemUI 日志 `NotificationLiveAlertProvider-->post` → `LiveAlertModel type LIVE` → `onShow-capsule`，**进入流体云** |
| 更新进度 4/7 → 5/7 | 胶囊与卡片跟随更新，不重复弹出 |
| `BigTextStyle` + 自定义 JSON（审批卡） | 被接收，卡片模板按 JSON 选择，说明 `oplusLiveAlertCustomUi` 被解析 |
| 发布通知的 App 在前台 | 胶囊自动隐藏（`front: true`），切到后台后出现 |
| 锁屏 | 进度卡片在锁屏上正常显示（肉眼确认） |
| 胶囊外观 | 彩色 Agent 徽标（含设备色圆点）+ 琥珀色「待确认」正常显示（肉眼确认） |
| 审批卡片 `endActionBtns` 放两个按钮 | **只显示第一个按钮**（列表完整传入，但卡片只画一个） |
| 长时间常驻 | 未测完，见下文「常驻时长」 |
| 用户在通知栏清除 | 通知与胶囊一起消失（推广的 ongoing 通知仍可被划掉） |

### 常驻时长

**尚未测出。** 测试机 SystemUI 的状态里有 `capsuleTimeOut: 300000`（5 分钟），但同时 `timeOutDurationEnable=false`；另有一条 `CapsuleBubbleEx register bubble task time=600000`（10 分钟）。推测普通通知来源的胶囊不受 5 分钟限制，但这条没有实测：7 分钟常驻测试在 67 秒时被打断。当时通知从通知栏被移除（ColorOS 私有原因码 `10020`，App 自身移除计数为 0），时间点与通知栏处于展开状态吻合，很可能是用户手动清除。

这带出一条已确认的约束：**Android 14 起，非前台服务的 ongoing 通知可以被用户划掉**，推广后也一样，划掉后会同时离开流体云。AA 应把「用户划掉」视为本会话的「不再显示」，在阶段变化（例如进入待确认）之前不要立即重发。

实现时建议在运行阶段每次状态变化都更新通知（已实测更新不会重复弹出）。是否还要定时「心跳」刷新以防胶囊超时，等补测结论后再决定。

## ColorOS 私有 extras（逆向 SystemUIPlugin 所得，非公开 API）

这些键只在 ColorOS 上生效，其他系统会忽略，可以放心附加。它们不是公开契约，任何一版 ColorOS 都可能调整，实现时必须作为「锦上添花」处理，缺失时也要表现正常。

| extras 键 | 类型 | 作用 |
| --- | --- | --- |
| `oplus_small_icon` | `Icon` | 胶囊与卡片使用的**彩色**图标；缺省时用单色 small icon |
| `oplus.shortCriticalTextColor` | `int` | 胶囊右侧文字颜色 |
| `android.shortCriticalText` | `String` | 胶囊右侧文字（标准 API：`setShortCriticalText`）；缺省时退回标题 |
| `oplusLiveAlertCustomUi` | JSON 字符串 | 胶囊与卡片模板，见下 |
| `lottieRes` | — | 胶囊动画（未验证） |

`oplusLiveAlertCustomUi` 的结构（由 Gson 解析）：

```json
{
  "version": 1,
  "capsule": {
    "template": "NORMAL_STYLE | ICONS_STYLE",
    "iconList": "<extras 键，ArrayList<Bundle{icon,key,roundType,innerShadow,desc}>，最多 3 个>",
    "dotNum": 0,
    "markIcon": "<extras 键，Icon>",
    "remind": false,
    "contentDescription": "Agents Anywhere"
  },
  "card": {
    "template": "STANDARD_STYLE | PROGRESS_STYLE | CALL_STYLE | CUSTOM_STYLE",
    "titleColor": 0,
    "contentColor": 0,
    "endActionBtns": "<extras 键，ArrayList<Notification.Action>>",
    "markIcon": "<extras 键，Icon>"
  }
}
```

卡片内容来自标准字段：标题、正文、subText、largeIcon，以及 `ProgressStyle` 的进度和起止图标；`CUSTOM_STYLE` 使用 `contentView`。

实测补充：

- `PROGRESS_STYLE` 卡片右上角显示的是通知的 small icon（AA 中为 `ic_stat_agents_anywhere`）；`STANDARD_STYLE` 卡片左侧显示 largeIcon。
- `endActionBtns` 只渲染列表中的第一个按钮，不能并排放「拒绝」「允许」。
- 卡片 `markIcon` 在实测中没有可见效果，实现中不再使用。

## UI 方案

胶囊宽约 300 px，紧贴打孔区，左侧放图标，右侧放一段短文字。卡片是用户点按或下拉后的展开态。下列方案都沿用 iOS 灵动岛的语义（`ios-v3/LiveActivityExtension/SessionLiveActivityWidget.swift`）：左边是 Agent，右边是阶段；阶段颜色与 iOS 一致：待确认琥珀 `#FBBF24`、完成绿 `#4ADE80`、出错红 `#F87171`。

### 方案一：Agent 徽标 + 阶段短语（推荐，与 iOS 对齐）

```
 胶囊   ( [C•]   ◖ ● ◗   运行中 )      [C•] = Agent 彩色徽标 + 设备色小圆点
                         3/7            有待办进度时显示 N/M
                         待确认         琥珀色
                         已完成         绿色
                         出错           红色
```

- 胶囊：`oplus_small_icon` 用现有 `NotificationIconBitmapRenderer` 渲染的 Agent 徽标（右下角设备色圆点）；`shortCriticalText` 按阶段取「运行中」/「N/M」/「待确认」/「已完成」/「出错」，`oplus.shortCriticalTextColor` 取阶段色。
- 卡片：运行中用 `ProgressStyle`（有待办时显示 N/M 进度条，起止图标为 Agent 与设备）；标题是会话标题，正文是当前步骤（沿用 `LiveUpdatePrivacy` 脱敏），subText 是「设备名 · 状态」。
- 优点：改动最小，与 iOS 一致，标准 Android 16 上也是同样的观感。

### 方案二：审批优先的「可操作」卡片

- 胶囊同方案一，但进入「待确认」时胶囊文字变为琥珀色「待确认」，并通过 `remind` 触发一次提醒展开。
- 卡片用 `BigTextStyle` 显示待审批的命令或文件摘要（E2EE 会话按 `LiveUpdatePrivacy` 只显示通用提示）。
- 卡片右侧只能放**一个**按钮（`endActionBtns` 只渲染第一个）。建议放「拒绝」：误触代价低，可在后台直接执行；「允许」仍进入 App 完成，或放在标准通知按钮中并要求解锁（`setAuthenticationRequired(true)`）。
- 前提：审批动作需要在后台可执行（需要现成的会话连接或推送回执通道）。
- 优点：流体云最有价值的交互；缺点：涉及审批链路，工作量与风险都比方案一大，应在方案一之后单独做。

### 方案三：多会话聚合胶囊

- 多个会话同时运行时，胶囊用 `ICONS_STYLE` 并列最多 3 个 Agent 徽标（`iconList`），超出部分用 `dotNum` 表示；任何一个会话进入待确认时切换为该会话的琥珀胶囊。
- 卡片显示优先级最高的那个会话（复用 `LiveUpdatePlanner` 的排序）。
- 优点：多 Agent 并行时信息密度高；缺点：完全依赖私有 extras，标准 Android 上只能退化为单会话胶囊。

### 方案四：极简「状态点」胶囊

- 胶囊只放 Agent 徽标，不放文字（`shortCriticalText` 设为空格或极短符号），用徽标右下角圆点的颜色表示阶段。
- 适合不想让流体云占太宽的用户，可作为设置项「紧凑胶囊」提供。
- 缺点：颜色是唯一信号，对色弱用户不友好，需配合 `contentDescription`。

## 当前实现

建立在多任务实时更新（#1271：`aa_live_tasks` 通知组、最多 3 个任务、Android 16 `ProgressStyle` 推广）之上，只补充 ColorOS 流体云与通知内操作，不改排序、分组和端到端加密脱敏规则。

### 显示什么

| 场景 | 胶囊 | 卡片 / 通知（解锁） | 锁屏 |
| --- | --- | --- | --- |
| 运行中，有待办 | `3/7` | 标题＝当前待办；正文＝当前动作（如 `$ yarn test`），展开后多一行「任务：任务名」；进度卡片 | `Agent · 设备`／`运行中` |
| 运行中，无待办 | 当前动作：`跑命令` `改文件` `读文件` `搜索` `思考中` `回复中`…，否则 `运行中` | 标题＝动作描述，如 `$ yarn test`、`编辑 LoginForm.tsx`；正文＝任务名 | `运行中` |
| 等待审批 | 琥珀 `待审批` | 标题「Claude Code 想运行命令」；正文 `$ rm -rf build`；按钮「拒绝」「允许（需解锁）」；流体云卡片只放「拒绝」 | `等待确认` |
| Agent 提问 | 琥珀 `有提问` | 标题是问题，正文是选项；一个单选问题且 ≤3 个选项时，选项就是按钮，点按即提交；否则「去回答」打开 App | `等待回答` |
| 计划审阅 | 琥珀 `待审阅` | 计划摘要＋「查看计划」 | `等待审阅计划` |
| 多个任务 | ≥2 个等待：`2 待处理`；只有运行：`3 任务` | 各任务一条通知（#1271） | 状态后加「另有 N 个任务」，不列名称 |
| 完成 / 出错 | 不推广 | 打开中的对话：一次性提醒的正文是最终回复开头 / 出错原因 | — |

- 当前动作、审批命令、提问选项和按钮只来自**打开中的对话**（对话页已有的会话订阅），其他任务沿用 #1271 的标题与状态。
- 端到端加密的云端设备保持 #1271 的脱敏（「已加密」、点按只进入设备页），不显示上述细节，也不挂按钮；局域网直连设备显示完整内容。
- 图标：胶囊（`oplus_small_icon`）与卡片左侧大图标使用 Agent 的真实标志（与 App 顶栏同一组矢量图，白色画在深色圆角底上，`NotificationIconBitmapRenderer.renderAgentLogo`），没有标志的 Agent 退回字母图标。
- 锁屏判断：`SCREEN_OFF` 到 `USER_PRESENT` 之间、或 `isKeyguardLocked` 时视为锁屏；锁屏与解锁时重发实时通知（流体云胶囊与卡片不使用 `publicVersion`）。锁屏时不挂按钮，并带锁屏样式的 `publicVersion`。
- 通知按钮通过 `LiveUpdateActionReceiver`（`goAsync`，最多 9 秒）回到 `AppState.respondInteractionFromNotification`，先用 `LiveUpdateAnswer.validate` 核对请求仍在、动作存在、答案是该问题的选项之一，再发送 `interact`；对话已切换或请求已处理时忽略。

### 代码位置

- `core/…/push/`：`LiveUpdateCard`（解锁 / 锁屏文案、胶囊、ColorOS JSON）、`LiveUpdatePrompt`（审批 / 提问 / 计划 → 文案与按钮，以及 `LiveUpdateAnswer`）、`LiveActivityTracker`（时间线 → 当前动作）；`LiveUpdateSessionEntry` 新增可选的 `activity`、`prompt`，加密时由 `LiveUpdatePrivacy.sanitizeEntry` 丢弃。单测：`LiveUpdatePromptAndActivityTest`。
- `app/…/push/LiveUpdateManager.kt`：文案、按钮、ColorOS extras、锁屏重发；`LiveUpdateActionReceiver`。
- 「设置 › 通知 › 状态栏实时更新」（Android 16+）显示系统「实时更新」开关状态并跳转系统设置（`platform/LiveUpdatePromotionHelper.kt`）。

后续可做：

- 其他任务（非打开中的对话）的当前动作与通知内操作：需要后台订阅这些会话；
- `ICONS_STYLE` 并列多个 Agent 徽标（`iconList` 指向 extras 中的 `ArrayList<Bundle>`，每项 `icon`/`key`/`roundType`/`innerShadow`/`desc`，最多 3 个）——格式已逆向，外观未实测；
- 多版本验证：原生 Android 16（只显示标准 Live Update 胶囊）、Android 15 及以下（退化为普通通知）。

## 其他厂商：小米超级岛（HyperOS）

结论：本实现走的是 Android 16 标准的「实时更新」，不依赖 ColorOS；小米 Android 15 机型上的超级岛是另一套需要授权的私有协议，暂不适配。

- **HyperOS 3.1（Android 16）**：据公开报道，超级岛支持 Android 16 实时更新接口，第三方应用无需小米专属代码即可上岛，本实现理论上直接生效。未实测（手头没有 Android 16 的小米机型，可用小米云测平台 TestIt 的远程真机验证）。
- **HyperOS 3.0（Android 15，实测 Xiaomi 12 Pro，`OS3.0.3.0.VLBCNXM`）**：没有实时更新接口，`requestPromotedOngoing` 被忽略，只显示普通通知。小米私有的焦点通知格式（逆向系统插件 `miui.systemui.plugin` 所得）：
  - extras `miui.focus.param`：JSON，`{"param_v2":{protocol, business, updatable, ticker, tickerPic, aodTitle, baseInfo{type,title,content,subContent}, param_island{islandProperty, bigIslandArea{imageTextInfoLeft{type,picInfo{type,pic},textInfo{title}}, textInfo}, smallIslandArea{picInfo}}, actions[...]}}`；
  - extras `miui.focus.pics`：`Bundle`，键 `miui.focus.pic_xxx` → `Icon`，JSON 中按键名引用；按钮放 `miui.focus.actions`（`miui.focus.action_xxx` → `Notification.Action`）；
  - 本机开关 `content://statusbar.notification` 的 `canShowFocus` 对所有包默认返回 `true`，但渲染前 SystemUI 会联网到 `hyperos.developer.xiaomi.com/xms/app/auth/query` 校验应用授权，未授权返回 `-300 scope mismatch`，渲染取消，只留普通通知（探针 App 实测）。
- 授权途径见小米 HyperOS 开发者文档[接入流程](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2132)：开发者认证 → 创建应用 → 开放服务「小米超级岛」→ 场景预审与方案审核 → 线上验证（调试期可按 OAID 加设备白名单，30 天有效、最多 10 台）。服务端离线推送可经极光推送 `mi_push_type=7` + `mi_live_payload`，同样需要小米授权。

## 已验证 / 未验证

已验证（实测设备 ColorOS 16.0.3）：

- 探针 App：路线 B 的进入条件、`IMPORTANCE_LOW` 可用、实时更新开关是唯一闸门；进度更新、自定义 JSON 被解析、前台隐藏；卡片只渲染第一个 `endActionBtns` 按钮；
- 早期 AA Debug 包（同一套胶囊、文案与按钮，当时基于 #1271 之前的单任务通知）：彩色标志胶囊、琥珀色「待确认」、进度卡片与审批卡片外观、锁屏卡片；锁屏文案与「标题＝当前步骤」已用 `dumpsys notification` 核对；
- 全部逻辑的单测与 `:core:test :app:testDebugUnitTest :app:assembleDebug`。

未验证：

- 基于 #1271 重做后的版本尚未装机复测（多任务通知组中的流体云胶囊、按钮与锁屏重发）；
- 在真机上点按「拒绝」「允许」与选项按钮的完整链路；
- 待办进度：只有单测覆盖。实测机上的 Claude Code 没有 `TodoWrite`，而 AAP Claude 适配器只识别 `TodoWrite`，所以 Claude 会话目前不产生待办进度；
- 胶囊常驻时长上限与是否需要心跳刷新；`lottieRes` 动画、`ICONS_STYLE` 多图标；息屏显示（AOD）；
- 其他 ColorOS 版本（16.0.3 以外）与 OxygenOS / realme UI。
