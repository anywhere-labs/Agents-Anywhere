import { HELP_AGENT_ARTICLES_ZH } from "./content-agents-zh"
import type { HelpArticle, HelpPageId } from "./types"

export const HELP_ARTICLES_ZH: Record<HelpPageId, HelpArticle> = {
  ...HELP_AGENT_ARTICLES_ZH,
  overview: {
    id: "overview",
    title: "帮助中心",
    description:
      "这里是 Agents Anywhere 的使用说明。如果你刚接触这款软件，或者想知道某项设置在哪里、不同加密模式有什么区别、某个 Agent 怎么接入，可以从下面的章节直接查找。",
    keywords: ["概览", "帮助", "指南", "说明", "文档", "介绍", "开始"],
    actions: [
      { href: "/help/settings", label: "查看设置功能", variant: "default" },
      { href: "/help/getting-started", label: "快速上手", variant: "outline" },
    ],
    sections: [
      {
        id: "what-it-is",
        title: "Agents Anywhere 是什么",
        keywords: ["工作台", "桌面端", "网页端", "手机端", "工作原理"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere 是一个跨设备的编码 Agent 工作台。你在自己的工作电脑上运行 Claude Code、Codex、WorkBuddy、DeepSeek Harness、Antigravity、OpenCode 等 Agent，并通过桌面端、网页端、iPhone / iPad 或 Android 随时继续同一段对话、审阅改动、查看文件与运行终端。",
          },
          {
            type: "prose",
            text: "你的代码与 Agent 进程始终运行在**你自己的电脑**上，而不是托管在云端虚拟机里。即使不登录云端账号，桌面端也可以完全离线在当前电脑上直接工作。",
          },
        ],
      },
      {
        id: "explore",
        title: "按主题浏览",
        keywords: ["目录", "导航", "主题"],
        blocks: [
          {
            type: "cards",
            items: [
              {
                href: "/help/getting-started",
                title: "入门与运行模式",
                body: "区分离线本机模式与云端账号，了解如何接入电脑、网页与手机。",
              },
              {
                href: "/help/mobile",
                title: "iOS 与 Android 客户端",
                body: "原生液态玻璃界面、扫码登录、推送与灵动岛实时活动、后台限制说明与平板分栏。",
              },
              {
                href: "/help/settings",
                title: "设置功能",
                body: "梳理全局设置、设备设置和单个 Agent 设置各自管什么、去哪里打开。",
              },
              {
                href: "/help/proxies",
                title: "网络代理",
                body: "说明服务代理、终端代理和单个 Agent 代理的隔离分工与配置方法。",
              },
              {
                href: "/help/security",
                title: "安全、加密与配对",
                body: "标准保护与端到端加密的便利与代价、8 位安全码配对，以及同步加密（PIN）的区别。",
              },
              {
                href: "/help/agents",
                title: "Agent 与更新管理",
                body: "自动发现本机 Agent、版本检测与一键更新、三种模型配置来源与订阅用量。",
              },
              {
                href: "/help/credentials",
                title: "模型网关",
                body: "Tokens Anywhere 一键模板、自定义多协议配置、模型目录与统一「应用到设备」矩阵。",
              },
              {
                href: "/help/agents/claude",
                title: "Claude Code",
                body: "在 Agents Anywhere 中使用 Claude Code：安装、Plan 计划审阅、思考强度与订阅额度。",
                agentIds: ["claude"],
              },
              {
                href: "/help/agents/codex",
                title: "Codex",
                body: "在 Agents Anywhere 中使用 Codex：安装、推理强度、实时插话与订阅用量。",
                agentIds: ["codex"],
              },
              {
                href: "/help/agents/antigravity",
                title: "Antigravity",
                body: "接入 Antigravity 并按需与桌面端共享对话保存位置。",
                agentIds: ["antigravity"],
              },
              {
                href: "/help/agents/dsh",
                title: "DeepSeek Harness",
                body: "支持 DSH Next 与官方 DSH 桌面版，启用插件后在 Agents Anywhere 打开开关即可同步对话。",
                agentIds: ["dsh"],
              },
              {
                href: "/help/agents/workbuddy",
                title: "WorkBuddy",
                body: "连接本机 WorkBuddy 桌面端，把它的对话和模型统一纳入 Agents Anywhere 管理。",
                agentIds: ["workbuddy"],
              },
              {
                href: "/help/agents/more",
                title: "更多 Agent（ACP 与原生 AAP）",
                body: "查看 OpenCode、Cursor、Kilo Code、Goose、Pi 等内置目录 Agent，以及如何添加自定义 ACP / 原生 AAP Agent。",
              },
              {
                href: "/help/workspace",
                title: "工作区与快捷键",
                body: "项目整理、隐藏与找回、排队与插话、文件与图片缩放、端口预览、云盘和全部快捷键。",
              },
              {
                href: "/help/orches",
                title: "Orches 与 @ 协同",
                body: "一键启用后在聊天里输入 @ 引用其他对话、项目、电脑或文件，让 Agent 自动分工接力。",
              },
              {
                href: "/help/sharing",
                title: "设备共享与排障",
                body: "用有时效的链接邀请协作者，以及连接失败、黄点告警、找回隐藏项等常见排障。",
              },
            ],
          },
        ],
      },
      {
        id: "quick-answers",
        title: "最常被问到的 4 件事",
        keywords: ["常见问题", "FAQ", "入口", "找不到设置"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "为什么软件里有好几个「设置」入口？我该点哪一个？",
                answer:
                  "Agents Anywhere 按设置实际生效的范围分成了几个互不干扰的入口：左下角菜单里的 **设置（⌘,）** 管理「此应用」和「账号与云端」；点进某台电脑后的右上角按钮管理 **这台电脑的设备设置**（如远程访问、端到端加密、共享、已隐藏项）；设备页里每个 Agent 旁的设置图标管理 **这一个 Agent 的模型、登录与代理**。",
                defaultOpen: true,
              },
              {
                question: "不登录云端账号可以用吗？",
                answer:
                  "桌面端（macOS / Windows / Linux）可以完全离线使用，直接管理本机的 Agent、对话、文件与终端。只有当你希望从手机、网页或另一台电脑远程访问这台电脑，或跨设备同步模型网关配置时，才需要登录账号。",
              },
              {
                question: "开启了代理但 Agent 还是连不上模型，或者开了代理后软件本身连不上服务器？",
                answer:
                  "软件里的网络代理分三层且**互相完全隔离**：**设置 › 此应用 › 通用** 里的网络代理只影响软件自身登录与连接；**设备设置 › 通用** 里的终端代理只影响交互终端；**设备页 › 单个 Agent 设置 › 通用 › 网络代理** 才影响该 Agent 调用模型。按你需要的那一层单独设置即可。",
              },
              {
                question: "我的对话和代码会上传到云端保存吗？",
                answer:
                  "不会。无论选择「标准保护」还是「端到端加密」，**云端根本不会保存你的任何对话内容和代码文件**。标准保护采用传输层加密，换设备登录即用并支持通知摘要；端到端加密则通过专门设计的加密协议，可以抵抗恶意服务端的攻击，连会话标题和目录名对服务器也完全不可见。如果你使用官方云服务，我们保证绝不会储存你的隐私数据。",
              },
            ],
          },
        ],
      },
    ],
  },

  "getting-started": {
    id: "getting-started",
    title: "入门与运行模式",
    description:
      "这一章先介绍 Agents Anywhere 是做什么的、能帮你解决什么问题，再说明离线本机模式与登录云端账号后的区别，以及如何把电脑、无界面服务器和手机连在一起。",
    keywords: ["入门", "介绍", "作用", "离线", "登录", "桌面端", "手机", "扫码", "服务器", "添加设备", "quickstart"],
    sections: [
      {
        id: "what-it-solves",
        title: "Agents Anywhere 是做什么的，有什么作用",
        keywords: ["介绍", "作用", "解决什么问题", "跨设备", "工作台"],
        blocks: [
          {
            type: "prose",
            text: "如果你平时同时使用 Claude Code、Codex、WorkBuddy、DeepSeek Harness 或其他编码 Agent，常常会遇到几个现实麻烦：不同工具分散在各自的终端和桌面窗口里难统一管理；人离开工位或切到另一台电脑后，看不到任务进度、也没法点确认审批；多个对话之间还得手动来回复制上下文。",
          },
          {
            type: "prose",
            text: "Agents Anywhere 就是用来解决这些问题的**跨设备编码 Agent 工作台**。它的核心作用可以概括为三件事：",
          },
          {
            type: "bullets",
            items: [
              "**统一管理多款 Agent**：把同一台或多台电脑上的各类编码 Agent 收进同一个界面，统一浏览项目、历史对话、文件改动和交互终端。",
              "**离开电脑也能继续工作**：登录后，在手机、平板、网页或另一台电脑上随时查看任务进度、回复提问、批准敏感命令、预览代码与本地网页端口。",
              "**代码和 Agent 始终留在你自己的电脑上**：所有命令执行与文件读写都发生在你的本地设备或你自己的服务器上，云端不托管你的代码库，也不保存对话正文。",
            ],
          },
        ],
      },
      {
        id: "offline-vs-cloud",
        title: "离线本机模式 vs 登录云端账号",
        keywords: ["离线", "云端", "区别", "功能对比"],
        blocks: [
          {
            type: "prose",
            text: "桌面端首次打开即可直接使用，不强制注册或登录。你可以按实际需要决定是否登录账号：",
          },
          {
            type: "table",
            head: ["能力", "离线本机模式（仅桌面端）", "登录云端账号后"],
            rows: [
              ["操作本机所有 Agent、文件与终端", "完全可用", "完全可用"],
              ["本机内跨对话 @ 协同（Orches）", "可用", "可用，并解锁跨电脑协同"],
              ["用手机 / 网页 / 另一台电脑远程访问", "不可用", "可用（可选标准保护或端到端加密）"],
              ["跨设备同步模型网关与偏好设置", "仅保存在当前电脑", "自动同步到所有已登录客户端"],
              ["云盘大文件传输、端口预览与设备共享", "不可用", "可用"],
            ],
          },
        ],
      },
      {
        id: "connect-computer",
        title: "接入你的第一台工作电脑",
        keywords: ["安装", "桌面端", "Linux", "headless", "无界面", "anywhere-cli"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "日常开发电脑：安装桌面端即可",
                body: "在 macOS、Windows 或 Linux 桌面安装 Agents Anywhere 桌面端后，本机连接服务会自动随应用启动。应用会自动检测电脑上已安装的 Claude Code、Codex、WorkBuddy、DeepSeek Harness、Antigravity 等 Agent。",
              },
              {
                title: "需要远程访问时：点击左下角登录账号",
                body: "点击左下角菜单里的 **登录**，选择官方云服务或你的自托管服务器地址完成登录。首次上线这台电脑时，系统会让你选择 **标准保护** 或 **端到端加密**（随时可在设备设置中更改）。",
              },
              {
                title: "无界面 Linux 服务器：使用 anywhere-cli 接入",
                body: "对于没有图形界面的远程服务器，可通过 `npm install -g anywhere-cli` 安装命令行工具，运行 `anywhere-cli login` 与 `anywhere-cli serve` 接入工作台，也支持直接用 `anywhere-cli config` 管理本机 Agent 的模型配置。",
              },
            ],
          },
        ],
      },
      {
        id: "mobile-and-web",
        title: "在手机、平板与网页端继续工作",
        keywords: ["iOS", "Android", "网页", "扫码", "移动端", "登录"],
        blocks: [
          {
            type: "prose",
            text: "登录同一个账号后，你可以在浏览器、iPhone / iPad 或 Android 客户端里看到所有在线的工作电脑，并实时接收任务完成和等待审批的通知。",
          },
          {
            type: "callout",
            title: "手机快速扫码登录",
            text: "如果桌面端已经登录，点击左下角账号菜单里的 **手机扫码登录**（或在 **设置 › 账号与云端 › 账号** 中打开），用手机端扫描二维码即可免输入地址与密码快速登录。",
          },
          {
            type: "prose",
            text: "如果目标工作电脑开启了「端到端加密」，新手机或新浏览器第一次访问它时，需要先完成一次 8 位安全码核对，详见 [安全、加密与配对](/help/security#pairing)。想了解 iPhone、iPad 与 Android 原生客户端的专属特性，请查看 [iOS 与 Android 客户端](/help/mobile)。",
          },
        ],
      },
    ],
  },

  mobile: {
    id: "mobile",
    title: "iOS 与 Android 客户端",
    description:
      "Agents Anywhere 提供面向 iPhone、iPad 与 Android 手机、平板和折叠屏的原生客户端。这一章介绍系统要求、扫码登录、推送通知与灵动岛实时活动，以及移动端的后台连接特点。",
    keywords: [
      "iOS",
      "iPad",
      "Android",
      "手机",
      "平板",
      "折叠屏",
      "液态玻璃",
      "扫码登录",
      "推送",
      "灵动岛",
      "实时活动",
      "后台",
      "分栏",
    ],
    sections: [
      {
        id: "requirements",
        title: "支持设备与系统要求",
        keywords: ["系统版本", "iOS 26", "Android 10", "液态玻璃", "最低版本"],
        blocks: [
          {
            type: "prose",
            text: "移动端客户端专为原生手感设计，采用贴合系统的液态玻璃视觉风格与原生导航交互：",
          },
          {
            type: "table",
            head: ["平台", "最低系统版本", "原生体验亮点"],
            rows: [
              [
                "**iOS / iPadOS**",
                "**iOS 26.0** 及以上",
                "原生液态玻璃界面与触控反馈、锁屏与灵动岛实时活动、iPad 自适应分栏视图",
              ],
              [
                "**Android**",
                "**Android 10（API 29）** 及以上",
                "自适应液态玻璃界面、实时进行中通知、平板与折叠屏分栏布局",
              ],
            ],
          },
        ],
      },
      {
        id: "sign-in-and-pairing",
        title: "扫码快速登录与端到端加密配对",
        keywords: ["扫码登录", "二维码", "已验证应用", "绿锁", "配对"],
        blocks: [
          {
            type: "prose",
            text: "除了在手机上手动输入服务器地址与账号密码登录外，你也可以直接用桌面端或网页端扫码快速登录：",
          },
          {
            type: "steps",
            items: [
              {
                title: "在桌面端或网页端打开「手机扫码登录」",
                body: "点击左下角账号菜单里的 **手机扫码登录**（或前往 **设置（⌘,）› 账号与云端 › 账号**），页面会显示一次性登录二维码。",
              },
              {
                title: "在手机端扫描并在桌面端确认",
                body: "打开 iOS 或 Android 客户端扫描二维码，并在已登录的桌面端点击确认，即可免输入服务器地址与密码完成登录。",
              },
              {
                title: "连接端到端加密电脑时核对安全码",
                body: "iOS 与 Android 原生客户端在端到端加密中会被识别为 **已验证应用（绿色锁标）**。首次连接加密电脑时，按提示在电脑端核对 8 位安全码批准即可。",
              },
            ],
          },
        ],
      },
      {
        id: "notifications-and-live",
        title: "推送通知、灵动岛实时活动与后台说明",
        keywords: ["通知", "推送权限", "灵动岛", "Live Activities", "实时通知", "后台", "省电"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**允许通知权限**：首次登录后建议允许系统通知权限，当 Agent 完成长任务、遇到报错或等待你批准命令时，手机会第一时间提醒你。",
              "**iOS 灵动岛与锁屏实时活动**：在 iPhone 上可以把正在执行的对话固定到 **灵动岛** 与锁屏实时活动，不必频繁解锁就能随时瞄一眼任务状态、步骤进展或审批提示。",
              "**Android 实时通知**：在 Android 上可将进行中的对话固定为实时通知，直接从通知栏查看当前阶段并一键回到对应对话。",
              "**端到端加密设备的隐私边界**：如果某台工作电脑开启了「端到端加密」，发往手机的推送通知只会提示有新动态或待审批，不会包含对话正文摘要。",
            ],
          },
          {
            type: "callout",
            title: "关于移动端后台连接与更新限制",
            text: "为了节省电量，iOS 与 Android 在应用切到后台后会逐步暂停长连接，因此手机不会像桌面端那样一直保持实时流不断线。任务完成或需要审批时会通过系统推送及时提醒你；当你重新点开应用，客户端会自动重连并同步最新对话记录。在 Android 上如需更稳定的后台实时通知，可按系统提示为应用关闭电池优化限制。",
          },
        ],
      },
      {
        id: "tablet-and-layout",
        title: "iPad、Android 平板与折叠屏分栏体验",
        keywords: ["iPad", "平板", "折叠屏", "分栏", "双指缩放", "终端"],
        blocks: [
          {
            type: "prose",
            text: "在屏幕更宽的设备上，移动端客户端会自动切换为更高效的宽屏布局：",
          },
          {
            type: "bullets",
            items: [
              "**自适应双栏视图**：在 iPad、Android 平板或展开态折叠屏上，左侧设备/项目导航与右侧对话界面可并排显示，随时快速切换不同电脑和会话。",
              "**触控优化的文件与终端**：对话中查看图片附件和代码文件支持 **双指捏合缩放**，并保留面向触屏优化的交互终端与云盘文件上传下载能力。",
            ],
          },
        ],
      },
    ],
  },

  settings: {
    id: "settings",
    title: "设置功能",
    description:
      "软件里有全局设置、设备设置和单个 Agent 设置等不同入口，初次使用时容易分不清该去哪里改某项配置。这一章按生效范围梳理各个设置入口和里面的主要选项，帮你快速找到需要调整的地方。",
    keywords: ["设置", "设置功能", "全局设置", "设备设置", "Agent设置", "外观", "休眠", "隐藏"],
    actions: [{ href: "/help/proxies", label: "查看网络代理说明", variant: "outline" }],
    sections: [
      {
        id: "overview-map",
        title: "不同设置入口分别管什么",
        keywords: ["对比", "生效范围", "位置", "同步", "入口"],
        blocks: [
          {
            type: "prose",
            text: "每项设置只出现在它真正生效的地方，避免不同界面里的同名开关互相覆盖。你可以先看下表确定该去哪一个入口：",
          },
          {
            type: "table",
            head: ["设置范围", "去哪里打开", "生效范围", "是否跨设备同步"],
            rows: [
              [
                "**此应用**",
                "左下角菜单 › **设置（⌘,）** ›「此应用」分组",
                "仅当前电脑或当前浏览器里的这一个界面",
                "不同步（离线也可用）",
              ],
              [
                "**账号与云端**",
                "左下角菜单 › **设置（⌘,）** ›「账号与云端」分组",
                "当前登录账号下的全部设备与客户端",
                "自动同步（登录后显示）",
              ],
              [
                "**设备设置**",
                "点开某台工作电脑 › 右上角设置按钮（桌面端也可在左下角点 **打开设备设置**）",
                "仅针对这**一台**工作电脑生效",
                "跟随这台电脑，每台独立",
              ],
              [
                "**Agent 设置**",
                "点开某台工作电脑 › 某个 Agent 右侧的设置图标",
                "仅针对这台电脑上的这**一个** Agent",
                "跟随该电脑上的该 Agent",
              ],
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-global-dark.png",
            srcLight: "/help/img/settings-global-light.png",
            alt: "全局设置弹窗，左侧区分「账号与云端」和「此应用」分组",
            caption:
              "左下角菜单 › 设置（⌘,）：登录后顶部显示「账号与云端」，下方「此应用」在离线和登录时都始终可见。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "this-app",
        title: "此应用（仅影响当前客户端）",
        keywords: ["外观", "主题", "语言", "开机自启", "通知", "展开程度", "排队", "插话", "开发者", "关于"],
        blocks: [
          {
            type: "prose",
            text: "打开 **设置（⌘,）** 后，「此应用」分组在离线和登录状态下都始终可见，只改变当前这一个客户端的习惯和外观：",
          },
          {
            type: "bullets",
            items: [
              "**通用**：深色 / 浅色 / 跟随系统主题、界面语言、桌面端开机自启与静默驻留托盘、侧栏毛玻璃效果、服务网络代理、主对话与侧栏子代理的默认展开程度（精简 / 紧凑 / 标准 / 详细，侧栏子代理默认为详细），以及 Agent 运行中按回车时的默认行为（**排队发送** 或 **插话引导**）。",
              "**通知**：任务完成与等待审批的系统通知、提示音与浏览器推送开关。",
              "**高级**：顶部模糊效果、侧栏拖拽排序、重新查看新手引导、本机已信任设备指纹管理、清除本地缓存，以及桌面端恢复出厂设置。",
              "**开发者选项**：查看本机连接服务运行状态与数据目录路径、开启实验性的 **内置 Orches 助手**（并可选设为首页）或其他实验开关，以及查看连接诊断信息。",
              "**关于**：当前版本号、检查桌面端更新、查看版本更新日志与开源许可。",
            ],
          },
        ],
      },
      {
        id: "account-and-cloud",
        title: "账号与云端（跟随账号同步）",
        keywords: ["账号", "模型网关", "模型凭据", "云端服务", "云盘", "Orches", "授权应用", "同步加密", "PIN"],
        blocks: [
          {
            type: "prose",
            text: "登录账号后，**设置（⌘,）** 顶部会出现「账号与云端」分组，所有更改会自动同步到你的其他客户端：",
          },
          {
            type: "bullets",
            items: [
              "**账号**：个人资料、角色与账户额度（最多可连接设备数、云盘空间、文件保留天数、单文件上限）、手机扫码登录与退出账号。",
              "**模型网关**：集中管理 Tokens Anywhere（含可用余额与充值入口）与自定义多协议供应商（OpenAI / Responses / Anthropic / Gemini），一键同步到各台在线电脑的本地模型引擎并在各 Agent 中随时切换模型；详见 [模型网关](/help/credentials)。",
              "**云端服务**：查看云盘已用空间与端口预览状态（当服务器开启对应能力时显示）。",
              "**Orches 编排**：控制是否在侧栏显示 Orches 入口、一键安装或管理本机 `orches` 命令与 Agent Skill，以及挂载外部 MCP 工具服务。（实验性的内置 Orches 助手开关位于 **设置 › 此应用 › 开发者选项**。）",
              "**授权应用**：查看并随时撤销已授权连接你设备的外部应用或工具。",
              "**同步加密（PIN）**：可选设置只有你知道的同步口令，为云端同步的「模型网关」配置与「Orches 记录」加锁。",
            ],
          },
        ],
      },
      {
        id: "device-settings",
        title: "设备设置（每台电脑独立）",
        keywords: ["设备名称", "颜色", "休眠", "排序", "远程与加密", "外部控制", "分享", "已隐藏"],
        blocks: [
          {
            type: "prose",
            text: "在侧栏点击某台电脑进入设备页，点击右上角设置按钮即可打开 **设备设置**（桌面端也可直接在左下角菜单点击 **打开设备设置**）。每台电脑的配置互相独立：",
          },
          {
            type: "bullets",
            items: [
              "**通用**：设备名称、侧栏识别颜色、空闲自动休眠时长、项目排序方式（最近活跃或手动排序）、新建临时对话的默认工作目录、终端代理、**远程应用更新**、硬件与系统信息，以及在这台设备上登出或移除。",
              "**远程与加密**：开启或关闭这台电脑的远程访问、切换 **标准保护 / 端到端加密**、批准待配对的新设备、管理「已允许访问的设备」列表，以及查看本机安全指纹。",
              "**外部控制**：分别控制是否允许「本机外部工具」与「云端外部工具」通过 Orches 或 MCP 调度这台电脑。",
              "**分享**：开启设备共享总开关、生成有时效的邀请链接、查看并随时移除协作者。",
              "**已隐藏**：集中查看并一键恢复你在这台电脑上隐藏过的项目与对话。",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-device-dark.png",
            srcLight: "/help/img/settings-device-light.png",
            alt: "设备设置弹窗，展示通用、远程与加密、外部控制、已隐藏页签及终端代理",
            caption:
              "单台电脑的设备设置：每台电脑独立管理名称颜色、休眠、终端代理、远程应用更新、保护级别、外部控制、共享与已隐藏项。",
            aspect: "dialog",
          },
          {
            type: "callout",
            title: "远程触发桌面端应用更新",
            text: "对于在线的桌面端电脑，你可以直接从手机、网页或另一台电脑打开它的 **设备设置 › 通用 › 远程应用更新**，远程检查新版本并启动后台下载。下载过程中可实时查看进度和速度，随时点击 **停止下载**；下载完成后点击 **重启到最新版**，对方桌面端会自动重启升级并在几秒后重新上线（不支持自动安装的分发包会提示在电脑本机手动安装）。",
          },
        ],
      },
      {
        id: "agent-settings",
        title: "Agent 设置（单个 Agent 独立）",
        keywords: ["Agent", "重启", "登录", "临时目录", "模型与订阅", "启动方式", "环境变量"],
        blocks: [
          {
            type: "prose",
            text: "在某台电脑的设备页中，点击任意 Agent 右侧的设置图标，即可只针对这台电脑上的这一个 Agent 进行调整：",
          },
          {
            type: "bullets",
            items: [
              "**通用**：启用或停用该 Agent、查看实时运行状态并重启进程、查看当前版本并 **检查更新 / 一键更新**、管理官方账号登录/登出、设置仅对该 Agent 生效的网络代理，以及临时对话目录、自动生成标题（Codex）或对话保存位置（Antigravity）。",
              "**模型与订阅（或模型供应商）**：查看官方订阅用量窗口，并在 **官方账号登录** 与 **模型网关**（支持原生模型优先与展开全部跨协议模型）之间一键切换。",
              "**启动方式**：覆盖可执行文件路径、自定义启动参数，以及写入只写不回显的环境变量。",
            ],
          },
          {
            type: "callout",
            title: "想单独调整网络代理？",
            text: "由于软件服务、交互终端与各个 Agent 的代理相互独立，详细的分工与配置方法请直接看下一章「网络代理」。",
          },
        ],
      },
    ],
  },

  proxies: {
    id: "proxies",
    title: "网络代理",
    description:
      "如果你在开了 VPN 或本地代理的环境下遇到软件连不上云端、终端拉不动依赖，或者只有某一个 Agent 调不通模型，通常是因为代理生效范围没有对上。这一章说明软件里三处独立网络代理的分工、配置方法和常见排查方式。",
    keywords: ["代理", "网络代理", "proxy", "VPN", "直连", "系统代理", "自定义代理", "终端代理", "服务代理", "Agent代理", "No Proxy"],
    sections: [
      {
        id: "why-isolated",
        title: "三处独立代理的分工",
        keywords: ["隔离", "分工", "服务代理", "终端代理", "Agent代理"],
        blocks: [
          {
            type: "prose",
            text: "日常开发里经常需要把流量分开处理——例如让软件本体直连国内服务器、只给某一个海外 Agent 挂代理，或者单独给终端里的 `git` / `npm` 走代理。因此 Agents Anywhere 把网络代理严格拆成三处，互不串扰：",
          },
          {
            type: "table",
            head: ["代理位置", "在哪里配置", "影响范围", "不会影响"],
            rows: [
              [
                "**服务网络代理**",
                "设置（⌘,）› **此应用 › 通用 › 网络代理**",
                "桌面端登录、连接云端通道、云盘传输、应用检查更新，以及一键安装 / 更新 Agent",
                "任何运行中的 Agent 进程与交互终端",
              ],
              [
                "**终端代理**",
                "设备设置 › **通用 › 终端代理**",
                "在这台电脑里新打开的交互终端和一次性命令（如 `git`、`npm`、`uv`、`curl`）",
                "软件自身连接与 Agent 进程",
              ],
              [
                "**Agent 网络代理**",
                "设备页 › 单个 Agent 设置 › **通用 › 网络代理**",
                "仅这台电脑上这一个 Agent 调用模型、订阅用量查询与工具出网流量",
                "其他 Agent、软件自身与交互终端",
              ],
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-agent-dark.png",
            srcLight: "/help/img/settings-agent-light.png",
            alt: "Agent 设置中的独立网络代理配置界面",
            caption:
              "每个 Agent 都可以在自己的「通用 › 网络代理」中独立选择跟随系统、自定义或不使用，与软件服务代理互不影响。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "proxy-modes",
        title: "几种代理模式的含义",
        keywords: ["跟随系统", "自定义", "不使用", "保持默认", "socks5", "http", "绕过列表"],
        blocks: [
          {
            type: "table",
            head: ["模式", "行为说明", "适用场景"],
            rows: [
              [
                "**跟随系统**",
                "自动读取当前电脑操作系统里开启的代理设置",
                "已经开好系统全局代理或分流规则，希望直接沿用",
              ],
              [
                "**自定义**",
                "手动填写代理地址（支持 `http://`、`https://`、`socks5://`、`socks5h://`）与免代理地址列表（绕过列表）",
                "只想让特定 Agent 或终端走某一个本地代理端口（例如 `http://127.0.0.1:7890`）",
              ],
              [
                "**不使用（直连）**",
                "明确直连，并屏蔽终端环境中残留的 `HTTP_PROXY` / `HTTPS_PROXY` 等代理变量",
                "软件连自托管/国内服务器或某个国内模型接口不需要代理，避免被环境变量干扰",
              ],
              [
                "**保持默认（仅终端代理）**",
                "不主动向新终端注入代理变量，完全沿用你自己 Shell 配置文件（如 `.zshrc`）里的设置",
                "已经在终端配置里管理好了代理脚本，不想由应用干预",
              ],
            ],
          },
          {
            type: "callout",
            title: "修改后何时生效？",
            text: "**服务网络代理**保存后立即生效；**终端代理**仅对之后新打开的终端生效；**Agent 网络代理**修改后请点击该 Agent 设置页的 **重启**，让运行中的进程立即切换为新代理。",
          },
        ],
      },
      {
        id: "proxy-recipes",
        title: "常见网络场景怎么配",
        keywords: ["场景", "VPN", "直连", "国内", "海外模型", "排查"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**软件连不上云端或登录转圈，但浏览器正常**：打开 **设置（⌘,）› 此应用 › 通用 › 网络代理**，尝试切换为 **不使用**（直连）或检查自定义代理端口是否填对。",
              "**Claude Code / Codex 调不通模型或查不到订阅用量**：只去对应的 **Agent 设置 › 通用 › 网络代理**，选择 **跟随系统** 或填写可用的 **自定义** 代理地址，保存后点击 **重启**。",
              "**同一台电脑上国内 Agent 与海外 Agent 混用**：给需要代理的 Agent 单独配自定义代理，把国内模型或本机直连服务的 Agent 设为 **不使用**，两边互不干扰。",
              "**终端里 `git pull` / `npm install` 超时**：打开这台电脑的 **设备设置 › 通用 › 终端代理**，设为 **跟随系统** 或 **自定义**，然后新开一个终端窗口即可生效。",
            ],
          },
        ],
      },
    ],
  },

  security: {
    id: "security",
    title: "安全、加密与配对",
    description:
      "这一章说明标准保护和端到端加密各自解决什么问题、8 位安全码配对怎么操作，以及同步加密（PIN）和设备加密的区别，帮你按自己的信任要求选到合适的保护方式。",
    keywords: ["安全", "加密", "端到端", "E2EE", "标准保护", "安全码", "配对", "绿锁", "灰锁", "PIN", "同步加密", "外部控制"],
    sections: [
      {
        id: "protection-levels",
        title: "标准保护 vs 端到端加密",
        keywords: ["标准保护", "端到端加密", "模式对比", "切换"],
        blocks: [
          {
            type: "prose",
            text: "每台工作电脑都可以单独选择自己的保护级别，随时可在 **设备设置 › 远程与加密** 中更改。无论选哪一种，**云端根本不会保存你的任何对话内容和代码文件**。",
          },
          {
            type: "table",
            head: ["维度", "标准保护", "端到端加密"],
            rows: [
              [
                "加密机制",
                "采用**传输层加密**，云端仅做实时转发，不保存对话内容与代码文件",
                "采用**端到端加密**，经过专门设计的加密协议可以抵抗恶意服务端的攻击",
              ],
              [
                "适合场景",
                "追求多设备即开即用、需要云端通知摘要与跨电脑编排",
                "希望连恶意服务器也无法读取对话标题、目录名与任何内容",
              ],
              [
                "便利与保障",
                "换设备登录即用，无需逐台配对；支持跨设备统一列表、通知摘要与云端 Orches 编排",
                "只有经你核对 8 位安全码批准的设备才能连接；可随时逐台移除访问权限",
              ],
              [
                "代价与限制",
                "连接经由服务器中转，服务器在转发瞬间可见设备名、会话标题等基本信息，需信任当前服务",
                "每台新访问设备（手机、网页、另一台电脑）首次访问需核对安全码；推送通知不显示正文摘要，不支持云端外部工具控制",
              ],
            ],
          },
          {
            type: "callout",
            title: "官方云服务隐私承诺",
            text: "如果你使用官方云服务，我们保证绝不会储存你的隐私数据——你的对话正文、代码仓库与本机文件始终只保留在你自己的设备上。",
          },
          {
            type: "figure",
            srcDark: "/help/img/security-encryption-dark.png",
            srcLight: "/help/img/security-encryption-light.png",
            alt: "设备设置中的远程与加密页面，展示标准保护与端到端加密选项",
            caption:
              "设备设置 › 远程与加密：随时为单台电脑切换保护级别，并管理已允许访问的设备列表。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "pairing",
        title: "8 位安全码配对与设备信任",
        keywords: ["配对", "安全码", "已允许访问的设备", "绿锁", "灰锁", "已验证应用", "网页端"],
        blocks: [
          {
            type: "prose",
            text: "当一台工作电脑开启 **端到端加密** 后，任何新手机、新浏览器或其他电脑第一次尝试连接它时，都需要完成一次配对：",
          },
          {
            type: "steps",
            items: [
              {
                title: "在新设备上发起配对",
                body: "在手机、网页或另一台电脑上点击这台带锁图标的电脑，按提示发起配对请求。",
              },
              {
                title: "核对两端显示的 8 位安全码",
                body: "目标工作电脑的桌面端会弹出确认窗口（也可在 **设备设置 › 远程与加密** 查看待批准请求）。请用肉眼比对两台设备上显示的 8 位安全码是否完全一致。",
              },
              {
                title: "确认允许连接",
                body: "确认完全一致后点击 **安全码一致，允许连接**。之后这台访问端就会加入「已允许访问的设备」列表，日常重连无需再次核对；如果设备丢失，随时可以点击 **移除设备** 立即断开它。",
              },
            ],
          },
          {
            type: "callout",
            title: "「已验证应用」与「网页端」的区别",
            text: "在已允许访问的设备列表和顶部安全锁标里，你会看到两种信任标识：**已验证应用**（桌面端、iOS、Android 原生应用，绿色锁标）运行的是经签名校验的本地程序；**网页端**（浏览器打开，灰色锁标）每次加载网页代码依赖当前网页服务器，因此对极高安全要求的电脑，建议优先使用已验证应用访问。",
          },
        ],
      },
      {
        id: "sync-pin",
        title: "同步加密（PIN）：它与设备加密有什么不同？",
        keywords: ["PIN", "口令", "同步加密", "忘记口令", "模型凭据"],
        blocks: [
          {
            type: "prose",
            text: "软件里有两套名字相似、但保护对象完全不同的加密，请勿混淆：",
          },
          {
            type: "table",
            head: ["加密类型", "设置位置", "保护什么", "怎么解锁"],
            rows: [
              [
                "**设备端到端加密**",
                "单台电脑的 **设备设置 › 远程与加密**",
                "这台工作电脑与访问端之间的对话、文件、终端实时连接",
                "通过 8 位安全码配对批准每台访问端",
              ],
              [
                "**同步加密（PIN）**",
                "设置（⌘,）› **账号与云端 › 同步加密（PIN）**",
                "同步在云端的「模型网关」配置以及 Orches 历史与工作区文件",
                "在新客户端输入你自己设置的同步口令或 PIN",
              ],
            ],
          },
          {
            type: "callout",
            tone: "caution",
            title: "妥善保管你的同步口令",
            text: "开启同步加密（PIN）后，连服务器也无法读取你的云端同步数据。如果你忘记口令，我们无法帮你找回；选择重置会永久清空云端已加密的模型网关配置与 Orches 同步记录，且无法恢复（但不会影响你各台电脑上的本地代码和已经配置好的 Agent）。",
          },
        ],
      },
      {
        id: "external-control",
        title: "外部工具控制边界",
        keywords: ["外部控制", "MCP", "Orches", "本机", "云端"],
        blocks: [
          {
            type: "prose",
            text: "在 **设备设置 › 外部控制** 中，你可以把自动化控制权限细分为两档，按需开关：",
          },
          {
            type: "bullets",
            items: [
              "**允许本机外部工具**：仅允许运行在这台电脑本机的 Orches CLI 或兼容 MCP 的本地工具派发任务和读写文件。即使这台电脑处于离线模式或端到端加密模式，也可以单独开启本机控制。",
              "**允许云端外部工具**：允许你已授权的外部云端应用，以及其他电脑上的跨设备 Orches 远程调度这台电脑。仅在「标准保护」且开启远程访问时可用；端到端加密设备绝不向云端开放控制。",
            ],
          },
          {
            type: "disclosure",
            summary: "了解安全技术细节（供安全审计与工程师参考）",
            paragraphs: [
              "设备端到端加密隧道基于 Noise_IK 握手与 X25519 / ChaCha20-Poly1305 加密通道建立，服务端只转发密文载荷，不持有会话密钥，也不索引对话标题或目录元数据。",
              "新客户端配对采用双向承诺（Commit-Reveal）生成的 8 位 Crockford Base32 安全码，并结合客户端与设备双方的静态身份公钥防止中间人替换；批准后访问端会将设备公钥固定保存（Key Pinning），如果远端设备后续意外降级为标准保护，访问端会自动暂停连接并弹出安全告警。",
              "账号同步加密（PIN）在客户端本地通过口令派生密钥并对云端同步信封执行认证加密（AEAD），服务端仅存储密文与加盐参数，无法解密或重置口令。",
            ],
          },
        ],
      },
    ],
  },

  agents: {
    id: "agents",
    title: "Agent 与更新管理",
    description:
      "这一章说明 Agents Anywhere 如何发现、检查和一键更新电脑上的编码 Agent，对比官方账号登录、统一模型凭据和单机供应商三种模型配置来源，并介绍订阅用量查看与进程重启。",
    keywords: ["Agent", "Claude", "Codex", "WorkBuddy", "DeepSeek Harness", "Antigravity", "OpenCode", "Oh My Pi", "omp", "Kilo Code", "Goose", "Qoder", "CodeBuddy", "版本检测", "一键更新", "模型", "模型凭据", "订阅", "用量"],
    actions: [{ href: "/help/credentials", label: "查看模型网关指南", variant: "outline" }],
    sections: [
      {
        id: "supported-agents",
        title: "支持的编码 Agent 与自动发现",
        keywords: ["WorkBuddy", "Claude Code", "Codex", "DSH", "Antigravity", "OpenCode", "Cursor", "Pi", "Oh My Pi", "omp", "自定义"],
        blocks: [
          {
            type: "prose",
            text: "连接服务会自动扫描你电脑上已安装的编码 Agent，无需手动写配置文件即可在设备页看到它们。五个主推 / 特色 Agent 采用第一方原生接入，其余 CLI Agent 通过标准协议一键安装与驱动：",
          },
          {
            type: "figure",
            srcDark: "/help/img/device-agents-dark.png",
            srcLight: "/help/img/device-agents-light.png",
            alt: "设备概览页，展示已就绪和可安装的内置 Agent 列表",
            caption:
              "设备概览页会自动列出本机已就绪的 Agent 与可一键安装的官方目录 Agent。",
          },
          {
            type: "cards",
            items: [
              {
                href: "/help/agents/claude",
                title: "Claude Code",
                body: "一键安装、Plan 计划审阅、思考强度、订阅额度查询与终端历史同步。",
                agentIds: ["claude"],
              },
              {
                href: "/help/agents/codex",
                title: "Codex",
                body: "一键安装、推理强度调节、运行中实时插话与 ChatGPT 订阅用量。",
                agentIds: ["codex"],
              },
              {
                href: "/help/agents/antigravity",
                title: "Antigravity",
                body: "安装登录、多模型切换，以及与桌面端共享对话保存位置。",
                agentIds: ["antigravity"],
              },
              {
                href: "/help/agents/dsh",
                title: "DeepSeek Harness",
                body: "支持 DSH Next（内置插件）与官方 DSH 桌面版（npm 安装插件），开启开关即可同步。",
                agentIds: ["dsh"],
              },
              {
                href: "/help/agents/workbuddy",
                title: "WorkBuddy",
                body: "连接本机 WorkBuddy 桌面端，像其他 Agent 一样同步历史对话、切换模型和远程续聊。",
                agentIds: ["workbuddy"],
              },
              {
                href: "/help/agents/more",
                title: "更多 Agent（ACP 与原生 AAP）",
                body: "了解 OpenCode、Cursor、Oh My Pi、Kilo Code、Goose、Qoder、CodeBuddy、Pi 等其他内置 Agent，以及接入自定义 ACP / 原生 AAP Agent 的方法。",
              },
            ],
          },
          {
            type: "agentList",
            items: [
              {
                id: "opencode",
                name: "OpenCode",
                summary: "支持一键安装与多协议自定义模型供应商，适合灵活切换开源与托管模型。",
              },
              {
                id: "cursor",
                name: "Cursor CLI",
                summary: "自动识别 `cursor-agent`，支持一键安装与账号登录。",
              },
              {
                id: "pi",
                name: "Pi",
                summary:
                  "原生深度直连 Pi（无需 `npx` 桥接），支持权限与计划模式、项目信任确认、无损分叉回溯、实时压缩进度与多模型供应商。",
              },
              {
                id: "omp",
                name: "Oh My Pi",
                summary:
                  "通过原生 ACP（`omp acp`）接入，支持免 Bun 预编译脚本一键安装、`omp login` 登录、`omp update` 更新与直写 `models.yml` / `config.yml` 的多协议模型网关配置。",
              },
              {
                id: "qwen",
                name: "Qwen Code / Kimi Code / MiniMax Code",
                summary: "均内置在设备页目录中，支持一键脚本或 npm 安装与多模型配置。",
              },
              {
                id: "kilo",
                name: "Kilo Code / Goose",
                summary: "内置目录支持一键安装与对话审阅；其中 Goose 支持接入本地模型网关，Kilo Code 使用其自身账号与配置。",
              },
              {
                id: "qoder",
                name: "Qoder",
                summary: "自动识别 `qodercli`，支持官方脚本或 npm 一键安装、账号登录与版本更新。",
              },
              {
                id: "codebuddy",
                name: "CodeBuddy",
                summary: "自动识别 `codebuddy` 与 `codebuddy-acp-server`，支持 npm 一键安装、终端登录与版本更新。",
              },
              {
                id: "copilot",
                name: "GitHub Copilot / Amp / Auggie / 自定义",
                summary: "内置主流编码 CLI 一键安装，也支持在设备页添加任意兼容标准协议的自定义 Agent。",
              },
            ],
          },
        ],
      },
      {
        id: "three-model-sources",
        title: "配置模型的两种主要方式",
        keywords: ["官方登录", "模型网关", "模型凭据", "原生直连", "供应商", "API Key", "Tokens Anywhere", "应用到设备", "anywhere-cli"],
        blocks: [
          {
            type: "prose",
            text: "你可以为每个 Agent 灵活选择使用官方账号订阅，或者通过「模型网关」直接写入原生配置文件直连上游接口：",
          },
          {
            type: "table",
            head: ["方式", "去哪里配置", "适合什么场景"],
            rows: [
              [
                "**1. 官方账号登录**",
                "设备页 › 单个 Agent 设置 › **通用** 或 **模型与订阅**",
                "已经订阅了 Claude、ChatGPT / Codex、WorkBuddy、DeepSeek Harness 等官方套餐，希望直接使用并查看订阅剩余额度。",
              ],
              [
                "**2. 模型网关（跨设备同步 + 原生直连写入）**",
                "设置（⌘,）› **账号与云端 › 模型网关**（或 `anywhere-cli config`）",
                "在一处维护 Tokens Anywhere 或自定义多协议供应商，按原生协议直写进 13 款支持自定义网关的 Agent 配置文件，无需本地后台代理。",
              ],
            ],
          },
          {
            type: "callout",
            title: "零后台代理，退出应用同样直连可用",
            text: "应用配置时会直接把你筛选后的厂商模型、接口地址与密钥安全写入各 Agent 的真实配置文件，并在首次接管前自动保存不可覆盖的原始快照。关闭桌面端后在外部终端使用任何 Agent 依然 100% 正常工作，随时可一键恢复初始配置。详见 [模型网关](/help/credentials)。",
          },
        ],
      },
      {
        id: "agent-updates",
        title: "检查与一键更新内置 Agent",
        keywords: ["版本检测", "检查更新", "一键更新", "升级", "更新日志", "远程更新"],
        blocks: [
          {
            type: "prose",
            text: "对于通过命令行安装的内置 Agent（如 Claude Code、Codex、OpenCode 等），Agents Anywhere 支持直接在工作台里检测新版本并一键升级，无需手动敲升级命令：",
          },
          {
            type: "bullets",
            items: [
              "**自动版本检测与缓存**：进入在线电脑的设备页时，系统会自动检查内置 Agent 是否有新版，并在设备端缓存结果 6 小时以避免重复拉取；有可用更新的 Agent 会直接在右侧显示 **更新至 vX.Y.Z** 按钮。",
              "**手动检查与一键更新**：打开 **Agent 设置 › 通用 › 版本**，随时点击 **检查更新** 立即刷新，或点击 **一键更新** 自动升级并在完成后平滑重启该 Agent。",
              "**失败可查看完整日志**：如果因为网络或权限原因更新失败，界面会保留可展开的 **查看更新日志**，方便快速定位问题（一键安装与更新走的代理遵循 **设置 › 此应用 › 通用 › 网络代理**）。",
              "**桌面端应用本身也可远程更新**：如需远程升级这台电脑上的 Agents Anywhere Desktop，请前往 **设备设置 › 通用 › 远程应用更新**（详见 [设置功能](/help/settings#device-settings)）。",
            ],
          },
        ],
      },
      {
        id: "subscription-usage",
        title: "查看官方订阅用量与重启进程",
        keywords: ["订阅", "额度", "用量", "缓存", "刷新", "重启", "切换模型"],
        blocks: [
          {
            type: "prose",
            text: "对于支持官方用量查询的 Agent（如 Claude Code、Codex 等），打开它的 **模型与订阅** 页签（或在对话底部模型菜单展开订阅用量）即可看到当前周期的剩余额度与重置时间。为减少等待，设备会缓存最近一次查询结果并在刷新按钮旁标明更新于多少分钟前，随时可点刷新重新拉取最新数据。",
          },
          {
            type: "prose",
            text: "如果修改了 Agent 的启动参数、环境变量或网络代理，界面顶部会提示需要重启；在 **Agent 设置 › 通用** 中点击 **重启** 即可平滑拉起新进程，历史对话记录不会丢失。",
          },
        ],
      },
    ],
  },

  credentials: {
    id: "credentials",
    title: "模型网关",
    description:
      "这一章详细介绍「设置（⌘,）› 账号与云端 › 模型网关」与 `anywhere-cli` 的用法：连接 Tokens Anywhere（查看可用余额与充值）、维护自定义多协议供应商、按厂商与旗舰模型筛选并原生直写到 13 款内置 Agent，以及随时无损恢复原始配置。",
    keywords: [
      "模型网关",
      "模型凭据",
      "原生直连",
      "anywhere-cli",
      "Tokens Anywhere",
      "余额",
      "充值",
      "多协议",
      "OpenAI",
      "Responses",
      "Anthropic",
      "Gemini",
      "API Key",
      "模型目录",
      "厂商筛选",
      "显示名称",
      "思考强度",
      "推理强度",
      "应用到设备",
      "恢复初始配置",
    ],
    sections: [
      {
        id: "workbench-overview",
        title: "模型网关工作台：一键模板与自定义多协议配置",
        keywords: ["Tokens Anywhere", "余额", "充值", "自定义配置", "原生直连", "同步加密", "本地代理残留"],
        blocks: [
          {
            type: "prose",
            text: "前往 **设置（⌘,）› 账号与云端 › 模型网关**（桌面端离线模式位于 **设置 › 此应用 › 模型网关**），你可以把所有模型密钥与服务地址收进一处管理，并在登录后跨设备自动同步（可选前往 **同步加密（PIN）** 用个人口令为云端配置加锁）：",
          },
          {
            type: "bullets",
            items: [
              "**Tokens Anywhere（一键模板 + 余额与充值）**：完成授权后，系统会自动填入全部可用接口地址与模型列表并自动续期；卡片内直接展示 **可用余额** 与 **充值** 快捷入口。",
              "**自定义配置（多协议供应商）**：点击 **添加 › 自定义配置** 创建自己的网关或第三方服务商配置，同一份配置可同时承载 `Anthropic`、`Responses`、`Chat`、`Gemini` 多个协议，无需重复建表。",
              "**零本地代理，原生直连落盘**：无需安装或常驻任何本地代理端口，Agents Anywhere 会按各 Agent 支持的原生协议直接更新配置文件，退出桌面端后在外部终端照常直连工作。",
              "**自动识别本地代理残留**：如果某个 Agent 之前指向了已停用的本地代理地址（如 `127.0.0.1`），工作台顶部会主动提示并支持一键清理恢复或直接用新配置覆盖。",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-credentials-dark.png",
            srcLight: "/help/img/settings-credentials-light.png",
            alt: "设置中的模型网关双列卡片工作台，展示 Tokens Anywhere 与自定义多协议配置卡片及编辑与应用按钮",
            caption:
              "设置（⌘,）› 账号与云端 › 模型网关：通过双列卡片集中管理 Tokens Anywhere 与自定义多协议配置，点「编辑」修改内容，点「应用」写入在线电脑。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "profile-editor",
        title: "在二级编辑页配置接口、密钥与模型目录",
        keywords: ["二级编辑页", "分协议", "共享密钥", "独立密钥", "手动", "自动", "显示名", "推理强度"],
        blocks: [
          {
            type: "prose",
            text: "点击任意卡片上的 **编辑**（或新建自定义配置）会在当前设置面板内平滑切入二级编辑页，让你按顺序完成所有细节配置：",
          },
          {
            type: "bullets",
            items: [
              "**分协议接口地址**：可在一份配置里分别开关并填写 `OpenAI`（Chat Completions）、`Responses`（OpenAI Responses）、`Anthropic`（Messages）和 `Gemini`（Google Generative AI）的接口地址。",
              "**共享密钥或分协议独立密钥**：默认填写一把 **默认 API 密钥** 供所有已开启协议共用；如果某个协议需要单独的密钥，直接为该协议开启「独立密钥」填写即可。",
              "**手动或自动模型目录**：自定义配置支持 **手动** 录入模型 ID，也支持切换为 **自动** 从服务商拉取最新模型列表（并允许额外手动补充未列出的模型）。",
              "**干净的自定义显示名称与思考强度**：每个模型都可以单独开关启用、自定义不带多余前缀后缀的 **显示名称**、设置 **默认思考 / 推理强度**，以及勾选该模型归属的接口协议。",
              "**Tokens Anywhere 专属微调**：打开 Tokens Anywhere 的编辑页可以切换站点、停用不想分发的协议或微调模型；如果选择断开连接，系统会询问是否把在线设备上正在使用它的 Agent 一并恢复至初始配置。",
            ],
          },
        ],
      },
      {
        id: "apply-matrix",
        title: "跨设备应用矩阵：旗舰推荐、厂商筛选与无损备份",
        keywords: ["应用到设备", "厂商筛选", "最佳模型", "官方登录保护", "备份", "恢复", "离线设备"],
        blocks: [
          {
            type: "prose",
            text: "点击卡片上的 **应用**（或二级编辑页右上角的 **应用到设备**），即可在跨设备 × 多 Agent 矩阵中一次完成原生配置写入：",
          },
          {
            type: "steps",
            items: [
              {
                title: "保护已有官方登录",
                body: "弹窗会列出在线电脑上已安装且支持自定义接口的 Agent（覆盖 Claude Code、Codex、Gemini CLI、Antigravity、Pi、Oh My Pi、OpenCode、Kilo Code、Kimi Code、Qwen Code、Goose、MiniMax Code、GitHub Copilot 共 13 款）。已经使用官方账号登录的 Agent 默认保持不勾选，避免误覆盖你的官方订阅。",
              },
              {
                title: "自动匹配旗舰模型与厂商过滤",
                body: "系统会按模型家族自动推荐各 Agent 的最新旗舰模型；对支持多模型列表的 Agent，可展开 **筛选模型** 一键按厂商（Anthropic / OpenAI / Google / DeepSeek / Kimi / MiniMax / Qwen / GLM）或勾选具体模型，写入干净无前缀后缀的模型名。",
              },
              {
                title: "首次接管前自动保存不可覆盖的原始备份",
                body: "仅当 Agent 首次从官方登录或外部配置切入模型网关时，系统会保存一份受影响字段的原始快照；之后在不同配置间反复切换不会覆盖这份原始快照，任何时候都可以无损一键恢复。",
              },
            ],
          },
          {
            type: "callout",
            title: "只用自有账号的工具（DSH、Cursor、WorkBuddy 等）",
            text: "对于不开放自定义直连网关的 Agent（如 DeepSeek Harness、Cursor、WorkBuddy、CodeBuddy、Qoder、Amp、Auggie），工作台会如实读取其当前登录与配置状态但不强写配置文件，在设备页直接通过它们的官方登录入口使用即可。",
          },
        ],
      },
      {
        id: "per-agent-tier",
        title: "单 Agent 切换与 `anywhere-cli` 命令行管理",
        keywords: ["模型与订阅", "官方账号登录", "模型网关", "恢复初始配置", "anywhere-cli", "config", "profile"],
        blocks: [
          {
            type: "prose",
            text: "除了在全局模型网关里批量应用，你也可以打开任意电脑的 **设备页 › 单个 Agent 设置 › 模型与订阅（或模型供应商）**，查看该 Agent 当前生效的直连配置、按厂商筛选模型、一键应用配置或 **恢复初始配置**。",
          },
          {
            type: "prose",
            text: "如果你习惯在终端或无界面 Linux 服务器上管理配置，可以直接安装并使用 **`anywhere-cli`**（同时包含 `orches` 命令，支持在线走本机服务或离线直接读写磁盘）：",
          },
          {
            type: "bullets",
            items: [
              "`npm install -g anywhere-cli` — 在任意 macOS / Linux / Windows 机器上安装 `anywhere-cli` 与 `orches`（桌面端用户也可在 **设置 › Orches 编排** 一键安装到系统 PATH）。",
              "`anywhere-cli config status` — 查看本机所有 Agent 的当前配置模式（官方登录、已应用配置、本地代理残留、未配置）与备份状态。",
              "`anywhere-cli profile add <名称> --format <协议> --url <地址> --key <密钥>` 与 `anywhere-cli config apply <agent|all> --profile <名称> [--vendor <厂商>] [--best]` — 在终端直接应用筛选后的干净配置。",
              "`anywhere-cli config diff <agent> --profile <名称>` 与 `anywhere-cli config restore <agent|all>` — 预览写入变更，或随时一键无损恢复首次接管前的原始配置。",
            ],
          },
        ],
      },
    ],
  },

  workspace: {
    id: "workspace",
    title: "工作区与快捷键",
    description:
      "这一章介绍日常对话和工作区里的常用操作，包括项目整理、找回误隐藏的对话、运行中排队与插话、右侧文件与图片预览、终端、端口预览、云盘，以及全部键盘快捷键。",
    keywords: ["项目", "隐藏", "找回", "排队", "插话", "预览", "图片", "缩放", "终端", "端口预览", "云盘", "快捷键"],
    sections: [
      {
        id: "projects-and-hide",
        title: "整理项目、置顶与找回隐藏项",
        keywords: ["侧栏", "项目", "置顶", "拖动排序", "隐藏", "恢复"],
        blocks: [
          {
            type: "prose",
            text: "左侧边栏会自动把同一台电脑上的对话按项目目录归组。你可以把常用项目或对话 **置顶**，也可以在 **设备设置 › 通用** 里把排序切换为「手动排序」后自由拖拽顺序。",
          },
          {
            type: "callout",
            title: "误隐藏了项目或对话怎么找回？",
            text: "「隐藏」不会删除你的本地代码或历史对话，只是让它们暂时从侧栏消失。要恢复它们，请打开对应电脑的 **设备设置 › 已隐藏**，即可一键恢复任意项目或单条对话。",
          },
        ],
      },
      {
        id: "chat-controls",
        title: "运行中发消息：排队发送 vs 插话引导",
        keywords: ["排队", "插话", "Queue", "Steer", "审批", "斜杠命令"],
        blocks: [
          {
            type: "prose",
            text: "当 Agent 正在执行长任务时，你依然可以继续往输入框发消息，并在 **设置 › 此应用 › 通用** 选择按回车时的默认动作：",
          },
          {
            type: "bullets",
            items: [
              "**排队发送（Queue）**：把新消息放进待办队列，等当前这一轮彻底做完后自动接着执行。",
              "**插话引导（Steer）**：立刻把补充要求送给正在思考的 Agent，让它中途调整方向而不必强行打断重来（快捷键 `⌘Enter` / `Ctrl+Enter`）。",
              "**审批与提问卡片**：需要执行敏感命令或确认方案时，对话里会弹出审批卡片，电脑和手机都可以直接批准或拒绝。",
              "**斜杠命令**：在输入框敲 `/` 可快速调出当前 Agent 支持的内置斜杠命令。",
            ],
          },
        ],
      },
      {
        id: "side-panel-and-drive",
        title: "文件预览、终端、端口预览与云盘",
        keywords: ["文件", "图片", "触控板", "双指缩放", "终端", "端口预览", "云盘", "Drive"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**右侧文件与 Git 面板**：在任意对话或设备页都能直接浏览代码目录、查看 Git 变更对比并预览常见文档与媒体。预览图片时，支持 **触控板捏合缩放**、**手机双指缩放** 与缩放重置。",
              "**交互终端**：随时在对应工作电脑上新建并保持持久终端，切换页面或换手机查看时输出不断线。",
              "**端口预览**：Agent 在工作电脑上启动了本地 Web 服务（如 `localhost:3000`）时，可以在 **端口预览** 里一键生成临时预览链接，直接在手机或另一台电脑上打开测试。",
              "**云盘**：发送大附件或让 Orches 保存构建产物时，文件会暂存在 **云盘**（包含「临时中转」区），方便跨设备下载。空间与保留天数可在 **设置 › 账号与云端 › 账号** 查看。",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/workspace-preview-dark.png",
            srcLight: "/help/img/workspace-preview-light.png",
            alt: "工作台界面，包含左侧项目与对话导航以及右侧文件与图片预览侧边栏",
            caption:
              "工作台主界面：在任意对话旁随时展开文件树、Git 变更、支持触控板与双指缩放的图片预览和持久终端。",
          },
        ],
      },
      {
        id: "shortcuts",
        title: "常用键盘快捷键",
        keywords: ["快捷键", "⌘K", "⌘B", "⌘,", "⌘/", "Esc"],
        blocks: [
          {
            type: "prose",
            text: "在 Windows / Linux 上将下方 `⌘` 替换为 `Ctrl`、`⇧` 替换为 `Shift`。随时按 `⌘/` 也能在工作台里呼出快捷键速查表。",
          },
          {
            type: "table",
            head: ["快捷键", "作用"],
            rows: [
              ["`⌘K`", "打开全局搜索与命令面板（直达对话、设备、项目、设置与帮助）"],
              ["`⌘⇧O`", "新建对话"],
              ["`⌘B`", "展开或收起左侧边栏"],
              ["`⌘,`", "打开全局设置"],
              ["`⌘/`", "打开快捷键速查表"],
              ["`Enter` / `⇧Enter`", "发送消息（或默认排队）/ 换行"],
              ["`⌘Enter`", "运行中立即插话引导"],
              ["`Esc`", "停止当前正在执行的回复"],
              ["`@` / `/`", "引用对话、项目、电脑或文件 / 调出斜杠命令"],
              ["`⌘V`", "直接粘贴截图或文件作为附件"],
            ],
          },
        ],
      },
    ],
  },

  orches: {
    id: "orches",
    title: "Orches 与 @ 协同",
    description:
      "如果你希望正在聊天的 Agent 能直接参考另一段对话的进度、去另一台电脑跑测试，或者把方案转给另一个 Agent 评审，可以通过 Orches 实现。这一章介绍如何一键启用它，以及在对话框里用 @ 引用资源的实际做法。",
    keywords: ["Orches", "@", "引用", "接力", "派活", "跨设备", "多Agent", "Skill", "助手"],
    actions: [{ href: "/orches", label: "前往 Orches 页面一键启用", variant: "default" }],
    sections: [
      {
        id: "how-it-works",
        title: "为什么需要 Orches？平时需要敲命令吗？",
        keywords: ["原理", "一键安装", "命令行"],
        blocks: [
          {
            type: "prose",
            text: "Orches 是一个 CLI 程序，不过你不用记命令，也不需要自己操作它。一键安装好后，你的编码 Agent 就可以像你一样，操作其他连接到 Agents Anywhere 的各种 Agent 和对话，不限设备，不限网络。",
          },
          {
            type: "steps",
            items: [
              {
                title: "在桌面端完成一次「一键安装并启用」",
                body: "打开左侧导航里的 **Orches** 页面，点一次 **一键安装并启用**。桌面端会自动装好后台协作工具，并把使用说明同步给你电脑上已装好的 Claude Code、Codex、WorkBuddy、Cursor、OpenCode 等 Agent。",
              },
              {
                title: "聊天时直接敲 @ 选中目标",
                body: "在任意对话输入框输入 `@`（或点左下角 `+` › **引用资源**），直接点选另一段对话、某个项目、另一台在线电脑或具体文件，输入框会生成可整体删除的引用胶囊。",
              },
              {
                title: "像交代同事一样说大白话",
                body: "直接告诉当前 Agent 你希望它怎么配合，例如让它参考另一段对话的改动、让另一台电脑跑测试，或者把方案转给另一个 Agent 评审。",
              },
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/orches-tutorial-dark.png",
            srcLight: "/help/img/orches-tutorial-light.png",
            alt: "Orches 页面的一键安装入口与 @ 引用互动演示",
            caption:
              "Orches 页面：点一次「一键安装并启用」后，在任意聊天框输入 @ 即可插入引用胶囊让 Agent 自动协同。",
          },
        ],
      },
      {
        id: "recipes",
        title: "四个最实用的 @ 协同场景",
        keywords: ["示例", "教程", "转交", "评审", "跨电脑"],
        blocks: [
          {
            type: "table",
            head: ["场景", "你可以这样跟 Agent 说"],
            rows: [
              [
                "**@对话 接力**",
                "「参考 `@修复登录跳转` 里刚改完的后端接口，帮我把前端表单校验和单测补齐。」",
              ],
              [
                "**@电脑 远程派活**",
                "「去 `@MacStudio` 的 `@backend` 上让 Codex 跑一遍全量测试，有报错直接把原因发我。」",
              ],
              [
                "**多 Agent 互审**",
                "「把这版缓存改造方案转交给 `@架构评审` 里的 Claude 复核一遍，等它给完意见再开始改代码。」",
              ],
              [
                "**跨电脑取文件与存云盘**",
                "「把 `@BuildServer` 里的 `@perf-report.pdf` 拉过来总结 3 个核心瓶颈，顺便把最新构建包转存到云盘。」",
              ],
            ],
          },
        ],
      },
      {
        id: "scope-and-assistant",
        title: "离线、加密设备与内置 Orches 助手",
        keywords: ["离线", "加密", "Orches助手", "实验功能", "无界面服务器"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**离线时也能用**：不登录云端账号时，Orches 依然支持在这台电脑内部跨对话、跨 Agent 接力；登录账号后自动解锁跨电脑协作。",
              "**端到端加密设备的边界**：云端外部工具绝不会访问端到端加密设备。如果你希望仅在这台加密电脑本机内部用 `@` 协同，可以在它的 **设备设置 › 外部控制** 中单独打开「允许本机外部工具」。",
              "**内置 Orches 助手（实验性）**：如果你喜欢用一个独立的对话式总控助手统一调度多台设备，可在 **设置（⌘,）› 此应用 › 开发者选项** 中手动开启「启用 Orches 助手」（并可选设为首页）；开启后侧栏的 Orches 页面会切换为助手工作台。平时管理侧栏显示开关、本机 `orches` 命令与 Skill 安装以及外部 MCP 挂载，则在 **设置（⌘,）› 账号与云端 › Orches 编排** 中进行。",
            ],
          },
        ],
      },
    ],
  },

  sharing: {
    id: "sharing",
    title: "设备共享与排障",
    description:
      "这一章介绍如何把一台工作电脑安全地共享给同事协作、协作者能做什么以及如何随时收回权限，同时汇总了设备离线、加密告警、找不到隐藏项等常见问题的处理办法。",
    keywords: ["共享", "分享", "协作者", "邀请链接", "移除", "排障", "离线", "黄点", "问题", "排查"],
    sections: [
      {
        id: "device-sharing",
        title: "如何共享一台工作电脑给协作者",
        keywords: ["共享", "邀请链接", "有效期", "权限", "移除协作者"],
        blocks: [
          {
            type: "prose",
            text: "如果你希望和队友一起调试同一台电脑上的项目、共享其中的 Agent 与终端，可以打开该电脑的 **设备设置 › 分享**：",
          },
          {
            type: "steps",
            items: [
              {
                title: "打开「允许分享这台电脑」",
                body: "共享默认关闭。打开开关后，点击 **生成分享链接** 并选择链接有效期（1 小时 / 24 小时 / 7 天 / 30 天）。",
              },
              {
                title: "把链接发给可信任的人",
                body: "链接有效期只限制「何时可以点击加入」，且有效期内可被多人接受（单台设备最多 20 位协作者）。已经加入的协作者**不会**随链接过期而自动失效。",
              },
              {
                title: "端到端加密设备的额外一步",
                body: "如果这台电脑开启了端到端加密，协作者接受邀请后，还需要与你在本机核对 8 位安全码并由你点击批准才能真正接入。",
              },
            ],
          },
          {
            type: "callout",
            title: "协作者能做什么、不能做什么，以及怎么收回权限？",
            text: "加入后，协作者可以查看并参与这台电脑上的对话、浏览和编辑项目文件、使用交互终端以及打开私有端口预览；但**不能**查看运行日志、安装或管理 Agent、修改模型网关配置、触发远程应用更新，也不能修改你的设备设置、加密方式、外部控制或共享规则，更无法移除设备。你可以随时在 **设备设置 › 分享** 里移除单个协作者、撤销某条邀请链接，或直接关闭总开关一次性清空全部协作者与链接。",
          },
        ],
      },
      {
        id: "troubleshooting",
        title: "常见问题排查",
        keywords: ["离线", "黄点", "连不上", "不显示", "过期", "代理", "重置"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "工作电脑在手机或网页上显示「离线」怎么办？",
                answer:
                  "请先确认这台电脑没有进入系统休眠、网络连接正常，且 Agents Anywhere 桌面端（或无界面服务器的连接进程）正在运行。如果这台电脑经常在闲置几分钟后断开，可以去它的 **设备设置 › 通用** 调大「空闲自动休眠」时长或设为永不休眠。",
                defaultOpen: true,
              },
              {
                question: "设备旁边出现黄色告警点，提示「连接已暂停」是什么意思？",
                answer:
                  "这说明你当前客户端曾经以 **端到端加密** 配对并记住了这台电脑，但现在服务器报告它处于 **标准保护**。为防止意外降级，客户端会自动暂停连接。如果你确定是自己刚刚主动关闭了加密，可按弹窗提示确认降级；如果不是你操作的，请先到该电脑本机核查 **设备设置 › 远程与加密**。",
              },
              {
                question: "某个 Agent 没出现在列表里，或者提示登录失效？",
                answer:
                  "先确认该 Agent 已在工作电脑上安装并能在终端正常启动（对于 WorkBuddy 或 DeepSeek Harness，请确认对应的桌面应用已打开并登录）。如果是官方账号过期，点开该 Agent 的 **设置 › 通用** 重新登录，或点击 **重启** 刷新连接状态。",
              },
              {
                question: "开了 VPN 或本地代理后，软件连不上服务器，或 Agent 调不通模型？",
                answer:
                  "请对照「网络代理」一章中的分工分别检查：软件本身连不上云端时调整 **设置 › 此应用 › 通用 › 网络代理**（例如设为不使用直连）；Agent 调不通模型时调整 **设备页 › 单个 Agent 设置 › 通用 › 网络代理** 并重启该 Agent；终端内命令连不上网时调整 **设备设置 › 通用 › 终端代理**。",
              },
              {
                question: "在侧栏不小心隐藏了项目或对话，怎么找回来？",
                answer:
                  "隐藏不会删除数据。进入对应电脑的设备页，点击右上角齿轮打开 **设备设置 › 已隐藏**，找到被隐藏的项目或对话点击恢复即可。",
              },
              {
                question: "忘记了同步加密（PIN）口令怎么办？",
                answer:
                  "为了保护你的隐私，连服务器也无法读取或找回口令。你可以在 **设置 › 账号与云端 › 同步加密（PIN）** 点击 **忘记口令…** 执行清空并重置，随后重新设置新口令。重置只会清空云端已加密的模型凭据和 Orches 同步记录，不会删除各台电脑的本地代码和已配置的 Agent。",
              },
            ],
          },
        ],
      },
    ],
  },
}
