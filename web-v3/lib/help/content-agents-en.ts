import type { HelpArticle } from "./types"

type AgentArticleId =
  | "agents-claude"
  | "agents-codex"
  | "agents-antigravity"
  | "agents-dsh"
  | "agents-workbuddy"
  | "agents-more"

export const HELP_AGENT_ARTICLES_EN: Record<AgentArticleId, HelpArticle> = {
  "agents-claude": {
    id: "agents-claude",
    title: "Claude Code",
    description:
      "Agents Anywhere connects to Claude Code on your computer and keeps terminal and workbench conversations in sync. This chapter explains how to install and sign in to Claude Code, use Plan mode, adjust thinking effort, and check subscription quotas.",
    keywords: [
      "claude code",
      "claude",
      "anthropic",
      "install",
      "plan mode",
      "thinking effort",
      "usage",
      "approval",
    ],
    agentIds: ["claude"],
    sections: [
      {
        id: "install",
        title: "Install & Connect",
        keywords: ["install", "sign in", "model credentials", "one-click"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Auto-discover or install in one click",
                body: "If `claude` is already installed on your computer, Agents Anywhere detects it automatically. Otherwise open the device page, click **Claude Code**, and install via official script, Homebrew, WinGet, or npm.",
              },
              {
                title: "Sign in or configure via Model Gateway",
                body: "For an official subscription, sign in under **Claude Code Settings › General**. To use Tokens Anywhere or a custom provider, apply a profile directly from **Settings (⌘,) › Model Gateway** (also works offline on Desktop) or switch anytime under **Models & plans**.",
              },
              {
                title: "Start or resume conversations",
                body: "Conversations started directly with `claude` in your terminal appear in the sidebar automatically so you can continue them from desktop, web, or phone.",
              },
            ],
          },
        ],
      },
      {
        id: "features",
        title: "Features & Everyday Use",
        keywords: ["plan", "permissions", "effort", "queue", "steer", "slash commands", "usage"],
        blocks: [
          {
            type: "table",
            head: ["Feature", "How to Use It"],
            rows: [
              [
                "Plan mode & permission levels",
                "Pick the permission level in the composer bar. In **Plan mode**, Claude proposes a structured plan before editing files; sensitive commands pause for approval.",
              ],
              [
                "Model & thinking effort",
                "Switch the active model and thinking depth directly in the composer based on task complexity.",
              ],
              [
                "Subscription quota windows",
                "When signed in with an official account, view your 5-hour and weekly quota windows under **Claude Code Settings › Models & plans**.",
              ],
              [
                "Queue & steer while running",
                "Follow-ups queue by default while Claude is busy; press `⌘Enter` (`Ctrl+Enter` on Windows/Linux) to steer mid-turn.",
              ],
              [
                "Slash commands",
                "Type `/` in the message box to access built-in commands supported by your installed Claude Code version.",
              ],
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "Special Notes",
        keywords: ["sdk", "launch", "scratch folders", "proxy"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Built-in native integration**: Agents Anywhere drives Claude Code directly, so extra CLI launch arguments aren't needed in **Launch** settings.",
              "**Scratch folders**: Quick chats without a chosen repository live under scratch folders (`~/Documents/Claude`, `~/.claude`) so your project list stays tidy.",
              "**Isolated network proxy**: To route only Claude Code through a proxy, configure **Claude Code Settings › General › Network Proxy** and click **Restart**.",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-agent-dark.png",
            srcLight: "/help/img/settings-agent-light.png",
            alt: "Agent Settings dialog showing General, Models & plans, Launch tabs and per-agent proxy",
            caption:
              "Device page › Agent Settings: manage sign-in, subscription quotas, model providers, and an isolated proxy for each agent.",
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
      "Agents Anywhere connects to Codex on your computer so terminal history and new tasks stay together. This chapter covers installing and signing in to Codex, tuning reasoning effort, managing approvals, and steering active turns.",
    keywords: [
      "codex",
      "openai",
      "chatgpt",
      "install",
      "reasoning effort",
      "sandbox",
      "steer",
      "auto title",
      "async questions",
      "write lock",
      "read-only",
      "takeover",
      "usage",
    ],
    agentIds: ["codex"],
    sections: [
      {
        id: "install",
        title: "Install & Connect",
        keywords: ["install", "sign in", "chatgpt", "model gateway", "model credentials"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Auto-discover or install in one click",
                body: "An installed `codex` CLI is detected automatically. Otherwise click **Codex** on the device page and install via official script, npm (`@openai/codex`), or Homebrew.",
              },
              {
                title: "Use ChatGPT sign-in or Model Gateway",
                body: "Sign in under **Codex Settings › General** to use your ChatGPT subscription, or apply a saved provider directly from **Model Gateway** (no background proxy needed).",
              },
              {
                title: "Keep terminal sessions in sync",
                body: "Existing Codex CLI sessions on your computer show up in the sidebar automatically.",
              },
            ],
          },
        ],
      },
      {
        id: "features",
        title: "Features & Everyday Use",
        keywords: ["effort", "approval", "sandbox", "steer", "queue", "auto title", "async questions", "usage"],
        blocks: [
          {
            type: "table",
            head: ["Feature", "How to Use It"],
            rows: [
              [
                "Reasoning effort",
                "Switch between `low`, `medium`, `high`, and `xhigh` right from the composer depending on task complexity.",
              ],
              [
                "Approval & sandbox policy",
                "Choose the approval and sandbox level per chat; commands needing confirmation appear as approval cards on desktop and phone.",
              ],
              [
                "Live steering (Steer)",
                "Press `⌘Enter` (`Ctrl+Enter`) while Codex is running to guide it mid-turn without aborting progress.",
              ],
              [
                "Automatic conversation titles",
                "On by default so new Codex chats receive a clear title automatically. Toggle **Auto-generate titles** anytime under **Codex Settings › General**.",
              ],
              [
                "Asynchronous questions",
                "If Codex asks a clarifying question while continuing work—or even after a turn finishes—the question card stays open so you can answer whenever you're ready from desktop, web, or phone.",
              ],
              [
                "Subscription quota windows",
                "When signed in with ChatGPT, inspect your remaining quota windows under **Codex Settings › Models & plans**.",
              ],
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "Special Notes",
        keywords: ["app-server", "write lock", "read-only", "takeover", "launch args", "proxy", "scratch"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Always-ready background connection**: Codex stays ready in the background so multiple project conversations remain responsive in parallel.",
              "**Read-only when open in another window**: If another Codex window (such as a local terminal) is currently using the same conversation, Agents Anywhere opens it read-only while keeping history in sync. Once the other window closes, click **Retry takeover** in the bottom bar to resume writing.",
              "**Custom launch args & isolated proxy**: Override executable paths, arguments, or env vars in **Codex Settings › Launch**, and set a Codex-only proxy in **General › Network Proxy** (click **Restart** after saving).",
              "**Scratch folders**: Quick chats without a project folder are grouped under scratch directories (`~/Documents/Codex`, `~/.codex`).",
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
      "Agents Anywhere connects to Antigravity on your computer so its conversations and models stay synced. This chapter covers installing and signing in to Antigravity and choosing whether new chats share storage with Antigravity Desktop.",
    keywords: [
      "antigravity",
      "agy",
      "google",
      "install",
      "conversation storage",
      "antigravity-cli",
      "storage directory",
    ],
    agentIds: ["antigravity"],
    sections: [
      {
        id: "install",
        title: "Install & Connect",
        keywords: ["install", "agy", "sign in"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Install the agy CLI in one click",
                body: "Click **Antigravity** on the device page and run the official installer (`curl -fsSL https://antigravity.google/cli/install.sh | bash` on macOS/Linux, or the PowerShell installer on Windows).",
              },
              {
                title: "Sign in to your account",
                body: "Open **Antigravity Settings › General** and click sign in (`agy login`), then complete authorization in your browser.",
              },
            ],
          },
        ],
      },
      {
        id: "storage-dir",
        title: "Conversation Storage: Sharing History With Antigravity Desktop",
        keywords: ["conversation storage", "antigravity-cli", "antigravity", "desktop"],
        blocks: [
          {
            type: "prose",
            text: "If you also use Antigravity Desktop / IDE on the same computer, choose where new conversations are saved under **Antigravity Settings › General › Conversation storage**:",
          },
          {
            type: "bullets",
            items: [
              "**CLI folder (`antigravity-cli`)**: Saves new conversations in the standalone CLI directory.",
              "**Desktop folder (`antigravity`)**: Saves new conversations directly in Antigravity Desktop's directory so both apps share them.",
            ],
          },
          {
            type: "callout",
            title: "Existing history from both folders stays visible",
            text: "Changing the storage location only decides where future conversations are saved and takes effect immediately on the next new chat; existing conversations in both folders continue to appear.",
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-antigravity-dark.png",
            srcLight: "/help/img/settings-antigravity-light.png",
            alt: "Antigravity Settings dialog showing isolated Network Proxy and the Conversation storage selector",
            caption:
              "Antigravity Settings › General: set an isolated proxy and choose whether new conversations save to the CLI or Desktop folder.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "features",
        title: "Features & Everyday Use",
        keywords: ["multi-model", "images", "approvals", "slash commands", "proxy"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Multi-model & provider support**: Use official sign-in or configure Gemini / OpenAI-compatible providers via **Model Gateway** or **Model providers**; live context compaction progress and summaries appear automatically during long turns.",
              "**Image attachments & approvals**: Paste screenshots directly into chat and approve tool actions from desktop or mobile.",
              "**Isolated network proxy**: Configure an Antigravity-only proxy under **Antigravity Settings › General › Network Proxy** and click **Restart**.",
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
      "Agents Anywhere connects to both the latest DSH Next and the official DSH Desktop app so your DSH conversations sync across desktop, web, and mobile. This chapter covers setup for both desktop clients and everyday notes.",
    keywords: [
      "deepseek harness",
      "dsh",
      "dsh next",
      "official dsh desktop",
      "dshdesktop.cn",
      "dsh-agent-bridge",
      "npm",
      "build scripts",
      "plugin",
      "install",
      "sync",
    ],
    agentIds: ["dsh"],
    actions: [
      { href: "https://dshdesktop.cn", label: "Download latest DSH Next", variant: "default" },
      { href: "https://github.com/anywhere-labs/dsh-agent-bridge", label: "Plugin Repository", variant: "outline" },
    ],
    sections: [
      {
        id: "install-dsh-next",
        title: "Option 1: DSH Next (Easiest)",
        keywords: ["dsh next", "download", "plugins", "switch", "dshdesktop.cn"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Download and install the latest DSH Next",
                body: "Download the latest **DSH Next** from [dshdesktop.cn](https://dshdesktop.cn) (available for macOS, Windows, and Linux).",
              },
              {
                title: "Turn on the plugin on the Plugins page",
                body: "Open DSH Next, go to its **Plugins** page, and enable the bundled **Agents Anywhere** plugin.",
              },
              {
                title: "Toggle DeepSeek Harness on in Agents Anywhere",
                body: "Switch back to **Agents Anywhere**, open your computer's device page, and turn on the **DeepSeek Harness** toggle to start syncing and chatting.",
              },
            ],
          },
        ],
      },
      {
        id: "install-official-desktop",
        title: "Option 2: Official DSH Desktop",
        keywords: ["official dsh desktop", "npm", "build scripts", "manual install", "dsh-agent-bridge"],
        blocks: [
          {
            type: "prose",
            text: "If you use the official **DSH Desktop** app, install the standalone bridge plugin manually from its Plugins page via **npm package** (source and full instructions at [anywhere-labs/dsh-agent-bridge](https://github.com/anywhere-labs/dsh-agent-bridge)):",
          },
          {
            type: "steps",
            items: [
              {
                title: "Install via npm package on the Plugins page",
                body: "Open the **Plugins** page in the official DSH Desktop app and manually install the npm package below:",
                code: "@agents-anywhere/dsh-agent-bridge",
              },
              {
                title: "Allow build scripts if prompted",
                body: "If DSH asks whether to **allow build scripts** during installation, choose **Allow** so the bridge finishes setting up properly.",
              },
              {
                title: "Enable the plugin and toggle DSH on in Agents Anywhere",
                body: "Enable the plugin in DSH, then return to **Agents Anywhere** (click **Check again** if needed) and turn on the **DeepSeek Harness** switch on your device page.",
              },
            ],
          },
          {
            type: "callout",
            tone: "caution",
            title: "Web edition is still in progress",
            text: "We recommend **DSH Next** or the **official DSH Desktop** app. The standalone web edition is still being adapted—you can install the plugin and try enabling it, though unexpected errors may occur. If you run the standalone DeepSeek Harness CLI, you can also install the bridge with `dsh plugin --profile desktop add @agents-anywhere/dsh-agent-bridge`.",
          },
        ],
      },
      {
        id: "features",
        title: "Features & Highlights",
        keywords: ["live sync", "approvals", "existing config", "read-only"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Two-way live sync**: Messages, approvals, and tool progress stay synchronized in real time between your DSH desktop client and Agents Anywhere on web or phone.",
              "**Reuses your existing DSH setup**: Uses the models, skills, and plugins already configured in DSH—no duplicate API keys needed.",
              "**Multi-window read-only guard**: If another window is actively writing to the same conversation, secondary views open read-only to prevent conflicts.",
            ],
          },
        ],
      },
      {
        id: "notes",
        title: "Good to Know",
        keywords: ["dsh next", "auto-start", "running", "plugin"],
        blocks: [
          {
            type: "callout",
            title: "DSH Next starts automatically for you",
            text: "If you use **DSH Next** and have already enabled the Agents Anywhere plugin once, you don't have to launch DSH Next manually beforehand—Agents Anywhere will automatically start DSH Next for you when needed. If you use the **official DSH Desktop** app, keep it running with the plugin enabled.",
          },
        ],
      },
    ],
  },

  "agents-workbuddy": {
    id: "agents-workbuddy",
    title: "WorkBuddy",
    description:
      "Agents Anywhere connects to WorkBuddy so your WorkBuddy conversations are synced and managed alongside your other chats. You can use WorkBuddy in Agents Anywhere just like any other agent; this chapter covers setup, everyday controls, and built-in slash commands.",
    keywords: [
      "workbuddy",
      "workbuddy.cn",
      "desktop",
      "wb-status",
      "wb-models",
      "install",
      "models",
      "sync",
    ],
    agentIds: ["workbuddy"],
    sections: [
      {
        id: "how-workbuddy-works",
        title: "How It Connects",
        keywords: ["how it works", "local", "native", "sync"],
        blocks: [
          {
            type: "prose",
            text: "Unlike CLI agents that need separate API keys, Agents Anywhere connects directly to the WorkBuddy Desktop app running on your computer:",
          },
          {
            type: "bullets",
            items: [
              "**Reuses your WorkBuddy account and models**: Once WorkBuddy Desktop is signed in, Agents Anywhere detects your account and loads your available models automatically—no extra login or API key needed.",
              "**Syncs existing history**: Conversations created in WorkBuddy Desktop appear in your sidebar so you can pick them up from phone, web, or another laptop.",
              "**Full tool timelines**: File reads, edits, and shell commands with their outputs are enriched locally and shown inline alongside replies.",
              "**Direct local connection**: Communication with WorkBuddy stays on your computer, then travels over your computer's Standard Protection or End-to-End Encrypted connection.",
            ],
          },
        ],
      },
      {
        id: "setup-workbuddy",
        title: "Three-Step Setup",
        keywords: ["install", "download", "detect", "macos", "windows"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Install and launch WorkBuddy Desktop",
                body: "Download WorkBuddy Desktop for macOS or Windows from [workbuddy.cn](https://www.workbuddy.cn) and open it.",
              },
              {
                title: "Sign in and enable remote access in WorkBuddy",
                body: "Sign in with your WorkBuddy account and turn on remote mobile access for this device in WorkBuddy settings.",
              },
              {
                title: "Switch back to Agents Anywhere",
                body: "Return to the device page (or click **Search again** in the WorkBuddy setup sheet). Agents Anywhere detects your running WorkBuddy automatically and marks it ready.",
              },
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/workbuddy-setup-dark.png",
            srcLight: "/help/img/workbuddy-setup-light.png",
            alt: "WorkBuddy guided setup sheet showing desktop sign-in steps and the Search again button",
            caption:
              "WorkBuddy setup guide: once WorkBuddy Desktop is open, signed in, and has remote access enabled, click Search again to connect and sync conversations.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "workbuddy-features",
        title: "Everyday Controls & Built-In Commands",
        keywords: ["wb-status", "wb-models", "switch model", "rename", "new chat"],
        blocks: [
          {
            type: "table",
            head: ["Feature", "How to Use It"],
            rows: [
              [
                "Start or resume chats",
                "Click **New Conversation**, pick WorkBuddy and a folder, or open any existing WorkBuddy session from the sidebar.",
              ],
              [
                "Switch models",
                "Choose any model available to your WorkBuddy account directly from the composer model picker.",
              ],
              [
                "Check status & account",
                "Type `/wb-status` in chat to inspect the WorkBuddy version, signed-in account, connection state, and active model.",
              ],
              [
                "List available models",
                "Type `/wb-models` in chat to print all models available under your WorkBuddy account.",
              ],
              [
                "Rename or stop",
                "Rename any session from the sidebar and press `Esc` anytime to stop an active reply.",
              ],
            ],
          },
        ],
      },
      {
        id: "workbuddy-notes",
        title: "Important Notes & Boundaries",
        keywords: ["limitations", "macos", "windows", "linux", "model gateway", "approvals"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Automatic WorkBuddy Desktop launch**: Supported on macOS and Windows desktops. If WorkBuddy Desktop is installed but not running, enabling or connecting WorkBuddy in Agents Anywhere automatically launches it in the background (headless Linux servers aren't supported).",
              "**Uses your WorkBuddy account and models**: WorkBuddy uses the account and models configured inside WorkBuddy Desktop (shown as read-only in Model Gateway). Manage WorkBuddy models directly in WorkBuddy Desktop.",
              "**Tool permissions**: Tool execution follows the safety rules configured inside WorkBuddy Desktop.",
            ],
          },
        ],
      },
    ],
  },

  "agents-more": {
    id: "agents-more",
    title: "More Agents (ACP & Native AAP)",
    description:
      "This chapter lists the other coding agents included in the built-in catalog and explains how ACP differs from Native AAP. If you want to connect a tool that isn't listed—or an agent you wrote yourself—follow the custom agent steps at the bottom.",
    keywords: [
      "more agents",
      "acp",
      "aap",
      "native aap",
      "custom agent",
      "opencode",
      "cursor",
      "pi",
      "omp",
      "oh my pi",
      "qwen code",
      "kimi code",
      "minimax code",
      "kilo code",
      "goose",
      "qoder",
      "codebuddy",
      "github copilot",
      "amp",
      "auggie",
      "zcode",
    ],
    sections: [
      {
        id: "builtin-catalog",
        title: "Other Built-In Catalog Agents",
        keywords: ["opencode", "cursor", "pi", "omp", "oh my pi", "zcode", "qwen", "kimi", "minimax", "kilo code", "goose", "qoder", "codebuddy", "copilot", "amp", "auggie"],
        blocks: [
          {
            type: "prose",
            text: "Open any online computer's device page to find these agents already included in the catalog. Installed ones are detected automatically, and missing ones can be installed in one click:",
          },
          {
            type: "agentList",
            items: [
              {
                id: "zcode",
                name: "ZCode",
                summary:
                  "Runs the local ZCode runtime through the managed `zcode-acp-server` ACP bridge, reusing your existing ZCode account, models, sessions, skills, and MCP setup.",
              },
              {
                id: "opencode",
                name: "OpenCode",
                summary:
                  "Connects over ACP (`opencode acp`) with one-click install, sign-in, and multi-format provider switching (OpenAI / Anthropic / Gemini).",
              },
              {
                id: "cursor",
                name: "Cursor CLI",
                summary:
                  "Auto-detects `cursor-agent` (`cursor-agent acp`) with script installation and account sign-in.",
              },
              {
                id: "pi",
                name: "Pi",
                summary:
                  "Native integration for local `pi` supporting permission approvals, Plan mode, conversation branching, live compaction progress, and Model Gateway setup.",
              },
              {
                id: "omp",
                name: "Oh My Pi",
                summary:
                  "Auto-detects `omp` (`omp acp`) with one-click install, sign-in, built-in updates, Plan mode, thinking effort, and Model Gateway setup.",
              },
              {
                id: "qwen",
                name: "Qwen Code",
                summary:
                  "Connects via `qwen --acp` with official script, npm, or Homebrew installation and Model Gateway configuration.",
              },
              {
                id: "kimi",
                name: "Kimi Code",
                summary:
                  "Connects via `kimi acp` with one-click install, sign-in, and Model Gateway switching.",
              },
              {
                id: "minimax",
                name: "MiniMax Code",
                summary:
                  "Auto-detects `mcode` (`mcode acp`) with account sign-in/out and Model Gateway custom endpoints.",
              },
              {
                id: "kilo",
                name: "Kilo Code",
                summary:
                  "Connects via `kilo acp` with one-click npm (`@kilocode/cli`) install, sign-in, and Model Gateway support.",
              },
              {
                id: "goose",
                name: "Goose",
                summary:
                  "Connects via `goose acp` with official script or Homebrew (`block-goose-cli`) install, account setup, and Model Gateway support.",
              },
              {
                id: "qoder",
                name: "Qoder",
                summary:
                  "Auto-detects `qodercli` (`qodercli --acp`) with official script or npm (`@qoder-ai/qodercli`) installation, account sign-in, and one-click updates.",
              },
              {
                id: "codebuddy",
                name: "CodeBuddy",
                summary:
                  "Connects via `codebuddy-acp-server` with one-click npm (`@tencent-ai/codebuddy-code`) installation, terminal sign-in, and updates.",
              },
              {
                id: "copilot",
                name: "GitHub Copilot",
                summary:
                  "Connects via `copilot --acp` with script, WinGet, npm, or Homebrew installation.",
              },
              {
                id: "amp",
                name: "Amp / Auggie",
                summary:
                  "Included in the built-in catalog—enable after installing to chat and inspect tool calls across devices.",
              },
            ],
          },
        ],
      },
      {
        id: "acp-vs-aap",
        title: "ACP vs. Native AAP",
        keywords: ["acp", "aap", "protocol", "difference", "capabilities"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere supports two open protocols for driving local agents so you can connect both community CLI tools and native integrations:",
          },
          {
            type: "table",
            head: ["", "ACP (Agent Client Protocol)", "Native AAP (Anywhere Agent Protocol)"],
            rows: [
              [
                "Role",
                "Broad open protocol supported by many third-party coding CLIs",
                "Agents Anywhere's native protocol with the richest set of controls",
              ],
              [
                "Built-in examples",
                "Antigravity (native-enhanced ACP), ZCode, Oh My Pi, OpenCode, Cursor CLI, Qwen Code, Kimi Code, MiniMax Code, Kilo Code, Goose, Qoder, CodeBuddy, GitHub Copilot, Amp, Auggie",
                "Claude Code, Codex, DeepSeek Harness, WorkBuddy, Pi",
              ],
              [
                "Capabilities",
                "Streaming replies, tool calls, approvals, model selection, image attachments, and slash commands (adapted automatically to each agent)",
                "Full two-way history sync, thinking/reasoning effort, Plan review, Queue, live Steer, and structured prompts",
              ],
              [
                "Transport",
                "Runs over stdio and is adapted automatically into the workbench",
                "Speaks AAP directly over stdio with no translation layer",
              ],
            ],
          },
        ],
      },
      {
        id: "add-custom",
        title: "Adding a Custom ACP or Native AAP Agent",
        keywords: ["custom", "add", "command", "args", "env", "stdio"],
        blocks: [
          {
            type: "prose",
            text: "Any local tool or custom program that implements **ACP** or **Native AAP** over stdio can be added to a computer and used from Desktop, Web, and mobile:",
          },
          {
            type: "steps",
            items: [
              {
                title: "Open “Add custom agent”",
                body: "Open the target computer's device page and click the `+` button at the top right of the Agents section.",
              },
              {
                title: "Set Name, Agent ID, and Protocol",
                body: "Enter a display **Name** (a unique **Agent ID** is generated automatically and can be edited), then pick **ACP** or **Native AAP**.",
              },
              {
                title: "Enter the command, arguments, and environment variables",
                body: "Provide the executable and flags on that computer (for example `my-agent --acp` or `/usr/local/bin/my-aap-agent`). Add any environment variables (hidden after saving) if the tool requires API keys.",
              },
              {
                title: "Save and enable",
                body: "Toggle **Enable now** and save. The agent immediately appears in New Conversation and supports its own **Agent Settings** (per-agent proxy, scratch folders, and launch overrides).",
              },
            ],
          },
          {
            type: "callout",
            title: "Quick tip before adding a custom agent",
            text: "Test the same launch command once in a terminal on that computer first to verify it is on `PATH` and starts cleanly. For tools inside a Python virtualenv or custom directory, entering the absolute path to the executable is the most reliable option.",
          },
        ],
      },
    ],
  },
}
