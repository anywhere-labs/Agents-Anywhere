import { HELP_AGENT_ARTICLES_EN } from "./content-agents-en"
import type { HelpArticle, HelpPageId } from "./types"

export const HELP_ARTICLES_EN: Record<HelpPageId, HelpArticle> = {
  ...HELP_AGENT_ARTICLES_EN,
  overview: {
    id: "overview",
    title: "Help Center",
    description:
      "User documentation for Agents Anywhere. Start here if you're new to the workbench, looking for where a setting lives, deciding between protection levels, or setting up a specific agent.",
    keywords: ["overview", "help", "guide", "documentation", "start", "docs"],
    actions: [
      { href: "/help/settings", label: "Explore Settings", variant: "default" },
      { href: "/help/getting-started", label: "Quickstart", variant: "outline" },
    ],
    sections: [
      {
        id: "what-it-is",
        title: "What Agents Anywhere Is",
        keywords: ["workbench", "desktop", "web", "mobile", "how it works"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere is a cross-device workbench for coding agents. Run Claude Code, Codex, WorkBuddy, DeepSeek Harness, Antigravity, OpenCode, and other agents on your own computers, then continue conversations, approve actions, preview files, and use terminals from Desktop, Web, iOS, or Android.",
          },
          {
            type: "prose",
            text: "Your code and agent processes always stay on **your own computers**, never inside a hosted cloud sandbox. On Desktop, you can work completely offline without signing in.",
          },
        ],
      },
      {
        id: "explore",
        title: "Browse by Topic",
        keywords: ["topics", "index", "sections"],
        blocks: [
          {
            type: "cards",
            items: [
              {
                href: "/help/getting-started",
                title: "Quickstart & Modes",
                body: "Offline local mode vs. cloud account, connecting computers, and signing in on mobile or web.",
              },
              {
                href: "/help/mobile",
                title: "iOS & Android Apps",
                body: "Liquid Glass native apps, QR code sign-in, push alerts, Dynamic Island Live Activities, background limits, and tablet split view.",
              },
              {
                href: "/help/settings",
                title: "Settings",
                body: "See what This App, Account & Cloud, Device Settings, and Agent Settings each control and where to open them.",
              },
              {
                href: "/help/proxies",
                title: "Network Proxies",
                body: "How the isolated Service, Terminal, and per-Agent network proxies work and how to configure each one.",
              },
              {
                href: "/help/local-direct",
                title: "Local Direct (LAN Mode)",
                body: "Connect directly over the same Wi-Fi or Tailscale network without signing in—always end-to-end encrypted with optional 1-hop relay.",
              },
              {
                href: "/help/security",
                title: "Security & Encryption",
                body: "Standard Protection vs. End-to-End Encryption, 8-character security code pairing, and Sync Encryption (PIN).",
              },
              {
                href: "/help/security/boundary",
                title: "Who Can See Your Data",
                body: "What Agents Anywhere protects, which external services or devices see parts of your data, and what stays in your hands.",
              },
              {
                href: "/help/agents",
                title: "Agents & Updates",
                body: "Automatic discovery of 19 built-in agents, version checks and one-click updates, two ways to configure models, and subscription usage.",
              },
              {
                href: "/help/credentials",
                title: "Model Gateway",
                body: "Save Tokens Anywhere or custom model keys once and apply them to agents across your computers—keeps working even after you quit.",
              },
              {
                href: "/help/agents/claude",
                title: "Claude Code",
                body: "Install and use Claude Code with Plan mode, thinking effort, and subscription quota windows.",
                agentIds: ["claude"],
              },
              {
                href: "/help/agents/codex",
                title: "Codex",
                body: "Install and use Codex with reasoning effort, live steering, and ChatGPT subscription usage.",
                agentIds: ["codex"],
              },
              {
                href: "/help/agents/antigravity",
                title: "Antigravity",
                body: "Connect Antigravity and optionally share conversation storage with Antigravity Desktop.",
                agentIds: ["antigravity"],
              },
              {
                href: "/help/agents/dsh",
                title: "DeepSeek Harness",
                body: "Supports both DSH Next and official DSH Desktop—enable the plugin and toggle DSH on in Agents Anywhere.",
                agentIds: ["dsh"],
              },
              {
                href: "/help/agents/workbuddy",
                title: "WorkBuddy",
                body: "Connect WorkBuddy Desktop so its conversations and models are synced and managed alongside your other agents.",
                agentIds: ["workbuddy"],
              },
              {
                href: "/help/agents/more",
                title: "More Agents (ACP & AAP)",
                body: "OpenCode, Cursor, Oh My Pi, Pi, Kilo Code, Goose, Qoder, CodeBuddy, and how to add custom ACP or native AAP agents.",
              },
              {
                href: "/help/workspace",
                title: "Workspace & Shortcuts",
                body: "Projects, hiding and restoring items, Queue vs. Steer, image pinch zoom, Port Previews, Cloud Drive, and shortcuts.",
              },
              {
                href: "/help/orches",
                title: "Orches & @ Mentions",
                body: "Install once and type @ in chat to hand off conversations, run remote tasks, and pull files across computers.",
              },
              {
                href: "/help/sharing",
                title: "Sharing & Troubleshooting",
                body: "Share a computer with time-limited invite links and fix offline devices, yellow warnings, or proxy issues.",
              },
            ],
          },
        ],
      },
      {
        id: "quick-answers",
        title: "Four Quick Answers",
        keywords: ["faq", "common questions", "where is settings"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "Why are there multiple Settings places? Which one should I open?",
                answer:
                  "Settings are grouped strictly by scope into four layers: **Settings (⌘,)** from the bottom-left menu covers **This App** and **Account & Cloud**; opening a computer and clicking the top-right gear opens **Device Settings** (remote access, encryption, sharing, hidden items); and clicking the gear next to an agent on a device page opens **Agent Settings** (models, sign-in, and agent proxy).",
                defaultOpen: true,
              },
              {
                question: "Can I use Agents Anywhere without signing in?",
                answer:
                  "Yes. The Desktop app (macOS, Windows, Linux) works offline for local agents, conversations, files, and terminals, and you can also turn on **Local Direct** to pair a phone, tablet, or another laptop on the same Wi-Fi or Tailscale network (see [Local Direct](/help/local-direct)). Signing in to your account is recommended for the full cross-device experience—reaching your computers from anywhere on mobile or web, receiving push alerts and Live Activities, syncing Model Gateway profiles across devices, and using Cloud Drive, Port Previews, and Device Sharing.",
              },
              {
                question: "Why didn't changing my proxy affect my agent—or why did it break sign-in?",
                answer:
                  "Network proxies are separated into three completely isolated layers: the service proxy in **Settings › This App › General** only affects sign-in, tunnels, and Cloud Drive; the terminal proxy in **Device Settings › General** only affects interactive terminals; and the agent proxy in **Agent Settings › General › Network Proxy** only affects that specific agent.",
              },
              {
                question: "Are my conversations and files stored in the cloud?",
                answer:
                  "No — your conversation contents and code files are never stored. With either protection level, the cloud never stores what you and your agents say or the files they touch. The difference is how much basic information the cloud temporarily keeps: Standard Protection keeps session titles, device names, agent names, and to-do progress so your cross-device list, notifications, and Live Activities work; End-to-End Encryption keeps none of that, so the server never obtains session titles, folder names, or contents.",
              },
            ],
          },
        ],
      },
    ],
  },

  "getting-started": {
    id: "getting-started",
    title: "Quickstart & Modes",
    description:
      "This chapter introduces what Agents Anywhere does and what problems it solves, explains what works offline versus signed in to a cloud account, and walks through connecting your first computer, server, or phone.",
    keywords: ["quickstart", "introduction", "purpose", "offline", "sign in", "desktop", "mobile", "qr", "headless", "server", "add device"],
    sections: [
      {
        id: "what-it-solves",
        title: "What Agents Anywhere Does & Why Use It",
        keywords: ["introduction", "purpose", "workbench", "cross-device"],
        blocks: [
          {
            type: "prose",
            text: "When you use coding agents such as Claude Code, Codex, WorkBuddy, or DeepSeek Harness every day, they are usually scattered across separate terminals and desktop windows. Once you step away from your desk or switch machines, you lose sight of running tasks, can't approve commands, and end up copy-pasting context between chats.",
          },
          {
            type: "prose",
            text: "Agents Anywhere brings those tools together into one **cross-device coding agent workbench**:",
          },
          {
            type: "bullets",
            items: [
              "**Manage your agents in one place**: Keep multiple coding agents across one or more computers organized under a single interface for projects, conversations, file diffs, and terminals.",
              "**Stay in control away from your desk**: Sign in to check progress, answer questions, approve commands, preview code, and open local port previews from your phone, tablet, browser, or another laptop.",
              "**Your code stays on your own machines**: Agents run locally on your computers or servers—the cloud never hosts your repositories or stores conversation contents.",
            ],
          },
        ],
      },
      {
        id: "offline-vs-cloud",
        title: "Offline Local Mode vs. Cloud Account",
        keywords: ["offline", "cloud", "comparison"],
        blocks: [
          {
            type: "prose",
            text: "Signing in to a cloud account is recommended for the complete cross-device experience (access from anywhere, push alerts & Live Activities, synced settings, and Cloud Drive). Desktop also lets you start locally offline and sign in anytime from the bottom-left menu:",
          },
          {
            type: "table",
            head: ["Capability", "Offline Local Mode (Desktop)", "Signed In to a Cloud Account"],
            rows: [
              ["Local agents, conversations, files, and terminals", "Full access", "Full access"],
              ["Orches @ mentions across chats on this computer", "Available", "Available, plus cross-computer orchestration"],
              ["Same Wi-Fi or Tailscale Local Direct (phone / another laptop)", "Available (turn on Local Direct, no sign-in)", "Available (plus 1-hop relay via online computer)"],
              ["Internet & web browser remote access", "Not available", "Available (Standard Protection or End-to-End Encryption)"],
              ["Synced Model Gateway and preferences", "Saved on this computer only", "Automatically synced across your clients"],
              ["Cloud Drive transfers, Port Previews, and Device Sharing", "Not available", "Available"],
            ],
          },
        ],
      },
      {
        id: "connect-computer",
        title: "Connect Your First Work Computer",
        keywords: ["install", "desktop", "linux", "headless", "anywhere-cli"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Daily laptop or workstation: install Desktop",
                body: "Install Agents Anywhere Desktop on macOS, Windows, or Linux. Its built-in connection service starts automatically and discovers installed agents such as Claude Code, Codex, WorkBuddy, DeepSeek Harness, and Antigravity.",
              },
              {
                title: "Turn on remote access when ready",
                body: "Open the bottom-left menu and click **Sign in** to connect to the official cloud or your self-hosted server. If you launch Desktop from a web sign-in link, Desktop always pauses locally to confirm the target account and server address first (clearly flagging unofficial servers). The first time you bring this computer online, choose **Standard Protection** or **End-to-End Encryption** (you can switch anytime in Device Settings).",
              },
              {
                title: "Headless Linux server: connect with anywhere-cli",
                body: "For servers without a GUI, install `npm install -g anywhere-cli`, then run `anywhere-cli login` and `anywhere-cli serve` to connect. You can also manage local agent model configurations directly with `anywhere-cli config`.",
              },
            ],
          },
        ],
      },
      {
        id: "mobile-and-web",
        title: "Continue From Phone, Tablet, or Browser",
        keywords: ["ios", "android", "web", "qr code", "mobile login"],
        blocks: [
          {
            type: "prose",
            text: "Sign in with the same account on Web, iOS, or Android to view all your online computers, answer approval prompts, and receive live completion alerts.",
          },
          {
            type: "callout",
            title: "Sign in on your phone with a QR code (requires 3.0.0+)",
            text: "When Desktop is already signed in, open **Mobile Connect › Scan to Sign In** from the sidebar (or choose **Mobile QR Sign-In** in the bottom-left account menu) and scan with **Agents Anywhere 3.0.0 or later** to sign in without typing server URLs or passwords. Running an older app or hitting scan errors? See [QR Sign-In & v2 Upgrade Troubleshooting](/help/mobile#troubleshooting).",
          },
          {
            type: "prose",
            text: "If a work computer uses End-to-End Encryption, your new phone or browser will complete a quick 8-character security code check before connecting—see [Security & Encryption](/help/security#pairing). For iPhone, iPad, and Android app details, see [iOS & Android Apps](/help/mobile).",
          },
        ],
      },
    ],
  },

  mobile: {
    id: "mobile",
    title: "iOS & Android Apps",
    description:
      "Agents Anywhere ships native apps for iPhone, iPad, and Android phones, tablets, and foldables. This chapter covers system requirements, installing 3.0, QR code sign-in and v2 upgrade troubleshooting, push notifications, Dynamic Island Live Activities, and how background updates work on mobile.",
    keywords: [
      "ios",
      "ipad",
      "android",
      "phone",
      "tablet",
      "foldable",
      "liquid glass",
      "qr sign-in",
      "older version",
      "v2",
      "3.0",
      "testflight",
      "app store",
      "system camera",
      "invalid qr",
      "404",
      "troubleshooting",
      "push",
      "notification permission",
      "dynamic island",
      "live activities",
      "encrypted",
      "todo",
      "download",
      "tables",
      "copy table",
      "background",
      "split view",
    ],
    sections: [
      {
        id: "requirements",
        title: "Supported Devices, OS Requirements & How to Install",
        keywords: ["minimum version", "ios 26", "android 10", "liquid glass", "requirements", "testflight", "app store", "3.0"],
        blocks: [
          {
            type: "prose",
            text: "The mobile apps are built natively for each platform with a Liquid Glass look and feel and system-native navigation. Connecting to a 3.0 computer or cloud account requires **version 3.0.0 or later**:",
          },
          {
            type: "table",
            head: ["Platform", "Minimum OS", "Native Highlights & Installation"],
            rows: [
              [
                "**iOS / iPadOS**",
                "**iOS 26.0** or later",
                "Native Liquid Glass chrome, Lock Screen & Dynamic Island Live Activities, adaptive iPad split view; install the latest 3.0 release via **TestFlight** (the App Store listing is still legacy v2)",
              ],
              [
                "**Android**",
                "**Android 10 (API 29)** or later",
                "Adaptive Liquid Glass chrome, ongoing live notifications, tablet & foldable split view; install the latest official APK from the download page with in-app updates",
              ],
            ],
          },
          {
            type: "callout",
            title: "Quickest way to download or connect your phone",
            text: "Open **Mobile Connect** in the Desktop or Web sidebar for one-click **Scan to Sign In** and **Scan to Download**. Scanning the download code with your phone's built-in Camera automatically detects iPhone, iPad, or Android and shows the right 3.0 installer.",
          },
          {
            type: "figure",
            srcDark: "/help/img/mobile-connect-dark.png",
            srcLight: "/help/img/mobile-connect-light.png",
            alt: "Mobile Connect page with Scan to Sign In and Scan to Download buttons",
            caption: "Open Mobile Connect from the sidebar anytime to sign in by QR code or download the latest 3.0 mobile app.",
            aspect: "wide",
          },
        ],
      },
      {
        id: "sign-in-and-pairing",
        title: "QR Code Sign-In & End-to-End Pairing",
        keywords: ["qr code", "sign in", "3.0", "system camera", "downloaded", "verified app", "green lock", "pairing"],
        blocks: [
          {
            type: "prose",
            text: "Besides signing in manually with your server URL and credentials, you can pair your phone in seconds from an already signed-in Desktop or Web session (make sure your phone has **version 3.0.0 or later** installed):",
          },
          {
            type: "steps",
            items: [
              {
                title: "Open “Mobile QR Sign-In” on Desktop or Web",
                body: "Open **Mobile Connect › Scan to Sign In** in the sidebar (or choose **Mobile QR Sign-In** in the bottom-left account menu / **Settings (⌘,) › Account & Cloud › Account**) to display a one-time login QR code.",
              },
              {
                title: "Need 3.0 or still on an older app? Download with your phone's Camera first",
                body: "Click **Download Latest Version (3.0.0+)** in the warning card to open the stacked download dialog. Scan that download code using **your phone's built-in Camera app** (not an older Agents Anywhere scanner) to install the latest release, then click **I've Downloaded It** to return straight to the login QR code underneath.",
              },
              {
                title: "Scan from Agents Anywhere 3.0 and approve on Desktop",
                body: "Open **Agents Anywhere 3.0** on your phone, tap **Scan QR Code** on the sign-in screen, point at the login QR code, and click **Approve Sign-In** on Desktop—no typing server addresses or passwords.",
              },
              {
                title: "Verify once for End-to-End Encrypted computers",
                body: "Native iOS and Android apps are recognized as **Verified Apps (green lock)**. The first time you open an encrypted computer, verify the 8-character security code on that computer to approve the connection.",
              },
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/mobile-login-qr-dark.png",
            srcLight: "/help/img/mobile-login-qr-light.png",
            alt: "Mobile QR sign-in dialog showing the 3.0.0+ requirement and older-version troubleshooting card",
            caption: "Step 1 dialog: displays the one-time login QR code with a clear warning card if your phone still runs an older v2 app.",
            aspect: "dialog",
          },
          {
            type: "figure",
            srcDark: "/help/img/mobile-download-qr-dark.png",
            srcLight: "/help/img/mobile-download-qr-light.png",
            alt: "Stacked download dialog instructing users to scan with their phone's system Camera and click I've Downloaded It",
            caption: "Step 2 stacked download dialog: scan with your phone's built-in Camera to install 3.0.0+, then click I've Downloaded It to return directly to the login QR code.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "troubleshooting",
        title: "QR Sign-In & Upgrading From v2: Troubleshooting",
        keywords: [
          "troubleshooting",
          "older version",
          "v2",
          "invalid qr",
          "not a mobile login qr code",
          "404",
          "request failed",
          "no response",
          "system camera",
          "wechat",
          "testflight",
          "app store",
          "forgot password",
          "no email",
          "expired",
          "lan",
        ],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere 3.0 introduces a new mobile app and account system, so older v2 apps and accounts created before December 2026 cannot be mixed with 3.0. Match what you see on screen below to fix it right away:",
          },
          {
            type: "faq",
            items: [
              {
                question: "My phone says “This is not an Agents Anywhere mobile login QR code” or “invalid QR code”",
                answer:
                  "Your phone still has an older v2 app installed (for example, from an earlier App Store or APK download), which does not recognize 3.0 sign-in QR codes. Click **Download Latest Version (3.0.0+)** in the sign-in dialog, then scan the new download QR code using **your phone's built-in Camera app** (not the old app's scanner). On iPhone / iPad, install the latest 3.0 release via **TestFlight** (the App Store version is still legacy v2 and cannot pair with 3.0); on Android, download and install the latest APK right over the old app. Once installed, click **I've Downloaded It** and scan the login QR code again from the new app.",
                defaultOpen: true,
              },
              {
                question: "Scanning fails with “request failed / 404 / cannot connect,” or the computer screen never reacts",
                answer:
                  "This usually happens with an older v2 Android app—it still calls legacy endpoints that are no longer active, so the phone errors out while the computer stays stuck on the QR screen. Click **Download Latest Version (3.0.0+)**, scan the download QR code with your phone's built-in Camera to install version 3.0.0 or later over the old app, and scan again from the new app.",
                defaultOpen: true,
              },
              {
                question: "Scanning the login QR code with my phone's Camera or WeChat only shows gibberish text",
                answer:
                  "The two QR codes use different scanners: the **login QR code** must be scanned from **inside Agents Anywhere 3.0** (tap **Scan QR Code** on the app's sign-in screen); your system Camera or WeChat only displays the raw data text and won't open anything. If you haven't installed 3.0 yet, click **Download Latest Version (3.0.0+)** first, scan the **download QR code** with your built-in Camera to install the app, then use the app's scanner on the login QR code.",
              },
              {
                question: "Scanning the download QR code inside the old Agents Anywhere app says it's invalid",
                answer:
                  "The download QR code is a website link, while the in-app scanner only reads sign-in codes and cannot open web pages. Switch back to your phone's home screen and scan the download QR code with your **built-in Camera app** (or WeChat) to open the download page in your browser.",
              },
              {
                question: "Desktop says my account doesn't exist, or “Forgot password” never sends a verification email",
                answer:
                  "Agents Anywhere 3.0 uses a new account system, so legacy accounts registered before December 2026 are retired—they cannot sign in and won't receive password reset emails. Sign in with a phone verification code or a third-party provider to create a new account automatically, or click **Create account** to register with email, then scan to sign in on your 3.0 mobile app with that new account.",
              },
              {
                question: "I'm already on 3.0, but the QR code expired—or I want to connect over Wi-Fi without signing in",
                answer:
                  "Login QR codes expire after a few minutes for security; click **Refresh QR Code** on your computer to generate a fresh one. If you prefer not to sign in to a cloud account and only want to control a computer on the same Wi-Fi or Tailscale network, don't scan the cloud login code—open **Device Settings › Local Direct** on your computer and tap **Use on Local Network** at the bottom of the mobile sign-in screen to scan the local pairing code instead.",
              },
            ],
          },
        ],
      },
      {
        id: "offline-lan",
        title: "Use on Local Network Without Signing In",
        keywords: ["lan", "local direct", "offline", "no sign-in", "wifi", "tailscale", "relay"],
        blocks: [
          {
            type: "prose",
            text: "To control a work computer on the same Wi-Fi or Tailscale network from your phone or tablet without signing in to a cloud account, tap **Use on Local Network** at the bottom of the mobile sign-in screen:",
          },
          {
            type: "bullets",
            items: [
              "**Direct connection on the same network**: Both devices must share the same Wi-Fi or virtual private network (such as Tailscale). Scan the QR code from your computer's **Local Direct** settings for one-step end-to-end encrypted pairing, or pick a nearby device / enter an address and verify the 8-character security code.",
              "**Single-host connection with automatic relayed devices**: Offline mobile mode connects to one host computer at a time. Any Local Direct devices that host allows relaying appear automatically with no extra pairing needed.",
              "**Switch hosts or sign in anytime**: Once connected, mobile **Settings** shows the connected computer name with **Device Settings** and **Disconnect** buttons. Disconnect to return to the sign-in screen, pick another host, or sign in to a cloud account. See [Local Direct (LAN Mode)](/help/local-direct) for details.",
            ],
          },
        ],
      },
      {
        id: "notifications-and-live",
        title: "Notifications, Live Activities & Background Limits",
        keywords: ["notifications", "push permission", "auto prompt", "dynamic island", "live activities", "push-to-start", "multi-session", "agent questions", "silent", "todo", "encrypted", "ongoing notification", "background", "battery", "shared notifications", "local direct"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Agent questions & distinct consecutive approvals**: You'll hear right away when an agent finishes a long task, hits an error, requests approval, or asks a non-blocking **Agent question**. Non-blocking **Agent questions** stay silent by default without pausing execution; back-to-back approvals in the same conversation each notify independently without cooldown collapse; duplicates, reconnects, history replays, and forked sessions never re-trigger old alerts; and manually stopping a turn stays quiet.",
              "**Independent channels, synced categories & foreground rules**: Delivery toggles for Desktop native alerts, browser alerts, offline Web Push, and iOS/Android push stay independent. When signed in, your category preferences—approvals, **Agent questions**, completions, errors, sound, and opt-in **Shared & collaborator alerts** (off by default)—sync automatically across clients. The conversation currently open in the foreground always stays quiet, while other conversations follow **Only when in background**.",
              "**Multi-session iOS Dynamic Island & Push-to-Start**: iPhone Live Activities track multiple running conversations in the background (showing up to 3 rows plus an overflow count, prioritized as Pinned › Approval needed › Agent question › Recently opened › Running) with live **to-do progress**. Even when you pin one chat, an approval or question in another chat shows a temporary alert focus while keeping your pinned progress intact, and tapping jumps straight to the right conversation. On **iOS 17.2 and later**, starting a task on your computer or browser can automatically launch the Live Activity on your iPhone even if the app wasn't open (**Push-to-Start**). Finishing or stopping one chat keeps other running tasks on the island until the last one ends, and manual stops dismiss silently.",
              "**Android multi-task live updates**: On Android, multiple active conversations each maintain their own live progress notification in the shade, and tapping any notification jumps directly to that exact computer and chat without disturbing other running tasks.",
              "**End-to-End Encryption privacy & local-network alerts**: Cloud push alerts from **End-to-End Encrypted** computers never carry conversation titles, question text, agent names, or to-do progress—only generic prompts—and iPhone Live Activities simply display **“Encrypted”** and open the device view. Over [Local Direct](/help/local-direct) or offline Desktop mode, alerts are delivered directly on your client without touching any cloud server.",
            ],
          },
          {
            type: "callout",
            title: "How background connections work on mobile",
            text: "To preserve battery life, iOS and Android pause background network connections shortly after you leave an app, so mobile clients don't hold live streams open indefinitely in the background. Push alerts and Live Activities deliver completions, agent questions, to-do updates, and approval prompts while you're away, and reopening the app immediately reconnects and refreshes the latest timeline. On Android, you can optionally exempt the app from battery optimization for steadier ongoing notifications.",
          },
        ],
      },
      {
        id: "tablet-and-layout",
        title: "Split View, File Downloads, Wide Tables & In-App Updates",
        keywords: ["ipad", "tablet", "foldable", "split view", "download", "10 mb", "tables", "copy table", "sidebar drawer", "pinch zoom", "terminal", "new folder", "hdr", "updates", "help center"],
        blocks: [
          {
            type: "prose",
            text: "On larger screens, the native mobile apps automatically adapt into a desktop-class multi-column layout alongside touch-first file download, table, and update features:",
          },
          {
            type: "bullets",
            items: [
              "**Adaptive split view**: On iPad, Android tablets, and unfolded foldables, the sidebar device/project list and active conversation stay visible side by side for effortless multitasking.",
              "**Direct workspace file downloads**: Tap **Download** in the iOS or Android file list or file preview to fetch files up to **10 MB** directly from your computer and open the system share or save sheet—no manual Cloud Drive upload needed.",
              "**One-tap table copy & swipe-friendly wide tables**: Wide tables in conversations and Markdown previews scroll smoothly sideways and offer a one-tap **Copy** button. Swiping back toward the first column yields cleanly to horizontal scrolling so it doesn't accidentally pull open the sidebar drawer.",
              "**Pinch-to-zoom images, New Folder & photo compatibility**: Image previews support smooth **two-finger pinch zoom**; you can create a **New Folder** directly inside the directory picker when starting a chat; and iOS automatically converts photos to a widely compatible format on upload so every agent reads them reliably.",
              "**In-app updates & Help Center**: Mobile apps automatically check for new releases (with direct in-app APK download and install on Android direct builds) and open this Help Center directly from Settings.",
            ],
          },
        ],
      },
    ],
  },

  settings: {
    id: "settings",
    title: "Settings",
    description:
      "Agents Anywhere groups settings into four clear scopes—This App, Account & Cloud, Device Settings, and Agent Settings—so options never collide. This chapter maps out each scope and where to open it.",
    keywords: ["settings", "this app", "account", "device settings", "agent settings", "sleep", "hidden"],
    actions: [{ href: "/help/proxies", label: "Network Proxies Guide", variant: "outline" }],
    sections: [
      {
        id: "overview-map",
        title: "Where Each Setting Lives",
        keywords: ["scope", "where to find", "sync", "overview"],
        blocks: [
          {
            type: "prose",
            text: "Every setting lives in the exact scope it affects so switches never silently override each other. Use this table to pick the right entry point:",
          },
          {
            type: "table",
            head: ["Scope", "Where to Open", "What It Affects", "Syncs Across Devices?"],
            rows: [
              [
                "**This App**",
                "Bottom-left menu › **Settings (⌘,)** › This App",
                "Only this Desktop app or browser window",
                "No (always available offline)",
              ],
              [
                "**Account & Cloud**",
                "Bottom-left menu › **Settings (⌘,)** › Account & Cloud",
                "Your signed-in account across all clients",
                "Yes (shown when signed in)",
              ],
              [
                "**Device Settings**",
                "Open a computer › top-right settings button (or **Open Device Settings** in Desktop's bottom-left menu)",
                "Only that **one** work computer",
                "Stays on that computer; each device is independent",
              ],
              [
                "**Agent Settings**",
                "Open a computer › gear next to a specific agent",
                "Only that **one** agent on that computer",
                "Per-agent on that computer",
              ],
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-global-dark.png",
            srcLight: "/help/img/settings-global-light.png",
            alt: "Settings dialog showing Account & Cloud and This App",
            caption:
              "Bottom-left menu › Settings (⌘,): Account & Cloud appears when signed in; This App is always available offline and online.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "this-app",
        title: "This App (Client-Local)",
        keywords: ["theme", "language", "startup", "notifications", "detail", "queue", "steer", "developer", "about", "software updates", "unofficial server", "update source"],
        blocks: [
          {
            type: "prose",
            text: "The **This App** group in **Settings (⌘,)** is always available both offline and online and only affects this client:",
          },
          {
            type: "bullets",
            items: [
              "**General**: Dark/Light/System theme, display language, Desktop launch at login and background tray behavior, sidebar and window translucency, moving newly active chats to the top on send, **Show feature tips** on the New Conversation screen (plus **Restore hidden tips**), Service Network Proxy, default step detail levels for the main conversation and side panel subagents (Minimal / Compact / Standard / Detailed; side panel subagents default to Detailed), and what `Enter` does while an agent is running (**Queue** or **Steer**).",
              "**Notifications**: Local system/browser delivery toggles, **Only when in background** (the currently open conversation always stays quiet), and an independent offline Web Push switch. Category rules—approvals, **Agent questions** (silent by default), completions, errors, sound, and opt-in **Shared & collaborator alerts**—sync across devices when signed in while still working locally offline or over LAN (manual stops stay silent).",
              "**Advanced**: Header blur, sidebar drag-to-reorder, replay welcome tour, trusted device fingerprints stored in this client, cache cleanup, and Desktop factory reset.",
              "**Developer**: Local connection service status, data directory path, experimental toggles including the built-in **Orches Assistant** (with optional homepage switch), and connection diagnostics.",
              "**About & software updates**: App version, Desktop update checks, release notes, and open-source notices. When connected to the official cloud, Desktop trusts only the built-in official update channel; when connected to a self-hosted server that provides a custom update source, **Download updates automatically** stays off by default until you explicitly confirm trusting that server, and update dialogs clearly label the source origin.",
            ],
          },
        ],
      },
      {
        id: "account-and-cloud",
        title: "Account & Cloud (Synced)",
        keywords: ["account", "model gateway", "model credentials", "cloud services", "drive", "orches", "authorized apps", "sync pin"],
        blocks: [
          {
            type: "prose",
            text: "Shown at the top of **Settings (⌘,)** whenever you are signed in:",
          },
          {
            type: "bullets",
            items: [
              "**Account**: Profile details, role, plan allowances (devices, Cloud Drive space, retention days, max file size), mobile QR sign-in, and sign-out.",
              "**Model Gateway**: Save Tokens Anywhere (with live balance & top-up) and custom model providers in one place, and apply them to agents on your online computers in one click; see [Model Gateway](/help/credentials).",
              "**Cloud Services**: Cloud Drive storage summary and Port Previews status (when enabled by your server).",
              "**Orches**: Toggle the Orches sidebar entry, install or update the local `anywhere-cli` / `orches` commands and Agent Skills on Desktop, and mount external MCP tool servers. (The experimental built-in Orches Assistant toggle lives under **Settings › This App › Developer**.)",
              "**Authorized Apps**: Review and revoke external apps or tools authorized to access your devices.",
              "**Sync Encryption (PIN)**: Optional passphrase that locks your cloud-synced Model Gateway providers and Orches history.",
            ],
          },
        ],
      },
      {
        id: "device-settings",
        title: "Device Settings (Per Computer)",
        keywords: ["device name", "color", "idle sleep", "sort", "local direct", "lan", "remote", "encryption", "external control", "sharing", "hidden"],
        blocks: [
          {
            type: "prose",
            text: "Select a computer in the sidebar and click the top-right settings button (or click **Open Device Settings** in Desktop's bottom-left menu):",
          },
          {
            type: "bullets",
            items: [
              "**General**: Computer name, sidebar color swatch, idle sleep timeout, sidebar project sort order (Recent or Manual), default folder for temporary chats, Terminal Proxy, **Remote App Updates**, hardware summary, and sign-out / unbind.",
              "**Local Direct**: Allow incoming connections over the same Wi-Fi or Tailscale network, show one-time pairing QR codes, manage paired local devices, choose which added Local Direct devices can be accessed remotely via this host, and adjust advanced port or network interface options; see [Local Direct (LAN Mode)](/help/local-direct).",
              "**Remote & Encryption**: Turn remote access on or off, switch between **Standard Protection** and **End-to-End Encryption**, approve pending pairings, remove Approved Devices, and view the security fingerprint.",
              "**External Control**: Separate toggles for **Local External Tools** and **Cloud External Tools** (Orches & MCP).",
              "**Sharing**: Master sharing toggle, time-limited invite links, live collaborator presence, and collaborator management.",
              "**Hidden**: View and restore any projects or conversations you hid on this computer.",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-device-dark.png",
            srcLight: "/help/img/settings-device-light.png",
            alt: "Device Settings dialog showing General, Local Direct, Remote & Encryption, External Control, Sharing, and Hidden tabs",
            caption:
              "Device Settings: configure general preferences, Local Direct, protection level, external control, sharing, and hidden items per computer.",
            aspect: "dialog",
          },
          {
            type: "callout",
            title: "Triggering Desktop app updates remotely",
            text: "For any online Desktop computer, open its **Device Settings › General › Remote App Updates** from your phone, browser, or another laptop to check for updates and start a background download. Watch live download progress or click **Cancel Download** anytime; once ready, click **Restart to Latest** to silently restart and upgrade (the computer briefly goes offline and reconnects automatically; non-auto-installing builds note that the package was downloaded for manual installation).",
          },
        ],
      },
      {
        id: "agent-settings",
        title: "Agent Settings (Per Agent)",
        keywords: ["agent", "restart", "sign in", "scratch dir", "models", "launch", "env"],
        blocks: [
          {
            type: "prose",
            text: "On a computer's device page, click the settings icon beside any agent to configure that agent alone:",
          },
          {
            type: "bullets",
            items: [
              "**General**: Enable or disable the agent, inspect live process status and restart it, check its version and run **Check for updates / Update now**, sign in or out of the agent's own account, configure an Agent-only Network Proxy, manage scratch folders, and adjust agent-specific options like automatic titles (Codex) or conversation storage (Antigravity).",
              "**Models & plans (or Model providers)**: View official subscription quotas and switch cleanly between **Official Sign-In** and **Model Gateway**, filter models by vendor, or restore the original setup anytime.",
              "**Launch**: Override the executable path, customize startup arguments, and add environment variables that stay hidden after saving.",
            ],
          },
          {
            type: "callout",
            title: "Looking to configure network proxies?",
            text: "Because the app service, interactive terminals, and individual agents each keep their own isolated proxy settings, see the dedicated Network Proxies chapter next.",
          },
        ],
      },
    ],
  },

  proxies: {
    id: "proxies",
    title: "Network Proxies",
    description:
      "If sign-in stalls, terminal commands time out, or one specific coding agent can't reach its model while a VPN or local proxy is active, the proxy scope usually doesn't match. This chapter explains the three isolated proxy settings, what each mode does, and how to troubleshoot common setups.",
    keywords: ["proxy", "network proxy", "vpn", "direct", "system proxy", "custom proxy", "terminal proxy", "agent proxy", "no proxy"],
    sections: [
      {
        id: "why-isolated",
        title: "Three Isolated Proxy Controls",
        keywords: ["isolated", "service proxy", "terminal proxy", "agent proxy"],
        blocks: [
          {
            type: "prose",
            text: "Developers often need different routing for different traffic—for example, connecting the app directly to a local or regional server while routing only one agent or terminal through a proxy. Agents Anywhere keeps three separate proxy scopes that never interfere with each other:",
          },
          {
            type: "table",
            head: ["Proxy Control", "Where to Configure", "What Uses It", "What It Never Touches"],
            rows: [
              [
                "**Service Proxy**",
                "Settings (⌘,) › **This App › General › Network Proxy**",
                "Desktop sign-in, cloud tunnel connection, Cloud Drive transfers, app updates, and agent installer downloads",
                "Running coding agents or interactive terminals",
              ],
              [
                "**Terminal Proxy**",
                "Device Settings › **General › Terminal Proxy**",
                "Newly opened interactive terminals and one-shot commands on this computer (`git`, `npm`, `uv`, `curl`, etc.)",
                "Agents Anywhere service or coding agents",
              ],
              [
                "**Agent Proxy**",
                "Device page › Agent Settings › **General › Network Proxy**",
                "Outbound model requests, subscription usage checks, and tool traffic for that one agent only",
                "Other agents, app sign-in, or interactive terminals",
              ],
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-agent-dark.png",
            srcLight: "/help/img/settings-agent-light.png",
            alt: "Per-agent Network Proxy controls inside Agent Settings",
            caption:
              "Each agent has its own Network Proxy selector under General—completely independent of the app's service proxy.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "proxy-modes",
        title: "Proxy Modes Explained",
        keywords: ["system", "custom", "direct", "default", "socks5", "http", "bypass"],
        blocks: [
          {
            type: "table",
            head: ["Mode", "What It Does", "When to Pick It"],
            rows: [
              [
                "**System**",
                "Follows the operating system's active proxy configuration automatically",
                "Your OS proxy or split-tunnel rules already route traffic the way you want",
              ],
              [
                "**Custom**",
                "Uses a proxy URL you specify (`http://`, `https://`, `socks5://`, `socks5h://`) plus an optional `No Proxy` bypass list",
                "You want only a specific agent or terminal to use a local proxy port (e.g. `http://127.0.0.1:7890`)",
              ],
              [
                "**Direct (Off)**",
                "Connects directly and strips inherited `HTTP_PROXY` / `HTTPS_PROXY` variables",
                "The app or a local/regional model endpoint should never go through a proxy",
              ],
              [
                "**Keep Default (Terminal only)**",
                "Doesn't inject proxy variables and lets your shell profile (`.zshrc`, `.bashrc`) stay in charge",
                "You already manage proxy environment variables in your own shell scripts",
              ],
            ],
          },
          {
            type: "callout",
            title: "When do proxy changes take effect?",
            text: "**Service Proxy** applies immediately. **Terminal Proxy** applies to newly opened terminals. After changing an **Agent Proxy**, click **Restart** in that agent's General tab so the running process picks up the new setting.",
          },
        ],
      },
      {
        id: "proxy-recipes",
        title: "Common Proxy Setups",
        keywords: ["vpn", "direct", "regional", "troubleshooting"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**App sign-in or cloud connection stalls while your browser works**: Open **Settings (⌘,) › This App › General › Network Proxy** and try switching to **Direct** or checking your custom proxy port.",
              "**Claude Code or Codex can't reach models or subscription usage**: Open only that agent's **Agent Settings › General › Network Proxy**, choose **System** or enter a working **Custom** URL, save, and click **Restart**.",
              "**Mixing direct and proxied agents on one computer**: Give the proxied agent a **Custom** proxy while leaving local or direct agents on **Direct**—they never clash.",
              "**`git pull` or `npm install` times out in terminals**: Set **Device Settings › General › Terminal Proxy** to **System** or **Custom**, then open a fresh terminal tab.",
            ],
          },
        ],
      },
    ],
  },

  "local-direct": {
    id: "local-direct",
    title: "Local Direct (LAN Mode)",
    description:
      "Connect your phone, tablet, or another laptop straight to a work computer on the same Wi-Fi, office network, or Tailscale virtual network—even without signing in to a cloud account. This chapter covers enabling it, QR vs. security-code pairing, 1-hop relay, and boundaries.",
    keywords: [
      "local direct",
      "lan",
      "offline",
      "no sign-in",
      "wifi",
      "tailscale",
      "virtual lan",
      "qr pairing",
      "nearby discovery",
      "security code",
      "relay",
      "use on local network",
    ],
    actions: [{ href: "/help/security", label: "Security & pairing guide", variant: "outline" }],
    sections: [
      {
        id: "what-is-local-direct",
        title: "When to Use Local Direct",
        keywords: ["offline", "lan", "wifi", "tailscale", "e2ee"],
        blocks: [
          {
            type: "prose",
            text: "When your devices share a home Wi-Fi, office network, or virtual private network (such as Tailscale or ZeroTier), turn on **Local Direct** to connect your phone, tablet, or second computer directly—**even completely offline without a cloud account**.",
          },
          {
            type: "bullets",
            items: [
              "**Works completely offline**: As long as both devices are on the same network (such as the same Wi-Fi or Tailscale network), traffic flows directly peer-to-peer without passing through any cloud server.",
              "**End-to-end encrypted by default**: Every Local Direct connection enforces end-to-end encryption. First-time access requires QR pairing or an 8-character security code check; unapproved clients cannot connect.",
              "**Works alongside a cloud account too**: Desktop can stay signed in to your cloud account while hosting Local Direct connections—or act as a relay host so your other devices can safely reach local-only workstations on the same LAN.",
            ],
          },
        ],
      },
      {
        id: "enable-on-computer",
        title: "Turn On Local Direct on Your Computer",
        keywords: ["enable", "qr code", "offline", "bottom-left", "port", "interfaces", "custom endpoint"],
        blocks: [
          {
            type: "steps",
            items: [
              {
                title: "Open “Device Settings › Local Direct”",
                body: "Open **Device Settings › Local Direct** for this computer. When Desktop is offline, you can also click the **QR code button** in the bottom-left sidebar footer to jump straight there.",
              },
              {
                title: "Turn on “Allow local network connections”",
                body: "This switch starts off by default. Turning it on starts listening on your local network and automatically detects usable LAN and virtual-LAN addresses.",
              },
              {
                title: "Show a pairing QR code or adjust advanced network options",
                body: "When ready to pair a phone or laptop, click **Scan to Pair** to mint a one-time QR code valid for 5 minutes (with a copyable pairing link). Need a custom port (default `17420`), same-Wi-Fi nearby discovery, specific network interfaces, or a custom Tailscale / port-mapped address? Expand **Advanced Network Settings** at the bottom.",
              },
            ],
          },
        ],
      },
      {
        id: "two-pairing-ways",
        title: "Two Ways to Pair: QR Scan vs. Nearby Discovery / Address",
        keywords: ["qr code", "nearby discovery", "manual address", "8-character security code", "pairing"],
        blocks: [
          {
            type: "table",
            head: ["Method", "How It Works", "8-Character Code Check Needed?"],
            rows: [
              [
                "**Scan QR Code (Recommended)**",
                "Click **Scan to Pair** on the host computer and scan the code on your phone (or paste the one-time pairing link into **Add Local Direct Device** on another computer)",
                "No (the one-time QR code establishes trust directly in one step)",
              ],
              [
                "**Nearby Discovery / Manual Address**",
                "Pick the computer from the same-Wi-Fi nearby list, or type its `IP:port` / Tailscale address",
                "Yes—verify the 8-character security code on both screens and click **Codes Match, Allow** on the host computer",
              ],
            ],
          },
          {
            type: "callout",
            title: "Managing paired local devices & instant revocation",
            text: "Paired clients appear under **Device Settings › Local Direct › Paired Local Devices** and reconnect automatically without re-verifying. Click **Remove Device** anytime to revoke a lost or unused client immediately.",
          },
        ],
      },
      {
        id: "one-hop-relay",
        title: "Adding Local Direct Devices & Relay Access",
        keywords: ["add local direct device", "relay", "allow remote access", "anti-detour", "wifi icon"],
        blocks: [
          {
            type: "prose",
            text: "Click **`+` › Add Local Direct Device** in the Desktop sidebar to add other computers on your LAN or virtual network (such as an internal GPU workstation without internet access). They appear in your sidebar with a colored **Wi-Fi icon**.",
          },
          {
            type: "bullets",
            items: [
              "**Per-device remote access switches**: Under the host's **Device Settings › Local Direct › Allow remote access to Local Direct devices**, each added machine has its own switch (on by default). When on, your phone, browser, or other computers can control that LAN workstation via this host—whether connected through your cloud account or Local Direct.",
              "**Strictly limited to one hop**: Relaying never chains across multiple hops. If a relayed computer has its own Local Direct peers, those are not re-exposed downstream.",
              "**Automatic detour prevention**: If a computer is already online under your cloud account, Agents Anywhere prevents adding a duplicate LAN route to avoid unnecessary detours.",
              "**Quick link back to the relay host**: Opening **Device Settings** on any relayed device clearly shows which host is relaying it and provides a one-click jump to that host's **Local Direct** settings.",
            ],
          },
        ],
      },
      {
        id: "mobile-offline-lan",
        title: "“Use on Local Network” on iOS & Android",
        keywords: ["phone", "ios", "android", "use on local network", "single host", "disconnect"],
        blocks: [
          {
            type: "prose",
            text: "The iOS and Android apps can work in offline single-host LAN mode without signing in to any cloud account:",
          },
          {
            type: "steps",
            items: [
              {
                title: "Tap “Use on Local Network” on the sign-in screen",
                body: "Make sure your phone and work computer share the same Wi-Fi or Tailscale network, then scan the computer's Local Direct QR code or pair via nearby discovery / address.",
              },
              {
                title: "Automatically inherit relayed LAN devices",
                body: "Offline mobile mode connects to one host computer at a time. Any Local Direct devices that host allows relaying show up automatically—no need to pair each one separately on your phone.",
              },
              {
                title: "Manage settings or disconnect anytime",
                body: "Once connected, mobile **Settings** shows the connected computer name with **Device Settings** and **Disconnect** buttons. To sign in to a cloud account or switch to a different host computer, tap **Disconnect** to return to the sign-in screen.",
              },
            ],
          },
        ],
      },
      {
        id: "faq",
        title: "Frequently Asked Questions",
        keywords: ["faq", "tailscale", "port previews", "cloud drive", "collaborators"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "Do both devices have to be on the exact same Wi-Fi?",
                answer:
                  "Any mutually reachable private network works—whether the same home or office Wi-Fi / wired LAN, or the same virtual private network such as Tailscale or ZeroTier. When connecting across the public internet without a virtual LAN, sign in to a cloud account instead.",
                defaultOpen: true,
              },
              {
                question: "What features are unavailable in Local Direct compared to a cloud account?",
                answer:
                  "Local Direct focuses on conversations, agent management, workspace files, and interactive terminals without a cloud server—so cloud account sync, Cloud Drive storage, public Port Previews, and Device Sharing are not included. For privacy isolation, your Local Direct devices are **never** visible to shared collaborators.",
              },
              {
                question: "How do I revoke a phone or laptop that was previously paired over LAN?",
                answer:
                  "Open **Device Settings › Local Direct › Paired Local Devices** on the work computer and click **Remove Device** beside that client to cut off access immediately.",
              },
            ],
          },
        ],
      },
    ],
  },

  security: {
    id: "security",
    title: "Security, Encryption & Pairing",
    description:
      "This chapter explains what Standard Protection and End-to-End Encryption each protect against, how 8-character security code pairing works, and how Sync Encryption (PIN) differs from device encryption so you can choose the right setup.",
    keywords: ["security", "encryption", "e2ee", "standard protection", "security code", "pairing", "verified app", "web browser", "pin"],
    actions: [{ href: "/help/security/boundary", label: "Who Can See Your Data", variant: "outline" }],
    sections: [
      {
        id: "protection-levels",
        title: "Standard Protection vs. End-to-End Encryption",
        keywords: ["standard", "e2ee", "compare", "trade-offs"],
        blocks: [
          {
            type: "prose",
            text: "Each work computer chooses its own protection level, and you can switch anytime under **Device Settings › Remote & Encryption**. With either choice, the cloud never stores your conversation contents or code files; the only difference is how much basic information the cloud temporarily keeps, as shown below.",
          },
          {
            type: "table",
            head: ["", "Standard Protection", "End-to-End Encryption"],
            rows: [
              [
                "Encryption model",
                "**Transport-layer encryption**—the server relays traffic without storing conversation contents or code files, and temporarily keeps basic info like session titles",
                "**End-to-end encryption**—even if the server is compromised, it cannot read your session titles, folder names, or contents",
              ],
              [
                "Best for",
                "Instant access across devices, notification previews, and cross-device orchestration",
                "Preventing even a hostile server from obtaining conversation titles, folder names, or contents",
              ],
              [
                "Benefits",
                "Sign in on any device and start right away; unified lists, rich notifications, and cloud Orches support",
                "Only clients you approve with an 8-character security code can connect; revoke any device anytime",
              ],
              [
                "Trade-offs",
                "Connections relay through the server, which temporarily keeps basic details like device names, session titles, and to-do progress; requires trusting the server",
                "Each new phone, browser, or laptop must complete one-time pairing; notifications omit previews and cloud external tools stay off",
              ],
            ],
          },
          {
            type: "callout",
            title: "What our official cloud service keeps — and what it doesn't",
            text: "When you use our official cloud service, your conversation contents, repositories, and local files stay on your own devices. Under Standard Protection, the cloud temporarily keeps session titles, device names, agent names, and to-do progress. Under End-to-End Encryption, none of that is kept.",
          },
          {
            type: "figure",
            srcDark: "/help/img/security-encryption-dark.png",
            srcLight: "/help/img/security-encryption-light.png",
            alt: "Device Settings Remote & Encryption view showing Standard Protection and End-to-End Encryption",
            caption:
              "Device Settings › Remote & Encryption: choose a protection level per computer and manage Approved Devices.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "pairing",
        title: "8-Character Security Code Pairing",
        keywords: ["pairing", "security code", "approved devices", "green lock", "grey lock", "verified app"],
        blocks: [
          {
            type: "prose",
            text: "When a computer uses **End-to-End Encryption**, every new client completes a one-time pairing before connecting:",
          },
          {
            type: "steps",
            items: [
              {
                title: "Request pairing from your new client",
                body: "Click the locked computer on your phone, browser, or second laptop and start pairing.",
              },
              {
                title: "Compare the 8-character security code",
                body: "Your work computer shows a confirmation prompt (also visible in **Device Settings › Remote & Encryption**). Verify that the 8 characters shown on both screens match exactly.",
              },
              {
                title: "Approve the connection",
                body: "Click **Codes Match, Allow**. That client is added to **Approved Devices** and reconnects automatically from then on. If a device is lost, click **Remove Device** to disconnect it immediately.",
              },
            ],
          },
          {
            type: "callout",
            title: "Verified App vs. Web Browser",
            text: "In Approved Devices and the lock badge, **Verified App** (green lock) marks signed native clients (Desktop, iOS, Android) whose code runs locally, whereas **Web Browser** (grey lock) loads code from the web server each session. For your most sensitive machines, prefer Verified Apps.",
          },
        ],
      },
      {
        id: "sync-pin",
        title: "Sync Encryption (PIN) vs. Device Encryption",
        keywords: ["pin", "passphrase", "sync encryption", "forgot passphrase"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere has two independent encryption controls that protect different data:",
          },
          {
            type: "table",
            head: ["Control", "Location", "What It Protects", "How You Unlock It"],
            rows: [
              [
                "**Device End-to-End Encryption**",
                "Computer's **Device Settings › Remote & Encryption**",
                "Live conversations, files, and terminals between clients and that computer",
                "One-time 8-character security code pairing per client",
              ],
              [
                "**Sync Encryption (PIN)**",
                "Settings (⌘,) › **Account & Cloud › Sync Encryption (PIN)**",
                "Cloud-synced Model Gateway keys and Orches history / workspace files",
                "Your personal sync passphrase or PIN",
              ],
            ],
          },
          {
            type: "callout",
            tone: "caution",
            title: "Keep your sync passphrase safe",
            text: "When Sync Encryption (PIN) is on, not even the server can read your encrypted sync data. If you forget your passphrase, we can't recover it for you—resetting permanently erases encrypted cloud sync data while leaving local files and already-configured device agents untouched.",
          },
        ],
      },
      {
        id: "external-control",
        title: "External Tool Control Boundaries",
        keywords: ["external control", "mcp", "orches", "local", "cloud"],
        blocks: [
          {
            type: "prose",
            text: "Under **Device Settings › External Control**, automation access is split into two clear switches:",
          },
          {
            type: "bullets",
            items: [
              "**Allow local external tools**: Lets Orches CLI and MCP-compatible tools running on this same computer delegate tasks and read/write files locally. Works even offline or when End-to-End Encryption is on.",
              "**Allow cloud external tools**: Lets authorized cloud apps and cross-device Orches reach this computer remotely. Only available on Standard Protection devices with remote access turned on; encrypted computers never open cloud control.",
            ],
          },
          {
            type: "disclosure",
            summary: "Technical security details (for security reviewers & engineers)",
            paragraphs: [
              "Device End-to-End Encryption tunnels are established using a Noise_IK_25519_AESGCM_SHA256 handshake over X25519 with AES-256-GCM authenticated encryption and SHA-256. The relay server only forwards opaque ciphertext and never holds session keys or indexes session titles and directory metadata.",
              "New client pairing uses a commit-reveal 8-character Crockford Base32 security code bound to both peers' static identity keys to defend against man-in-the-middle substitution. Once approved, clients pin the device's public key; if a pinned encrypted device later advertises Standard Protection, the client halts connection and displays a downgrade warning.",
              "Sync Encryption (PIN) derives keys locally from your passphrase and encrypts cloud sync payloads with authenticated encryption (AEAD) before upload, so the server stores only ciphertext and salt parameters.",
            ],
          },
        ],
      },
    ],
  },

  "security-boundary": {
    id: "security-boundary",
    title: "Who Can See Your Data",
    description:
      "A plain-language map of your data boundaries: what Agents Anywhere protects, who else sees parts of your traffic or files, and what stays in your own hands.",
    keywords: [
      "who can see",
      "data boundary",
      "security boundary",
      "privacy",
      "e2ee",
      "standard protection",
      "model provider",
      "push",
      "live activity",
      "web browser",
      "grey lock",
      "green lock",
      "collaborators",
      "external link",
      "unofficial server",
      "update source",
    ],
    actions: [{ href: "/help/security", label: "Security & pairing guide", variant: "outline" }],
    sections: [
      {
        id: "what-we-protect",
        title: "What We Protect",
        keywords: ["protection scope", "e2ee", "standard protection", "sync encryption", "access boundaries", "external link", "update source", "unofficial server"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere connects your own computers and clients rather than hosting your repositories in the cloud. Layered protections narrow what is exposed while you work across devices:",
          },
          {
            type: "bullets",
            items: [
              "**Conversations and code stay local**: Under both Standard Protection and End-to-End Encryption, your conversation contents, repositories, and local files remain on your own work computers and are never stored in the cloud.",
              "**Transport and end-to-end encryption**: Standard Protection encrypts every connection in transit; turning on **End-to-End Encryption** restricts access to devices you approve with an 8-character security code, so the server never obtains session titles, folder names, contents, or files; and **Local Direct** peer-to-peer connections on your local network also enforce end-to-end encryption without passing through any cloud server.",
              "**Optional Sync Encryption (PIN)**: If you sync Model Gateway profiles or Orches history across devices, you can set a passphrase under **Settings › Account & Cloud › Sync Encryption (PIN)** so not even the server can read the encrypted cloud copy.",
              "**Desktop external sign-in confirmation & update source trust**: External links that wake up Desktop to sign in always stop on a local confirmation screen showing the target account and server address (clearly flagging unofficial servers). When connected to the official cloud, Desktop only trusts the built-in official update channel; on self-hosted servers offering custom updates, background auto-downloads stay off by default until you explicitly trust them.",
              "**Scoped access and instant revocation**: Encrypted computers let you remove any approved device immediately, and device sharing prevents collaborators from changing device settings, viewing logs, or editing your model configs.",
            ],
          },
          {
            type: "callout",
            title: "No single encryption layer covers every hop",
            text: "Agents Anywhere controls the path between your computers, your clients, and our servers. When an agent calls an external model, sends a mobile notification, or shares a machine with a collaborator, each party sees the slice needed to do its job—detailed below.",
          },
        ],
      },
      {
        id: "who-else-sees",
        title: "Who Else Can See Your Data",
        keywords: ["third parties", "model providers", "cloud server", "push notifications", "web browser", "collaborators", "local machine"],
        blocks: [
          {
            type: "prose",
            text: "In everyday use, these other services, devices, or people may see specific parts of your data:",
          },
          {
            type: "table",
            head: ["Who", "What They Can See", "What You Can Do"],
            rows: [
              [
                "**Model providers & relays** (such as Anthropic, OpenAI, Google, DeepSeek, Tokens Anywhere, or custom gateways)",
                "Prompts sent by your agents along with code snippets and context read by tools. These requests go directly from your work computer's agent to the model provider—outside the Agents Anywhere control plane and outside device End-to-End Encryption.",
                "Pick providers that match your privacy or compliance requirements, and choose each agent's endpoint under **Settings › Account & Cloud › Model Gateway** or per-agent settings.",
              ],
              [
                "**Agents Anywhere server** (our official cloud service or your self-hosted server)",
                "Account details and device online status. Under **Standard Protection**, it relays traffic and temporarily keeps session titles, device names, agent names, and to-do progress; under **End-to-End Encryption**, it never obtains session titles, folder names, or contents and sees only online status and encrypted traffic. Without Sync Encryption (PIN), it can also read Model Gateway profiles, Orches records, and Cloud Drive files you choose to sync or upload.",
                "Switch sensitive machines to **End-to-End Encryption** under **Device Settings › Remote & Encryption**, turn on **Settings › Account & Cloud › Sync Encryption (PIN)** for synced data, or self-host the server.",
              ],
              [
                "**Mobile push delivery services** (Apple push and vendor push channels)",
                "The title and preview carried in a mobile alert. Under **Standard Protection**, alerts and multi-session Live Activities include device names, session titles, agent names, or to-do progress; under **End-to-End Encryption** (including approvals, agent questions, and Push-to-Start), alerts contain only generic text with no titles, question details, or to-do counts, and iPhone Live Activities simply display “Encrypted” and open the device view.",
                "Turn on **End-to-End Encryption** on sensitive computers so alerts and Live Activities automatically hide details, or disable push notifications under **Settings › Notifications**.",
              ],
              [
                "**Web app host server** (only when using a browser)",
                "A browser downloads fresh frontend code on every visit. If the web host were ever compromised and served malicious scripts, those scripts could inspect what you view in the browser even when End-to-End Encryption is enabled.",
                "The top lock badge shows a **grey lock** for **Web Browser** sessions and a **green lock** for signed **Verified Apps** (Desktop, iOS, Android). Use native apps for your most sensitive computers.",
              ],
              [
                "**Collaborators & external tools you authorize** (device sharing, Orches CLI, and MCP tools)",
                "Collaborators invited through device sharing can access projects, conversations, workspace files, and terminals on that machine; authorized external tools can read or act within their granted scopes.",
                "Remove collaborators or turn off sharing anytime under **Device Settings › Sharing**, manage local vs. cloud automation under **Device Settings › External Control** (cloud control stays off on encrypted machines), and revoke grants under **Settings › Authorized Apps**.",
              ],
              [
                "**Local Direct relay computer** (only when you enable “Allow remote access to Local Direct devices”)",
                "That relay host—owned and controlled by you—forwards conversations, files, and terminal traffic for the specific local-network peers you enable (strictly one hop, and never exposed to collaborators).",
                "Toggle remote access off per device or remove paired clients anytime under the host's **Device Settings › Local Direct**.",
              ],
              [
                "**Your work computer & operating system**",
                "Repositories, local configs, agent history, and logs live on your computer's disk, accessible to anyone with your OS login or administrator privileges on that machine.",
                "Protect your computer with a strong OS password and full-disk encryption (such as FileVault or BitLocker), and avoid staying signed in on shared machines.",
              ],
            ],
          },
        ],
      },
      {
        id: "what-you-do",
        title: "What Stays in Your Hands",
        keywords: ["user responsibility", "verify security code", "downgrade warning", "passphrase", "remove devices", "approvals"],
        blocks: [
          {
            type: "prose",
            text: "Strong encryption protects against network eavesdropping and server inspection, but a few critical checks always depend on you:",
          },
          {
            type: "bullets",
            items: [
              "**Verify the 8-character security code in person**: When pairing a new client with an encrypted computer, visually confirm all 8 characters match on both screens before approving.",
              "**Treat downgrade warnings seriously**: If a previously encrypted computer shows a yellow “Connection paused” warning saying it switched to Standard Protection, inspect **Device Settings › Remote & Encryption** on that machine before resuming.",
              "**Safeguard your sync passphrase and account sign-in**: We can't recover a forgotten **Sync Encryption (PIN)** passphrase. Use a strong password and protect your sign-in email or single sign-on account.",
              "**Clean up old devices, collaborators, and external grants**: After replacing a phone, using a temporary browser, or wrapping up a shared project, remove old entries under **Device Settings › Remote & Encryption**, **Device Settings › Sharing**, and **Settings › Authorized Apps**.",
              "**Review high-impact approvals and public Drive links**: Check destructive commands before approving them, and only create public Cloud Drive download links for files you're comfortable sharing—then revoke links once no longer needed.",
              "**Verify external sign-in links and custom update sources**: When an external link opens Desktop to sign in, check the target account and server address before continuing. On self-hosted servers, enable automatic downloads or install custom updates only if you trust the server operator.",
            ],
          },
        ],
      },
      {
        id: "faq",
        title: "Frequently Asked Questions",
        keywords: ["faq", "e2ee", "standard protection", "grey lock", "web browser"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "What does End-to-End Encryption protect against—and what doesn't it?",
                answer:
                  "**What it protects against**: Even if the cloud server is compromised or inspected, it never obtains your session titles, folder names, conversation contents, files, or terminal output; unapproved clients cannot connect without 8-character code verification; and an unexpected downgrade to Standard Protection pauses the connection with a warning. **What it does not protect against**: malware or unauthorized OS access on your work computer itself, approving an untrusted pairing request, a tampered web page in a browser, or prompts and code sent directly by your local agent to external model providers.",
                defaultOpen: true,
              },
              {
                question: "Under Standard Protection, what exactly does the cloud keep?",
                answer:
                  "The cloud **never stores** your conversation contents or code files. To power cross-device lists, push notifications, and Live Activities, Standard Protection **temporarily keeps** session titles, device names, agent names, and to-do progress. Separately, Model Gateway profiles, Orches records, and Cloud Drive files you explicitly sync or upload are stored according to your settings (and Model Gateway / Orches sync can be locked with **Sync Encryption (PIN)**). If you don't want the server to hold even titles or progress, switch that computer to **End-to-End Encryption**.",
              },
              {
                question: "Why does the web app show a grey lock instead of a green lock?",
                answer:
                  "Desktop, iOS, and Android are signed **Verified Apps** (green lock) installed locally, so the server cannot silently replace the client each time you open it. **Web Browser** sessions (grey lock) load fresh frontend scripts from the web server on every visit—so even with End-to-End Encryption turned on, you still rely on the web host serving unmodified code. For your most sensitive computers, prefer a green-lock native app.",
              },
            ],
          },
          {
            type: "disclosure",
            summary: "Technical security details (for security reviewers & engineers)",
            paragraphs: [
              "These boundaries are enforced by device End-to-End Encryption tunnels (Noise_IK_25519_AESGCM_SHA256: X25519 / AES-256-GCM / SHA-256), 8-character commit-reveal pairing with public key pinning, and client-derived AEAD envelopes for Sync Encryption (PIN).",
              "For the full protocol breakdown, man-in-the-middle defenses, and downgrade protection details, see [Security, Encryption & Pairing › Technical Security Details](/help/security#external-control).",
            ],
          },
        ],
      },
    ],
  },

  agents: {
    id: "agents",
    title: "Agents & Updates",
    description:
      "This chapter explains how Agents Anywhere discovers, checks, and updates 19 built-in coding agents on your computers, compares the two ways to configure models (Official Sign-In and Model Gateway), and covers subscription usage and process restarts.",
    keywords: ["agents", "claude", "codex", "workbuddy", "deepseek harness", "antigravity", "opencode", "pi", "oh my pi", "omp", "kilo code", "goose", "qoder", "codebuddy", "updates", "version check", "models", "model gateway", "credentials", "usage"],
    actions: [{ href: "/help/credentials", label: "Model Gateway guide", variant: "outline" }],
    sections: [
      {
        id: "supported-agents",
        title: "Supported Agents & Auto-Discovery",
        keywords: ["workbuddy", "claude code", "codex", "dsh", "antigravity", "opencode", "cursor", "pi", "oh my pi", "custom"],
        blocks: [
          {
            type: "prose",
            text: "Agents Anywhere automatically detects coding agents installed on each work computer—no manual config files required. **19 built-in agents** are supported out of the box, including **5 native integrations** (Claude Code, Codex, DeepSeek Harness, WorkBuddy, and Pi) alongside **14 built-in catalog agents** (including Antigravity, Oh My Pi, OpenCode, Cursor, and more):",
          },
          {
            type: "figure",
            srcDark: "/help/img/device-agents-dark.png",
            srcLight: "/help/img/device-agents-light.png",
            alt: "Device overview page showing ready and installable built-in coding agents",
            caption:
              "The Device overview automatically lists ready agents on your computer alongside catalog agents you can install in one click.",
          },
          {
            type: "cards",
            items: [
              {
                href: "/help/agents/claude",
                title: "Claude Code",
                body: "One-click install, Plan review, thinking effort, subscription quotas, and terminal history sync.",
                agentIds: ["claude"],
              },
              {
                href: "/help/agents/codex",
                title: "Codex",
                body: "One-click install, reasoning effort, live steering, and ChatGPT subscription usage.",
                agentIds: ["codex"],
              },
              {
                href: "/help/agents/antigravity",
                title: "Antigravity",
                body: "Install, sign in, switch models, and share conversation storage with Antigravity Desktop.",
                agentIds: ["antigravity"],
              },
              {
                href: "/help/agents/dsh",
                title: "DeepSeek Harness",
                body: "Supports DSH Next (bundled plugin) and official DSH Desktop (manual npm install).",
                agentIds: ["dsh"],
              },
              {
                href: "/help/agents/workbuddy",
                title: "WorkBuddy",
                body: "Connect WorkBuddy Desktop and manage its conversations and models just like any other agent.",
                agentIds: ["workbuddy"],
              },
              {
                href: "/help/agents/more",
                title: "More agents (ACP & AAP)",
                body: "Other built-in catalog agents (OpenCode, Cursor, Oh My Pi, Pi, Kilo Code, Goose, Qoder, CodeBuddy, Qwen, Kimi, Copilot) plus custom ACP and native AAP setup.",
              },
            ],
          },
          {
            type: "agentList",
            items: [
              {
                id: "opencode",
                name: "OpenCode",
                summary: "One-click install with flexible multi-format provider switching across hosted and open models.",
              },
              {
                id: "cursor",
                name: "Cursor CLI",
                summary: "Auto-detects `cursor-agent` with guided installation and account sign-in.",
              },
              {
                id: "pi",
                name: "Pi",
                summary:
                  "Native integration for local `pi` with permission approvals, Plan mode, conversation branching, and multi-provider models.",
              },
              {
                id: "omp",
                name: "Oh My Pi",
                summary: "Auto-detects `omp` with official installer scripts, built-in updates, and one-click Model Gateway setup.",
              },
              {
                id: "qwen",
                name: "Qwen Code / Kimi Code / MiniMax Code",
                summary: "Built into the device catalog with one-click script or npm installation and provider switching.",
              },
              {
                id: "kilo",
                name: "Kilo Code / Goose",
                summary: "Included in the built-in catalog with one-click install, action approvals, and Model Gateway support.",
              },
              {
                id: "qoder",
                name: "Qoder",
                summary: "Auto-detects `qodercli` with one-click script or npm installation, account sign-in, and updates.",
              },
              {
                id: "codebuddy",
                name: "CodeBuddy",
                summary: "Auto-detects `codebuddy` and `codebuddy-acp-server` with one-click npm installation, terminal sign-in, and updates.",
              },
              {
                id: "copilot",
                name: "GitHub Copilot / Amp / Auggie / Custom",
                summary: "One-click catalog installation plus support for adding any compatible custom local agent.",
              },
            ],
          },
        ],
      },
      {
        id: "three-model-sources",
        title: "Two Ways to Configure Models",
        keywords: ["official sign-in", "model gateway", "model credentials", "native direct", "providers", "api key", "tokens anywhere", "apply to devices", "anywhere-cli"],
        blocks: [
          {
            type: "prose",
            text: "Each agent can run on its own official subscription, or use keys you save once in **Model Gateway**:",
          },
          {
            type: "table",
            head: ["Method", "Where to Set It Up", "Best For"],
            rows: [
              [
                "**1. Official Sign-In**",
                "Device page › Agent Settings › **General** or **Models & plans**",
                "Using your existing Claude, ChatGPT / Codex, WorkBuddy, or DeepSeek Harness subscription along with live usage windows.",
              ],
              [
                "**2. Model Gateway (Synced)**",
                "Settings (⌘,) › **Account & Cloud › Model Gateway** (or **This App › Model Gateway** offline)",
                "Saving Tokens Anywhere or your own API keys in one place and applying them to compatible agents across computers—keeps working even after you quit.",
              ],
            ],
          },
          {
            type: "callout",
            title: "Keeps working after you quit, with one-click restore",
            text: "Applying a Model Gateway profile saves settings directly into each agent's own configuration, so your agents keep working in external terminals even when Agents Anywhere is closed. Your original setup is backed up before the first switch and can be restored anytime. See [Model Gateway](/help/credentials) for details.",
          },
        ],
      },
      {
        id: "agent-updates",
        title: "Checking & Updating Built-In Agents",
        keywords: ["version check", "check for updates", "update now", "upgrade", "update log", "remote update"],
        blocks: [
          {
            type: "prose",
            text: "For built-in CLI agents (such as Claude Code, Codex, and OpenCode), Agents Anywhere checks for newer versions and lets you upgrade in one click without switching to a terminal:",
          },
          {
            type: "bullets",
            items: [
              "**Automatic checks with device caching**: Opening an online computer's device page checks installed built-in agents for updates (cached on the device for 6 hours to avoid redundant requests) and shows an inline **Update to vX.Y.Z** pill whenever a newer release is available.",
              "**Manual refresh & one-click upgrade**: Under **Agent Settings › General › Version**, click **Check for updates** anytime or click **Update now** to upgrade and cleanly restart the agent.",
              "**Expandable logs on failure**: If an upgrade fails due to network or permission issues, expand **Show update log** right inside the dialog to inspect the output (installer and updater network traffic follows **Settings › This App › General › Network Proxy**).",
              "**Remote Desktop app updates**: To upgrade Agents Anywhere Desktop itself remotely on an online computer, open **Device Settings › General › Remote App Updates** (see [Settings](/help/settings#device-settings)).",
            ],
          },
        ],
      },
      {
        id: "subscription-usage",
        title: "Subscription Usage & Restarting Agents",
        keywords: ["subscription", "quota", "usage", "cache", "refresh", "restart"],
        blocks: [
          {
            type: "prose",
            text: "For agents that expose subscription quota windows (such as Claude Code and Codex), open **Models & plans** (or expand usage in the composer model menu) to view remaining allowance and reset time. Devices cache the latest result to avoid long waits and show how many minutes ago it was fetched beside the refresh button.",
          },
          {
            type: "prose",
            text: "Whenever you change startup arguments, environment variables, or an agent's proxy, click **Restart** under **Agent Settings › General** so the agent reloads cleanly without losing conversation history.",
          },
        ],
      },
    ],
  },

  credentials: {
    id: "credentials",
    title: "Model Gateway",
    description:
      "Save your model keys and endpoints in one place, then apply them to agents across your computers in a single click. This chapter compares Official Sign-In with Model Gateway, walks through adding Tokens Anywhere or a custom provider, and explains how to apply or restore settings anytime.",
    keywords: [
      "model gateway",
      "model credentials",
      "anywhere-cli",
      "tokens anywhere",
      "balance",
      "top up",
      "multi-protocol",
      "openai",
      "responses",
      "anthropic",
      "gemini",
      "api key",
      "model catalog",
      "filter models",
      "display name",
      "reasoning effort",
      "apply to devices",
      "restore original",
    ],
    sections: [
      {
        id: "what-it-does",
        title: "What Model Gateway Does",
        keywords: ["official sign-in", "comparison", "cloud sync", "after quit", "terminal"],
        blocks: [
          {
            type: "prose",
            text: "When you use several coding agents across multiple computers, copying API keys and editing settings on each machine quickly gets tedious. With **Model Gateway**, you save your keys once and apply them to agents on your online computers in a single click—and because settings are saved directly to each agent, those agents keep working in your terminal even after you quit Agents Anywhere.",
          },
          {
            type: "table",
            head: ["", "Official Sign-In", "Model Gateway"],
            rows: [
              [
                "Best for",
                "Using your own official plans (Claude, ChatGPT / Codex, WorkBuddy, DeepSeek Harness)",
                "Using Tokens Anywhere or your own API keys and custom providers",
              ],
              [
                "What you get",
                "Uses your existing subscription and shows remaining quota windows",
                "Save once, sync across devices, apply to compatible agents in one click, and filter which models appear",
              ],
              [
                "Good to know",
                "Requires signing in on each new computer for that agent",
                "Applies to the 13 agents that support custom endpoints (including Gemini CLI); account-only tools stay untouched",
              ],
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/settings-credentials-dark.png",
            srcLight: "/help/img/settings-credentials-light.png",
            alt: "Model Gateway settings showing Tokens Anywhere and custom provider cards with Edit and Apply buttons",
            caption:
              "Settings (⌘,) › Account & Cloud › Model Gateway: manage Tokens Anywhere and custom providers in one place—click Edit to adjust settings or Apply to configure your computers.",
            aspect: "dialog",
          },
        ],
      },
      {
        id: "add-provider",
        title: "Add & Edit a Model Provider",
        keywords: ["tokens anywhere", "balance", "top up", "custom configuration", "api key", "fetch models", "display name", "thinking effort"],
        blocks: [
          {
            type: "prose",
            text: "Open **Settings (⌘,) › Account & Cloud › Model Gateway** (or **Settings › This App › Model Gateway** when offline on Desktop), click **Add**, and choose either option:",
          },
          {
            type: "bullets",
            items: [
              "**Tokens Anywhere (One-click sign-in)**: Sign in once to fill in endpoints and available models automatically and keep them renewed. The card also shows your **Available** balance and a **Top up** shortcut. Click **Edit** anytime to switch sites, disable specific APIs, or customize models.",
              "**Custom Configuration**: Enter a name, a **Default API Key**, and turn on the API formats your provider supports (`OpenAI`, `Responses`, `Anthropic`, `Gemini`) with their URLs. If one format needs its own key, turn on a separate key for that format.",
              "**Choose which models appear**: Type model IDs manually, or switch to **Auto** and click **Fetch Models** to load them from your provider (you can still add extra models by hand). Give any model a cleaner **Display Name** and a default **Thinking Effort**.",
            ],
          },
          {
            type: "callout",
            title: "Automatically syncs when you sign in",
            text: "While signed out, Model Gateway providers stay only on this computer. Once signed in, they sync automatically across your clients. If you don't want even the server to read your synced keys, add a passphrase under **Settings › Account & Cloud › Sync Encryption (PIN)**.",
          },
        ],
      },
      {
        id: "apply-and-restore",
        title: "Apply to Devices & Restore Anytime",
        keywords: ["apply to devices", "filter models", "official sign-in", "backup", "restore original", "models & plans"],
        blocks: [
          {
            type: "prose",
            text: "Saving a provider never quietly changes any agent on your computers. Changes are only applied when you click **Apply** (or **Apply to Devices** inside the editor) and confirm:",
          },
          {
            type: "steps",
            items: [
              {
                title: "Choose which computers and agents to configure",
                body: "The list shows installed agents that support Model Gateway across your online computers (Claude Code, Codex, Antigravity, Pi, Oh My Pi, OpenCode, Kilo Code, Kimi Code, Qwen Code, Goose, MiniMax Code, GitHub Copilot, and Gemini CLI). Agents already using Official Sign-In stay unchecked by default so your subscriptions aren't overwritten by mistake.",
              },
              {
                title: "Pick default models and filter vendors",
                body: "Agents Anywhere selects a sensible default model for each agent automatically. For agents that support a model list, click **Filter Models** to choose specific vendors or individual models so your picker stays tidy.",
              },
              {
                title: "Restore your original setup anytime",
                body: "Before an agent switches to Model Gateway for the first time, its original settings are backed up automatically—and switching between profiles later never overwrites that backup. Open **Device page › Agent Settings › Models & plans** and click **Restore Original** anytime to go back.",
              },
            ],
          },
          {
            type: "callout",
            title: "Account-only agents (DeepSeek Harness, Cursor, WorkBuddy, etc.)",
            text: "Some tools (DeepSeek Harness, Cursor, WorkBuddy, CodeBuddy, Qoder, Amp, and Auggie) use their own accounts and don't accept custom model endpoints. Model Gateway shows their status read-only and never modifies them—sign in directly from the Device page.",
          },
        ],
      },
      {
        id: "faq",
        title: "Frequently Asked Questions",
        keywords: ["faq", "after quit", "official sign-in", "keys", "local proxy", "anywhere-cli"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "Do my agents keep working in the terminal after I quit Agents Anywhere?",
                answer:
                  "Yes. Applying a profile writes directly to each agent's own settings with no background app required, so your agents continue working normally in any terminal after you quit Desktop.",
                defaultOpen: true,
              },
              {
                question: "Will applying a profile overwrite my existing official subscription?",
                answer:
                  "Not by default. Agents already signed in with an official account start unchecked. Even if you choose to switch one over, its original settings are saved first and can be restored anytime via **Restore Original** under **Agent Settings › Models & plans**.",
              },
              {
                question: "What happens to my agents if I disconnect Tokens Anywhere or delete a provider?",
                answer:
                  "Nothing breaks silently. When disconnecting or removing a provider, you can choose either to keep current settings on your computers or to revert online agents back to Official Sign-In.",
              },
              {
                question: "What does the “Leftover local proxy detected” banner mean?",
                answer:
                  "It means an agent still points to an older local address (such as `127.0.0.1`), which can cause requests to fail. Click **Clean & Restore** in the banner to revert it, or apply a Model Gateway profile to replace it.",
              },
            ],
          },
          {
            type: "disclosure",
            summary: "Manage providers from a terminal or headless server (`anywhere-cli`)",
            paragraphs: [
              "On headless Linux servers—or if you prefer working in a terminal—install the CLI with `npm install -g anywhere-cli` (Desktop users can also install it to PATH from **Settings › Orches**).",
              "Inspect agent status and backups with `anywhere-cli config status`, or add a provider with `anywhere-cli profile add <name> --format <fmt> --url <url> --key <key>`.",
              "Preview changes with `anywhere-cli config diff <agent> --profile <name>`, apply with `anywhere-cli config apply <agent|all> --profile <name> [--vendor <vendors>] [--best]`, and revert anytime with `anywhere-cli config restore <agent|all>`.",
            ],
          },
        ],
      },
    ],
  },

  workspace: {
    id: "workspace",
    title: "Workspace, Files & Shortcuts",
    description:
      "This chapter covers day-to-day workbench tools: organizing projects, recovering hidden chats, queuing or steering running turns, previewing files and images, terminals, Port Previews, Cloud Drive, and keyboard shortcuts.",
    keywords: ["workspace", "projects", "hide", "restore", "queue", "steer", "preview", "image", "zoom", "tables", "terminal", "right-click", "paste", "port preview", "drive", "shortcuts"],
    sections: [
      {
        id: "projects-and-hide",
        title: "Projects, New Folders & Recovering Hidden Items",
        keywords: ["sidebar", "projects", "pin", "reorder", "new folder", "feature tips", "hidden", "restore"],
        blocks: [
          {
            type: "prose",
            text: "Conversations are grouped automatically by project folder on each computer. Pin important chats or projects to the top, switch to Manual sort order in **Device Settings › General** to drag them into order, or click **New Folder** right inside the directory picker when starting a conversation.",
          },
          {
            type: "prose",
            text: "The New Conversation screen also rotates helpful tips at the bottom—click **Got it** to dismiss one, or turn tips off and restore them anytime under **Settings › This App › General**.",
          },
          {
            type: "callout",
            title: "Hid a project or chat by accident?",
            text: "Hiding never deletes code or conversation history—it only tucks items out of the sidebar. Open that computer's **Device Settings › Hidden** to restore any hidden project or conversation in one click.",
          },
        ],
      },
      {
        id: "chat-controls",
        title: "Sending While Running: Queue vs. Steer",
        keywords: ["queue", "steer", "approvals", "slash commands"],
        blocks: [
          {
            type: "prose",
            text: "You can send follow-ups while an agent is still working. Pick your default `Enter` behavior under **Settings › This App › General**:",
          },
          {
            type: "bullets",
            items: [
              "**Queue**: Holds your message and runs it automatically as soon as the current turn finishes.",
              "**Steer**: Sends your guidance straight into the running turn so the agent adjusts course without canceling everything (`⌘Enter` / `Ctrl+Enter`).",
              "**Approvals & questions**: Sensitive commands or clarifying questions appear as inline cards that you can approve or answer from desktop or phone.",
              "**Slash commands**: Type `/` in the message box to see built-in commands supported by the active agent.",
              "**Side questions (`/btw`)**: In Claude Code, Codex, Qwen Code, MiniMax Code, Pi, OpenCode, Kimi Code and Antigravity chats, type `/btw <question>` and the agent answers from the conversation in the side panel's Side questions tab, without adding it to the chat or changing anything. Claude Code, Codex, Qwen Code and MiniMax Code answer even while a turn is in progress; other agents answer once the current reply ends.",
            ],
          },
        ],
      },
      {
        id: "side-panel-and-drive",
        title: "Files, Image Zoom, Terminals, Previews & Drive",
        keywords: ["files", "git", "image", "trackpad", "pinch", "tables", "copy table", "terminal", "right-click", "paste", "Ctrl+Shift+V", "Shift+Insert", "port preview", "cloud drive"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Right-hand Files & Git panel**: Browse project files, inspect Git diffs, and preview code, Markdown, PDFs, or images. Image previews support **trackpad pinch zoom** on laptops and **two-finger pinch zoom** on phones, and wide tables in chats or Markdown previews support smooth horizontal scrolling with one-tap **Copy**.",
              "**Persistent terminals & smart right-click**: Open interactive shells on any online computer that keep running even when you switch views or check in from mobile. Right-click with text selected to **copy immediately**, right-click on empty space to **paste directly**, or hold `Shift + Right-Click` to open the context menu. On Windows and Linux, paste with `Ctrl+Shift+V` or `Shift+Insert` (`Ctrl+V` stays reserved for terminal programs).",
              "**Port Previews**: When an agent starts a local web server (such as `localhost:3000`), open **Port Previews** to create a temporary preview link you can test from your phone or another computer.",
              "**Cloud Drive & revocable download links**: Large attachments and build outputs can live in **Cloud Drive**, with a **Transfers** tab for upload and download progress. For non-encrypted files, click **Copy Download Link** to create a time-limited link (1 hour, 24 hours, or 7 days; up to 10 active links per account; revocable anytime). Check storage and retention limits under **Settings › Account & Cloud › Account**.",
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/workspace-preview-dark.png",
            srcLight: "/help/img/workspace-preview-light.png",
            alt: "Workbench view showing the left sidebar navigation and right-hand file and image preview panel",
            caption:
              "Workbench workspace: open the file tree, Git diffs, pinch-zoomable image previews, and persistent terminals beside any chat.",
          },
        ],
      },
      {
        id: "shortcuts",
        title: "Keyboard Shortcuts",
        keywords: ["shortcuts", "hotkeys", "cmd+k", "cmd+b", "esc", "Ctrl+Shift+V", "Shift+Insert", "right-click", "terminal paste"],
        blocks: [
          {
            type: "prose",
            text: "On Windows and Linux, replace `⌘` with `Ctrl` and `⇧` with `Shift`. Press `⌘/` anytime in the workbench to open the shortcuts sheet.",
          },
          {
            type: "table",
            head: ["Shortcut", "Action"],
            rows: [
              ["`⌘K`", "Open global search & command palette (chats, devices, projects, settings, help)"],
              ["`⌘⇧O`", "Start a new conversation"],
              ["`⌘B`", "Toggle the left sidebar"],
              ["`⌘,`", "Open Global Settings"],
              ["`⌘/`", "Open the keyboard shortcuts sheet"],
              ["`Enter` / `⇧Enter`", "Send message (or default queue) / insert new line"],
              ["`⌘Enter`", "Steer a running turn immediately"],
              ["`Esc`", "Stop the active turn"],
              ["`@` / `/`", "Reference a chat, project, computer, or file / open slash commands"],
              ["`⌘V`", "Paste screenshots or files directly as attachments"],
              ["`Ctrl+Shift+V` / `Shift+Insert`", "Paste in the terminal on Windows / Linux (`Ctrl+V` stays reserved for terminal programs)"],
              ["`Right-Click` / `Shift + Right-Click`", "Smart terminal copy/paste (copy selection or paste) / open terminal context menu"],
            ],
          },
        ],
      },
    ],
  },

  orches: {
    id: "orches",
    title: "Orches & @ Mentions",
    description:
      "When you want your active agent to pick up context from another chat, run tests on another computer, or ask another agent for a review, Orches handles the coordination behind the scenes. This chapter explains how to enable it and use @ mentions in chat.",
    keywords: ["orches", "@", "mentions", "handoff", "delegate", "cross-device", "multi-agent", "skill", "assistant"],
    actions: [{ href: "/orches", label: "Open Orches page for one-click setup", variant: "default" }],
    sections: [
      {
        id: "how-it-works",
        title: "What Orches Does (No Terminal Needed)",
        keywords: ["one-click", "install", "cli"],
        blocks: [
          {
            type: "prose",
            text: "Orches is a CLI program—though you never have to memorize commands or run it yourself. After one-click install, your coding agent can operate other agents and conversations connected to Agents Anywhere just like you do, across any device and any network.",
          },
          {
            type: "steps",
            items: [
              {
                title: "Click “One-click install” on Desktop",
                body: "Open **Orches** in the left sidebar and click **One-click install**. Desktop installs the background helper and syncs collaboration instructions to your installed agents (Claude Code, Codex CLI, WorkBuddy, Cursor, OpenCode, and more).",
              },
              {
                title: "Type @ in any message box",
                body: "Type `@` (or click `+` › **Reference resource**) to pick another conversation, project, online computer, or file as a clean inline pill.",
              },
              {
                title: "Give instructions in plain language",
                body: "Ask your agent to pick up where another chat left off, run tests on another computer, or ask another agent to review a plan.",
              },
            ],
          },
          {
            type: "figure",
            srcDark: "/help/img/orches-tutorial-dark.png",
            srcLight: "/help/img/orches-tutorial-light.png",
            alt: "Orches page showing one-click install and the interactive @ mention conversation showcase",
            caption:
              "Orches page: click One-click install once, then type @ in any chat to delegate tasks across chats and devices.",
          },
        ],
      },
      {
        id: "recipes",
        title: "Four Practical @ Mention Recipes",
        keywords: ["examples", "handoff", "dispatch", "review", "files"],
        blocks: [
          {
            type: "table",
            head: ["Pattern", "What You Can Type"],
            rows: [
              [
                "**@Chat handoff**",
                "“Use the updated backend contract from `@Fix login redirect` to finish the frontend validation and unit tests.”",
              ],
              [
                "**@Device task**",
                "“Ask Codex on `@MacStudio` in `@backend` to run the full test suite and summarize any failures.”",
              ],
              [
                "**Agent review**",
                "“Hand this caching proposal to Claude in `@Architecture review` for a sanity check before editing code.”",
              ],
              [
                "**Cross-device files & Drive**",
                "“Check `@BuildServer` for `@perf-report.pdf`, summarize the top 3 bottlenecks, and save the latest build to Cloud Drive.”",
              ],
            ],
          },
        ],
      },
      {
        id: "scope-and-assistant",
        title: "Offline Use, Encrypted Devices & Built-in Assistant",
        keywords: ["offline", "encrypted", "orches assistant", "experimental"],
        blocks: [
          {
            type: "bullets",
            items: [
              "**Works offline too**: While signed out on Desktop, agents can still hand off work across conversations and files on this computer. Signing in unlocks cross-device delegation automatically.",
              "**End-to-End Encryption boundary**: Cloud orchestration never accesses encrypted devices. To allow local-only `@` collaboration on that computer, turn on **Allow local external tools** under its **Device Settings › External Control**.",
              "**Built-in Orches Assistant (experimental)**: Prefer a dedicated conversational orchestrator across your devices? Turn on **Enable Orches Assistant** under **Settings (⌘,) › This App › Developer** (with an optional homepage switch) to turn the Orches page into the Assistant workspace. Everyday sidebar visibility, local `orches` CLI & Skill installation, and external MCP mounting live under **Settings (⌘,) › Account & Cloud › Orches**.",
            ],
          },
        ],
      },
      {
        id: "cli-tips",
        title: "CLI Tips for Power Users & Automation",
        keywords: ["orches", "short handle", "s1", "stdin", "prompt-file", "idempotency", "client-msg-id"],
        blocks: [
          {
            type: "prose",
            text: "For everyday work, just type `@` in the message box—no commands to memorize. If you invoke `orches` directly from terminal scripts or custom agent workflows, expand these handy shortcuts:",
          },
          {
            type: "disclosure",
            summary: "View `orches` productivity shortcuts (short handles, file input & safe retries)",
            paragraphs: [
              "Skip copying long IDs: `orches sessions list` assigns stable short handles (`s1`, `s2`) and row numbers so you can run `orches sessions read s1`, `orches sessions read 2`, or target a session by unique title. After reading or sending, `orches sessions send` without a session ID targets your last active session and echoes the full resolved target.",
              "Send long prompts cleanly: pipe multiline text with `orches sessions send --stdin` (or `-`), or start a session from a file with `orches sessions create --prompt-file <file>`.",
              "Safe retries on flaky networks: `orches sessions send` and `sessions create -p` generate an idempotency key automatically by default (or accept `--client-msg-id` / `--idempotency-key`), so retrying the same request deduplicates cleanly without running twice.",
            ],
          },
        ],
      },
    ],
  },

  sharing: {
    id: "sharing",
    title: "Device Sharing & Troubleshooting",
    description:
      "This chapter explains how to share a work computer with collaborators and revoke access anytime, alongside answers for common offline, encryption warning, hidden item, and proxy issues.",
    keywords: ["sharing", "collaborators", "invite link", "revoke", "troubleshooting", "offline", "yellow dot", "proxy", "faq"],
    sections: [
      {
        id: "device-sharing",
        title: "How Device Sharing Works",
        keywords: ["share", "invite", "expiry", "permissions", "remove"],
        blocks: [
          {
            type: "prose",
            text: "To collaborate with a teammate on the same work computer, open its **Device Settings › Sharing**:",
          },
          {
            type: "steps",
            items: [
              {
                title: "Turn on sharing and create a link",
                body: "Sharing starts off by default. Turn on **Allow sharing this computer**, click **Create Share Link**, and choose how long the invite link stays valid (1 hour, 24 hours, 7 days, or 30 days).",
              },
              {
                title: "Send the link only to people you trust",
                body: "The expiry only limits how long the link can be accepted (up to 20 collaborators per device). Collaborators who have already joined **keep access** after the link expires until you remove them.",
              },
              {
                title: "Extra check for End-to-End Encrypted computers",
                body: "If the computer uses End-to-End Encryption, collaborators who accept the link also verify an 8-character security code with you on that computer before connecting.",
              },
            ],
          },
          {
            type: "callout",
            title: "What collaborators can and can't do, and instant revocation",
            text: "Collaborators can view and participate in conversations, browse and edit workspace files, use interactive terminals, and open private port previews—but they **cannot** view runtime logs, install or manage agents, change Model Gateway settings, trigger remote app updates, change device settings, encryption, external control, or sharing rules, remove the computer, or see your **Local Direct devices**. Under **Device Settings › Sharing**, you can see which collaborators are currently online (green dot and active count), remove individual collaborators, revoke links, or turn off the master toggle anytime to disconnect everyone immediately. Notifications for shared devices stay off by default and can be enabled under **Settings › Notifications › Receive shared & collaborator notifications**.",
          },
        ],
      },
      {
        id: "troubleshooting",
        title: "Troubleshooting",
        keywords: ["offline", "warning", "yellow dot", "missing agent", "proxy", "hidden", "pin"],
        blocks: [
          {
            type: "faq",
            items: [
              {
                question: "My computer shows Offline on phone or web",
                answer:
                  "Confirm the computer isn't asleep, has internet access, and is running Agents Anywhere Desktop (or the headless connector service). If it drops after a short idle period, open **Device Settings › General** and increase **Idle Sleep** or set it to Never.",
                defaultOpen: true,
              },
              {
                question: "A computer shows a yellow warning dot (“Connection paused”)",
                answer:
                  "Your client previously paired with this computer using **End-to-End Encryption**, but the server now reports **Standard Protection**. To guard against silent downgrades, the client pauses automatically. If you intentionally turned encryption off, follow the prompt to confirm; otherwise inspect **Device Settings › Remote & Encryption** on the computer first.",
              },
              {
                question: "An agent doesn't appear or says its sign-in expired",
                answer:
                  "Verify the agent is installed on that computer and starts cleanly in a terminal (for WorkBuddy or DeepSeek Harness, make sure its desktop app is open and signed in). If its account expired, re-authenticate under **Agent Settings › General** or click **Restart**.",
              },
              {
                question: "Sign-in fails or an agent can't reach models when my VPN / proxy is on",
                answer:
                  "Check the right proxy layer from the Network Proxies chapter: adjust **Settings › This App › General › Network Proxy** if the app itself can't reach the server, **Agent Settings › General › Network Proxy** (and restart the agent) if only one agent can't reach models, or **Device Settings › General › Terminal Proxy** for interactive terminals.",
              },
              {
                question: "I hid a project or conversation and want it back",
                answer:
                  "Hiding never deletes data. Open that computer's device page, click the top-right gear, and open **Device Settings › Hidden** to restore it.",
              },
              {
                question: "I forgot my Sync Encryption (PIN) passphrase",
                answer:
                  "To protect your privacy, not even the server can read or recover your passphrase. Open **Settings › Account & Cloud › Sync Encryption (PIN)** and choose **Forgot Passphrase…** to erase encrypted cloud sync data and set a new passphrase. Local files and already-configured device agents remain intact.",
              },
            ],
          },
        ],
      },
    ],
  },
}
