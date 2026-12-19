import type { HelpArticle } from "./types"

type AgentArticleId =
  | "agents-claude"
  | "agents-codex"
  | "agents-antigravity"
  | "agents-dsh"
  | "agents-workbuddy"
  | "agents-more"

export const HELP_AGENT_ARTICLES_ZH: Record<AgentArticleId, HelpArticle> = {
  "agents-claude": {
    id: "agents-claude",
    title: "Claude Code",
    description:
      "Agents Anywhere 支持连接和管理本机的 Claude Code，把终端和工作台里的对话同步在一起。这一章介绍如何安装和登录 Claude Code，以及 Plan 计划模式、思考强度、订阅额度查询和独立代理的用法。",
    keywords: [
      "Claude Code",
      "Claude",
      "Anthropic",
      "安装",
      "Plan 模式",
      "思考强度",
      "订阅额度",
      "审批",
    ],
    agentIds: ["claude"],
    sections: [
      {
        id: "install",
        title: "安装与接入",
        keywords: ["安装", "登录", "模型网关", "模型凭据", "一键安装"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "自动发现或一键安装",
                body: "如果电脑上已经装过 `claude`，Agents Anywhere 会自动识别。未安装时，打开设备页点击 **Claude Code**，可按系统选择官方脚本、Homebrew、WinGet 或 npm 一键安装。",
              },
              {
                title: "登录官方账号或接入模型网关",
                body: "如果使用官方订阅，打开 **Claude Code 设置 › 通用** 点击登录，按终端提示完成认证；如果使用 Tokens Anywhere 或自定义供应商，可在 **设置（⌘,）› 模型网关**（离线桌面端同样可用）直接一键应用到本机 Claude Code，或在 **模型与订阅** 页按需切换。",
              },
              {
                title: "新建对话或继续已有会话",
                body: "平时直接在终端运行 `claude` 产生的历史对话会自动同步到侧栏，随时可以在电脑、网页或手机上继续聊。",
              },
            ],
          },
        ],
      },
      {
        id: "features",
        title: "支持的功能与用法",
        keywords: ["Plan", "权限", "思考强度", "排队", "插话", "斜杠命令", "订阅用量"],
        blocks: [
          {
            type: "table",
            head: ["功能", "怎么用"],
            rows: [
              [
                "Plan 计划模式与权限档位",
                "在对话框底部切换权限模式。进入 **Plan 模式** 后，Claude 会先给出修改计划，由你审阅确认后再改动文件；敏感命令会弹出审批卡片。",
              ],
              [
                "模型与思考强度",
                "在对话框底部选择当前使用的模型和思考强度，按任务复杂度随时调整。",
              ],
              [
                "官方订阅额度查询",
                "使用官方账号登录时，可在 **Claude Code 设置 › 模型与订阅** 查看 5 小时与周度额度窗口及重置时间。",
              ],
              [
                "运行中排队与插话",
                "回复进行时发送新消息默认排队等待当前轮结束，按 `⌘Enter`（Windows / Linux 为 `Ctrl+Enter`）可在中途插话引导。",
              ],
              [
                "斜杠命令",
                "在输入框输入 `/` 可调用当前版本 Claude Code 支持的斜杠命令（如压缩上下文等）。",
              ],
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "使用注意事项与特别之处",
        keywords: ["SDK", "启动方式", "临时目录", "代理"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**原生内置驱动**：由工作台直接驱动 Claude Code，在 **启动方式** 中通常不需要额外填写命令行参数。",
              "**临时对话目录**：没有选定项目目录时发起的对话会自动归入临时区（`~/Documents/Claude`、`~/.claude`），不会打乱侧栏里的项目列表。",
              "**独立网络代理**：如需仅让 Claude Code 走代理，可在 **Claude Code 设置 › 通用 › 网络代理** 单独配置并点击 **重启**，不影响软件自身和其他 Agent。",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-agent-dark.png",
            srcLight: "/help/img/settings-agent-light.png",
            alt: "Agent 设置弹窗，展示通用、模型与订阅、启动方式页签及独立网络代理设置",
            caption:
              "设备页 › 单个 Agent 设置：管理该 Agent 的登录状态、订阅用量、模型供应商与独立网络代理。",
            aspect: "dialog",
          },
        ],
      },
    ],
  },

  "agents-codex": {
    id: "agents-codex",
    title: "Codex",
    description:
      "Agents Anywhere 支持连接和管理本机的 Codex，把终端历史和新发起的任务纳入统一管理。这一章介绍 Codex 的安装、登录方式，以及推理强度调节、审批策略和运行中实时插话的用法。",
    keywords: [
      "Codex",
      "OpenAI",
      "ChatGPT",
      "安装",
      "推理强度",
      "沙箱",
      "插话",
      "自动标题",
      "异步提问",
      "写锁",
      "只读",
      "重试接管",
      "订阅额度",
    ],
    agentIds: ["codex"],
    sections: [
      {
        id: "install",
        title: "安装与接入",
        keywords: ["安装", "登录", "ChatGPT", "模型网关", "模型凭据"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "自动发现或一键安装",
                body: "已安装的 `codex` 会自动出现在设备页。未安装时，点击设备页的 **Codex**，按你的系统选择官方脚本、npm（`@openai/codex`）或 Homebrew 一键安装。",
              },
              {
                title: "登录 ChatGPT 订阅或接入模型网关",
                body: "打开 **Codex 设置 › 通用** 登录 ChatGPT 账号直接使用订阅额度，或在 **模型网关** 中直接一键应用已保存的供应商配置（无需手动同步本地代理）。",
              },
              {
                title: "同步终端历史会话",
                body: "你在本机终端直接用 Codex 发起过的历史对话会自动显示在侧栏中，可随时点开继续执行。",
              },
            ],
          },
        ],
      },
      {
        id: "features",
        title: "支持的功能与用法",
        keywords: ["推理强度", "审批", "沙箱", "插话", "排队", "自动标题", "异步提问", "订阅用量"],
        blocks: [
          {
            type: "table",
            head: ["功能", "怎么用"],
            rows: [
              [
                "推理强度调节",
                "在对话框底部切换推理强度（`low` / `medium` / `high` / `xhigh`），简单改动用低档更快，复杂排障可调高。",
              ],
              [
                "审批与沙箱策略",
                "按项目需要选择权限与沙箱级别；需要确认命令时会弹出审批卡片，电脑和手机都能直接操作。",
              ],
              [
                "运行中实时插话（Steer）",
                "Codex 执行长任务时，按 `⌘Enter`（或 `Ctrl+Enter`）可直接中途补充要求，不必打断重来。",
              ],
              [
                "自动生成对话标题",
                "默认开启，新建对话后会自动归纳清晰标题。如需手动命名，可在 **Codex 设置 › 通用** 中随时关闭「自动生成对话标题」。",
              ],
              [
                "异步提问随时补答",
                "当 Codex 发出澄清问题并继续执行（甚至本轮任务已经结束）时，提问卡片仍会保留在对话中，你可以随时从电脑、网页或手机补答。",
              ],
              [
                "官方订阅额度查询",
                "登录 ChatGPT 账号后，可在 **Codex 设置 › 模型与订阅** 查看当前订阅周期的剩余额度窗口。",
              ],
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "使用注意事项与特别之处",
        keywords: ["长驻进程", "写锁", "只读", "重试接管", "启动参数", "代理", "临时目录"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**后台常驻运行**：Codex 在后台保持连接，多个项目对话可同时进行且响应迅速。",
              "**另一个窗口正在使用时自动切换为只读**：如果电脑上的其他 Codex 窗口（如本地终端）正在使用同一条对话，Agents Anywhere 会以只读模式打开并继续同步最新记录；等另一侧关闭后，点底部提示栏的 **重试接管** 即可无缝继续发送。",
              "**自定义启动参数与独立代理**：支持在 **Codex 设置 › 启动方式** 覆盖可执行文件、参数和环境变量，并在 **通用 › 网络代理** 配置仅对 Codex 生效的代理（修改后点 **重启** 生效）。",
              "**临时对话目录**：未指定项目目录时的对话归入临时区（`~/Documents/Codex`、`~/.codex`）。",
            ],
          },
        ],
      },
    ],
  },

  "agents-antigravity": {
    id: "agents-antigravity",
    title: "Antigravity",
    description:
      "Agents Anywhere 支持连接本机的 Antigravity，把它的对话和模型纳入同步和管理。这一章介绍如何安装和登录 Antigravity，以及如何按需切换「对话保存位置」来与 Antigravity 桌面端共享历史目录。",
    keywords: [
      "Antigravity",
      "agy",
      "Google",
      "安装",
      "对话保存位置",
      "antigravity-cli",
      "数据目录",
    ],
    agentIds: ["antigravity"],
    sections: [
      {
        id: "install",
        title: "安装与接入",
        keywords: ["安装", "agy", "登录"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "一键安装 agy 命令行工具",
                body: "在设备页点击 **Antigravity**，按平台使用官方脚本一键安装（macOS / Linux 为 `curl -fsSL https://antigravity.google/cli/install.sh | bash`，Windows 为 PowerShell 脚本）。",
              },
              {
                title: "完成账号登录",
                body: "打开 **Antigravity 设置 › 通用** 点击登录（对应 `agy login`），在浏览器中完成授权后即可开始对话。",
              },
            ],
          },
        ],
      },
      {
        id: "storage-dir",
        title: "对话保存位置：与 Antigravity 桌面端共享历史",
        keywords: ["对话保存位置", "antigravity-cli", "antigravity", "桌面端"],
        blocks: [
          {
            type: "prose",
            text: "如果你在同一台电脑上同时使用 Antigravity 桌面端 / IDE，可以在 **Antigravity 设置 › 通用 › 对话保存位置** 中选择新对话的保存目录：",
          },
          {
            type: "bullets",
            items: [
              "**CLI 目录（`antigravity-cli`）**：新建对话保存在独立 CLI 目录中。",
              "**桌面端目录（`antigravity`）**：新建对话直接写入 Antigravity 桌面端目录，方便在两款应用之间直接衔接。",
            ],
          },
          {
            type: "callout",
            title: "两个目录的历史对话都会继续显示",
            text: "切换「对话保存位置」只决定之后新建对话保存到哪个目录，并立即对下一个新对话生效；两边原有的历史对话都会保留并继续显示，不会丢失。",
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-antigravity-dark.png",
            srcLight: "/help/img/settings-antigravity-light.png",
            alt: "Antigravity 设置弹窗，展示通用页签中的网络代理与对话保存位置下拉选项",
            caption:
              "Antigravity 设置 › 通用：支持单独配置网络代理，以及在 CLI 目录与桌面端目录之间切换对话保存位置。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "features",
        title: "支持的功能与用法",
        keywords: ["多模型", "图片附件", "审批", "斜杠命令", "代理"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**多模型与供应商切换**：支持官方登录，也支持通过 **模型网关** 或 **模型供应商** 页配置 Gemini / OpenAI 兼容供应商并切换模型；对话过程中会自动展示上下文压缩进度与摘要。",
              "**图片附件与工具审批**：可直接粘贴或拖入截图提问，执行工具和命令时按策略弹出审批卡片。",
              "**独立网络代理**：可在 **Antigravity 设置 › 通用 › 网络代理** 为 Antigravity 单独指定代理，修改后点击 **重启** 生效。",
            ],
          },
        ],
      },
    ],
  },

  "agents-dsh": {
    id: "agents-dsh",
    title: "DeepSeek Harness",
    description:
      "Agents Anywhere 支持连接最新版的 DSH Next 与官方 DSH 桌面版，把 DSH 中的对话同步到 Agents Anywhere，方便在桌面端、网页端和手机端统一查看和继续操作。这一章介绍两种桌面版的接入步骤以及日常使用注意事项。",
    keywords: [
      "DeepSeek Harness",
      "DSH",
      "DSH Next",
      "官方 DSH 桌面版",
      "dshdesktop.cn",
      "dsh-agent-bridge",
      "npm",
      "构建脚本",
      "插件",
      "安装",
      "同步",
    ],
    agentIds: ["dsh"],
    actions: [
      { href: "https://dshdesktop.cn", label: "下载最新版 DSH Next", variant: "default" },
      { href: "https://github.com/anywhere-labs/dsh-agent-bridge", label: "查看桥接插件仓库", variant: "outline" },
    ],
    sections: [
      {
        id: "install-dsh-next",
        title: "方式一：使用 DSH Next（最简单）",
        keywords: ["DSH Next", "下载", "插件页面", "开关", "dshdesktop.cn"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "下载并安装最新版的 DSH Next",
                body: "前往 [dshdesktop.cn](https://dshdesktop.cn) 下载并安装最新版的 **DSH Next**（支持 macOS、Windows 与 Linux）。",
              },
              {
                title: "在插件页面开启 Agents Anywhere 插件",
                body: "打开 DSH Next，前往 **插件页面**，找到已内置的 **Agents Anywhere** 插件并打开开关。",
              },
              {
                title: "在 Agents Anywhere 客户端打开 DSH 开关",
                body: "回到 **Agents Anywhere** 客户端进入设备页，打开 **DeepSeek Harness** 右侧的开关，即可开始同步和对话。",
              },
            ],
          },
        ],
      },
      {
        id: "install-official-desktop",
        title: "方式二：使用官方 DSH 桌面版",
        keywords: ["官方 DSH 桌面版", "npm", "构建脚本", "手动安装", "dsh-agent-bridge"],
        blocks: [
          {
            type: "prose",
            text: "如果你使用的是官方的 **DSH 桌面版**，需要在插件页面通过 **npm 包** 手动安装独立维护的桥接插件（源码与详细说明见 [anywhere-labs/dsh-agent-bridge](https://github.com/anywhere-labs/dsh-agent-bridge)）：",
          },
          {
            type: "steps",
            items: [
              {
                title: "前往插件页面，通过 npm 包手动安装",
                body: "打开官方 DSH 桌面版的 **插件页面**，选择通过 **npm 包** 方式安装下方的包名：",
                code: "@agents-anywhere/dsh-agent-bridge",
              },
              {
                title: "如提示放行构建脚本，请允许",
                body: "安装过程中如果弹窗提示需要**放行构建脚本**，请选择**允许**，否则桥接组件无法正常完成初始化。",
              },
              {
                title: "启用插件并在 Agents Anywhere 打开开关",
                body: "安装完成后在插件页面启用该插件，然后回到 **Agents Anywhere** 客户端设备页（必要时点一次 **重新检测**），打开 **DeepSeek Harness** 开关即可使用。",
              },
            ],
          },
          {
            type: "callout",
            tone: "caution",
            title: "关于纯网页版（仍在适配中）",
            text: "推荐使用 **DSH Next** 或**官方 DSH 桌面版**。纯网页版仍在适配中，你可以安装插件并尝试启用，但可能产生意外的错误。如果你在终端使用纯命令行版 DeepSeek Harness，也可通过 `dsh plugin --profile desktop add @agents-anywhere/dsh-agent-bridge` 安装桥接插件。",
          },
        ],
      },
      {
        id: "features",
        title: "支持的功能与特别之处",
        keywords: ["实时同步", "审批", "免填密钥", "只读"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**实时双向同步**：你在 Agents Anywhere（桌面端、网页端或手机端）发送的消息、审批决定与工具执行进度，都会实时同步到电脑上的 DSH 桌面应用中。",
              "**直接复用 DSH 现有配置**：沿用你在 DSH 里已经配置好的模型、技能与插件，不需要在 Agents Anywhere 里重复填写模型密钥。",
              "**多窗口只读保护**：如果另一侧窗口正在占用同一条对话写入，非当前写入端会自动提示只读，避免并发写乱上下文。",
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "使用注意事项",
        keywords: ["DSH Next", "自动启动", "运行状态", "插件"],
        blocks: [
          {
            type: "callout",
            title: "会自动帮你启动 DSH Next",
            text: "如果你使用的是 **DSH Next** 且已在插件页面启用过 Agents Anywhere 插件，平时无需手动先打开 DSH Next——在 Agents Anywhere 里发起或继续 DeepSeek Harness 对话时，系统会自动帮你启动 DSH Next。如果使用的是**官方 DSH 桌面版**，请保持其处于运行状态并确认插件已启用。",
          },
        ],
      },
    ],
  },

  "agents-workbuddy": {
    id: "agents-workbuddy",
    title: "WorkBuddy",
    description:
      "Agents Anywhere 支持连接 WorkBuddy，将 WorkBuddy 的对话也纳入 Agents Anywhere 同步和管理。你可以在 Agents Anywhere 上操作 WorkBuddy，就像其他 Agent 一样；这一章介绍如何完成接入、常用功能和专属斜杠命令。",
    keywords: [
      "WorkBuddy",
      "workbuddy.cn",
      "桌面端",
      "wb-status",
      "wb-models",
      "安装",
      "模型",
      "同步",
    ],
    agentIds: ["workbuddy"],
    sections: [
      {
        id: "how-workbuddy-works",
        title: "连接方式与特点",
        keywords: ["原理", "免登录", "直连", "本地"],
        blocks: [
          {
            type: "prose",
            text: "与需要单独填 API 密钥的命令行 Agent 不同，Agents Anywhere 会直接连接你电脑上正在运行的 WorkBuddy 桌面端：",
          },
          {
            type: "bullets",
            items: [
              "**复用本机登录与模型**：只要你的 WorkBuddy 桌面端已经登录，Agents Anywhere 会自动识别账号并加载当前可用的全部模型，不需要再单独登录或填写 API Key。",
              "**同步历史对话**：你在 WorkBuddy 桌面端里创建的对话会同步到工作台侧栏，随时可以在手机、网页或另一台电脑上继续聊。",
              "**完整展示工具过程**：读取文件、修改代码和执行终端命令的输入与输出都会从本机记录完整展示在时间线中。",
              "**本机直连优先**：Agents Anywhere 与 WorkBuddy 的通信只在本机完成，远程访问则复用你为这台电脑选择的标准保护或端到端加密通道。",
            ],
          },
        ],
      },
      {
        id: "setup-workbuddy",
        title: "三步完成接入",
        keywords: ["安装", "下载", "检测", "macOS", "Windows"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "安装并打开 WorkBuddy 桌面端",
                body: "从官网 [workbuddy.cn](https://www.workbuddy.cn) 下载并安装 macOS 或 Windows 版 WorkBuddy 桌面客户端，然后启动应用。",
              },
              {
                title: "在 WorkBuddy 内部登录并开启远程访问",
                body: "在 WorkBuddy 桌面端里登录你的账号，并在 WorkBuddy 设置中开启远程/移动端访问此设备的开关。",
              },
              {
                title: "切回 Agents Anywhere 自动识别",
                body: "回到 Agents Anywhere 的设备页（或在 WorkBuddy 接入弹窗点击 **重新查找**），应用会自动发现运行中的 WorkBuddy 并标为就绪。",
              },
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/workbuddy-setup-dark.png",
            srcLight: "/help/img/workbuddy-setup-light.png",
            alt: "WorkBuddy 接入引导弹窗，展示安装登录步骤与重新查找按钮",
            caption:
              "WorkBuddy 接入引导：在电脑上打开并登录 WorkBuddy 桌面端、开启远程访问后点击「重新查找」，即可自动接入并开始同步对话。",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "workbuddy-features",
        title: "日常功能与专属斜杠命令",
        keywords: ["wb-status", "wb-models", "切换模型", "重命名", "新建对话"],
        blocks: [
          {
            type: "table",
            head: ["功能", "怎么用"],
            rows: [
              [
                "新建与继续对话",
                "像其他 Agent 一样点击 **新建对话** 选择 WorkBuddy 与工作目录，或直接点侧栏里已同步的历史 WorkBuddy 会话继续发消息。",
              ],
              [
                "切换模型",
                "在对话框底部的模型选择器里切换当前 WorkBuddy 账号可用的模型。",
              ],
              [
                "查看连接与账号状态",
                "在对话框里输入 `/wb-status`，查看当前 WorkBuddy 版本、登录账号、在线状态与当前模型。",
              ],
              [
                "查看全部可用模型",
                "在对话框里输入 `/wb-models`，列出当前 WorkBuddy 账号下所有可用模型。",
              ],
              [
                "重命名与停止回复",
                "支持在侧栏重命名对话，也支持在回复过程中按 `Esc` 随时停止。",
              ],
            ],
          },
        ],
      },
      {
        id: "workbuddy-notes",
        title: "使用注意事项与边界",
        keywords: ["限制", "Windows", "macOS", "Linux", "模型网关", "审批"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**自动拉起 WorkBuddy 桌面端**：支持 macOS 与 Windows 桌面端；如果已安装但尚未启动，在 Agents Anywhere 中启用或连接 WorkBuddy 时会自动在后台为你打开桌面客户端（无界面 Linux 服务器暂不支持）。",
              "**使用 WorkBuddy 自身账号与模型**：WorkBuddy 直接沿用你在 WorkBuddy 桌面端里的账号与模型额度（在模型网关中为只读状态），如需切换模型请在 WorkBuddy 桌面端内调整。",
              "**权限规则**：工具执行遵循你在 WorkBuddy 桌面端里的安全设置，建议在熟悉的工作目录中使用。",
            ],
          },
        ],
      },
    ],
  },

  "agents-more": {
    id: "agents-more",
    title: "更多 Agent（ACP 与原生 AAP）",
    description:
      "这一章列出内置目录里的其他常用编码 Agent，并解释 ACP 与原生 AAP 两种接入协议的区别。如果你想接入列表中没有的本地工具或自己开发的 Agent，可以参考文末的自定义添加步骤。",
    keywords: [
      "更多 Agent",
      "ACP",
      "AAP",
      "原生 AAP",
      "自定义 Agent",
      "OpenCode",
      "Cursor",
      "Pi",
      "Oh My Pi",
      "omp",
      "Qwen Code",
      "Kimi Code",
      "MiniMax Code",
      "Kilo Code",
      "Goose",
      "Qoder",
      "CodeBuddy",
      "GitHub Copilot",
      "Amp",
      "Auggie",
      "ZCode",
    ],
    sections: [
      {
        id: "builtin-catalog",
        title: "内置目录里的其他 Agent",
        keywords: ["OpenCode", "Cursor", "Pi", "Oh My Pi", "omp", "ZCode", "Qwen", "Kimi", "MiniMax", "Kilo Code", "Goose", "Qoder", "CodeBuddy", "Copilot", "Amp", "Auggie"],
        blocks: [
          {
            type: "prose",
            text: "打开任意在线电脑的设备页，以下编码 Agent 均已内置在目录中。电脑上已经安装过的会自动发现，未安装的可以直接点开卡片一键安装，用法与 Claude Code、Codex 保持一致：",
          },
          {
            type: "agentList",
            items: [
              {
                id: "zcode",
                name: "ZCode",
                summary:
                  "通过托管的 `zcode-acp-server` ACP 桥接运行本机 ZCode，复用已有账号、模型、会话、技能与 MCP 配置。",
              },
              {
                id: "opencode",
                name: "OpenCode",
                summary:
                  "通过 ACP 协议接入（`opencode acp`），支持一键安装、账号登录以及多协议模型供应商切换（OpenAI / Anthropic / Gemini）。",
              },
              {
                id: "cursor",
                name: "Cursor CLI",
                summary:
                  "自动识别 `cursor-agent`（`cursor-agent acp`），支持一键脚本安装和账号登录。",
              },
              {
                id: "pi",
                name: "Pi",
                summary:
                  "原生深度适配本机 `pi`，支持权限审批、计划模式、对话分叉回溯、实时上下文压缩进度与模型网关配置。",
              },
              {
                id: "omp",
                name: "Oh My Pi",
                summary:
                  "自动识别 `omp`（`omp acp`），支持一键安装、账号登录、自动更新、计划模式、思考强度调节与模型网关配置。",
              },
              {
                id: "qwen",
                name: "Qwen Code",
                summary:
                  "通过 `qwen --acp` 接入，支持官方安装脚本、npm 或 Homebrew 安装与模型网关配置。",
              },
              {
                id: "kimi",
                name: "Kimi Code",
                summary:
                  "通过 `kimi acp` 接入，支持一键安装、登录和模型网关多供应商切换。",
              },
              {
                id: "minimax",
                name: "MiniMax Code",
                summary:
                  "自动识别 `mcode`（`mcode acp`），支持登录登出与模型网关自定义端点。",
              },
              {
                id: "kilo",
                name: "Kilo Code",
                summary:
                  "通过 `kilo acp` 接入，支持 npm（`@kilocode/cli`）一键安装、官方登录与模型网关配置。",
              },
              {
                id: "goose",
                name: "Goose",
                summary:
                  "通过 `goose acp` 接入，支持官方脚本或 Homebrew（`block-goose-cli`）一键安装、账号配置与模型网关配置。",
              },
              {
                id: "qoder",
                name: "Qoder",
                summary:
                  "自动识别 `qodercli`（`qodercli --acp`），支持官方脚本或 npm（`@qoder-ai/qodercli`）一键安装、账号登录与版本更新。",
              },
              {
                id: "codebuddy",
                name: "CodeBuddy",
                summary:
                  "通过 `codebuddy-acp-server` 接入，支持 npm（`@tencent-ai/codebuddy-code`）一键安装、终端登录与版本更新。",
              },
              {
                id: "copilot",
                name: "GitHub Copilot",
                summary:
                  "通过 `copilot --acp` 接入，支持脚本、WinGet、npm 或 Homebrew 一键安装。",
              },
              {
                id: "amp",
                name: "Amp / Auggie",
                summary:
                  "均内置在设备目录中，安装后启用即可直接新建对话并查看工具执行过程。",
              },
            ],
          },
        ],
      },
      {
        id: "acp-vs-aap",
        title: "ACP 与原生 AAP 有什么区别？",
        keywords: ["ACP", "AAP", "协议", "区别", "能力"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere 同时支持两种标准协议来驱动本地 Agent，你可以根据目标工具支持哪种协议来选择：",
          },
          {
            type: "table",
            head: ["维度", "ACP（Agent Client Protocol）", "原生 AAP（Anywhere Agent Protocol）"],
            rows: [
              [
                "定位",
                "通用的开放编码 Agent 协议，生态覆盖最广",
                "Agents Anywhere 的原生 Agent 协议，能力表达最完整",
              ],
              [
                "内置代表",
                "Antigravity（原生增强 ACP）、ZCode、Oh My Pi、OpenCode、Cursor CLI、Qwen Code、Kimi Code、MiniMax Code、Kilo Code、Goose、Qoder、CodeBuddy、GitHub Copilot、Amp、Auggie 等",
                "Claude Code、Codex、DeepSeek Harness、WorkBuddy、Pi",
              ],
              [
                "交互能力",
                "支持流式回复、工具调用展示、审批卡片、切换模型、图片附件与斜杠命令（按 Agent 自身能力自动适配）",
                "完整支持双向历史同步、思考/推理强度、Plan 计划审阅、排队发送、运行中插话与自定义交互表单",
              ],
              [
                "通信方式",
                "通过标准输入输出（stdio）启动，由内置适配层自动转换到工作台",
                "直接通过标准输入输出（stdio）与 Agents Anywhere 通信，无需额外转换层",
              ],
            ],
          },
        ],
      },
      {
        id: "add-custom",
        title: "如何添加自定义 ACP 或原生 AAP Agent",
        keywords: ["自定义", "添加", "命令", "参数", "环境变量", "stdio"],
        blocks: [
          {
            type: "prose",
            text: "只要某个本地工具或你自己编写的程序实现了 **ACP** 或 **原生 AAP** 的 stdio 接口，就可以直接接入 Agents Anywhere，并在桌面端、网页端和手机端统一使用：",
          },
          {
            type: "steps",
            items: [
              {
                title: "打开「添加自定义 Agent」",
                body: "在左侧进入对应工作电脑的设备页，点击 Agent 列表右上角的 `+` 按钮。",
              },
              {
                title: "填写名称、Agent ID 并选择协议",
                body: "输入便于辨认的 **名称**（系统会自动生成不冲突的 **Agent ID**，也可手动修改），然后在协议选项里切换为 **ACP** 或 **原生 AAP**。",
              },
              {
                title: "填入启动命令、参数与环境变量",
                body: "输入这台电脑上可执行的命令与参数（例如 `my-agent --acp` 或 `/usr/local/bin/my-aap-agent`）。如需 API 密钥或额外配置，可在下方添加保存后不再显示原文的环境变量。",
              },
              {
                title: "保存并启用",
                body: "勾选 **立即启用** 后点击添加，它就会出现在设备页和新建对话的 Agent 选择列表中。后续也可以在它的 **Agent 设置** 中单独配置网络代理、临时对话目录与启动参数。",
              },
            ],
          },
          {
            type: "callout",
            title: "接入自定义 Agent 时的排查建议",
            text: "添加前，建议先在这台电脑的终端手动执行一遍相同的启动命令，确认命令在系统 PATH 中可找到且能正常启动。如果程序依赖 Node.js、Python 虚拟环境或特定路径，直接填写可执行文件的绝对路径会更稳定。",
          },
        ],
      },
    ],
  },
}
