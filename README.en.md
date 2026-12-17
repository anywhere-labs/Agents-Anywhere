<!-- aa:block id="readme.hero" -->
<p align="center">
  <a href="https://www.agents-anywhere.com/en/download"><img src="docs/images/readme-hero-en.webp" alt="Agents Anywhere: an open-source agent workbench across your devices, showing the macOS three-pane workspace on MacBook Pro paired with iPhone Duo unfolded, with 19 built-in agents." width="100%"></a>
</p>

<p align="center">
  <strong>Connect your work machines. Manage all your AI agents from desktop, phone, tablet, and Web.</strong>
</p>

<p align="center">
  <a href="https://www.agents-anywhere.com/en">Website</a> ·
  <a href="#downloads-and-access">Download</a> ·
  <a href="https://v3.agents-anywhere.com">Open Web</a> ·
  <a href="docs/en/README.md">Documentation</a> ·
  <a href="README.md">简体中文</a>
</p>

<p align="center">
  <a href="docs/releases/3.0.0-beta.10.md"><img src="https://img.shields.io/badge/release-v3.0.0--beta.10-222222?style=flat" alt="Release v3.0.0-beta.10"></a>
  <a href="https://www.npmjs.com/package/anywhere-cli"><img src="https://img.shields.io/badge/npm-anywhere--cli-222222?style=flat" alt="npm anywhere-cli"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-Apache--2.0-222222?style=flat" alt="Apache-2.0"></a>
  <a href="docker/README.en.md"><img src="https://img.shields.io/badge/self--hosted-Docker-222222?style=flat" alt="Self-host with Docker"></a>
</p>

Install the desktop app or run `anywhere-cli` on your work machines to drive your coding agents from macOS, Windows, Linux, iOS, iPadOS, Android, and Web—reviewing plans, approving actions, and inspecting files and terminals from anywhere. Every task executes locally on your own hardware; see [Security and privacy](#security-and-privacy).

> [!NOTE]
> **v3 is launching soon**: v2 is our previous generation and the official website still serves v2 for now. To try **v3** early (Desktop installers, Android APK, and CLI), download the latest pre-release directly from [**GitHub Releases**](https://github.com/anywhere-labs/Agents-Anywhere/releases) (join [TestFlight](https://testflight.apple.com/join/GKGaut99) for iOS / iPadOS, or open [v3.agents-anywhere.com](https://v3.agents-anywhere.com) in your browser).
<!-- /aa:block -->

<!-- aa:block id="readme.agents" -->
## One workbench. Every coding agent.

<p align="center">
  <img src="docs/images/readme-agents-en.webp" alt="Agents Anywhere icon grid of 19 built-in coding agents (Claude Code, Codex, Antigravity, DeepSeek Harness, Pi, WorkBuddy, Oh My Pi, OpenCode, Cursor, GitHub Copilot, Qoder, CodeBuddy, Qwen Code, Kimi Code, MiniMax Code, Kilo Code, Goose, Amp, and Auggie) plus more ACP v1 & v2 agents and the AAP protocol." width="100%">
</p>

Under the hood, Agents Anywhere is built on our open-source **AAP (Anywhere Agent Protocol)**—a unified protocol for cross-device, multi-client agent workbenches covering session history, streaming timelines, command approvals, plan reviews, subagents, and capability negotiation, with built-in **ACP v1 & v2** bridging. Any external ACP or AAP agent plugs straight in; explore or build with it at [**`anywhere-labs/anywhere-agent-protocol` →**](https://github.com/anywhere-labs/anywhere-agent-protocol)

<details>
<summary>View all 19 built-in agents (protocol · one-click install · native Model Gateway)</summary>

| Agent | Protocol | Managed install | Native Model Gateway |
| --- | --- | --- | --- |
| **Claude Code** | Native AAP | ✅ | ✅ |
| **Codex** | Native AAP | ✅ | ✅ |
| **DeepSeek Harness** | Native AAP | Desktop / bridge plugin | Own account (read-only check) |
| **Pi** | Native AAP | ✅ | ✅ |
| **WorkBuddy** | Native AAP | Desktop auto-discovery | Own account (read-only check) |
| **Antigravity** | ACP | ✅ | ✅ |
| **Oh My Pi (`omp`)** | ACP | ✅ | ✅ |
| **OpenCode** | ACP | ✅ | ✅ |
| **Cursor** | ACP | ✅ | Own account (read-only check) |
| **GitHub Copilot** | ACP | ✅ | ✅ |
| **Qoder** | ACP | ✅ | Own account (read-only check) |
| **CodeBuddy** | ACP | ✅ | Own account (read-only check) |
| **Qwen Code** | ACP | ✅ | ✅ |
| **Kimi Code** | ACP | ✅ | ✅ |
| **MiniMax Code** | ACP | ✅ | ✅ |
| **Kilo Code** | ACP | ✅ | ✅ |
| **Goose** | ACP | ✅ | ✅ |
| **Amp** | ACP | ✅ | Own account (read-only check) |
| **Auggie** | ACP | ✅ | Own account (read-only check) |

> Native Model Gateway also writes directly to `Gemini CLI` (**13 agents** total). Available controls adapt dynamically to each agent's declared capabilities, and accounts/billing follow your agent or provider's rules. [DeepSeek Harness bridge plugin (`dsh-agent-bridge`) →](https://github.com/anywhere-labs/dsh-agent-bridge)

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.mobile" -->
## Mobile: iOS, iPadOS, and Android

<p align="center">
  <img src="docs/images/readme-mobile.webp" alt="Real native iPhone, Android phone, iPad, iPhone Duo foldable, and Android tablet clients showing conversations, high-risk command approvals, and multi-agent device management." width="100%">
</p>

Away from your desk, track progress through **iOS Dynamic Island Live Activities** and **instant push alerts for risky approvals**; open a split workspace on iPad, **iPhone Duo**, or **Android tablets** to inspect logs and manage agents, then pick right back up at your computer. On the same Wi-Fi or Tailscale network, pair directly with **Local Direct**—bypassing the cloud entirely, even offline. **Your phone controls the work; your connected machine runs it.**

> You may have noticed our Android and iOS apps look practically identical — learn more in [the Android v3 guide](android-v3/README.md#ios-parity).
<!-- /aa:block -->

<!-- aa:block id="readme.orches" -->
## Orches multi-agent orchestration & `@` mentions

<p align="center">
  <img src="docs/images/readme-orches-en.webp" alt="Orches multi-agent orchestration and @ cross-device collaboration: editorial overview on the left covering inline @ mentions, cross-device handoffs, and CLI & MCP setup, paired with the iPhone @ resource picker on the right." width="100%">
</p>

For example, mention `@windows-pc` or `@ios-refactor` inside a Claude Code chat on your Mac to have an agent on another machine run builds and tests, send logs back, or have Codex review a finished plan—without switching windows or copy-pasting context. Under the hood, the zero-dependency Go **`orches` CLI** uses a millisecond loopback fast-path for local commands and defaults to compact, token-saving natural-language output—see [Orches CLI](orches-cli/README.md) and the [Orches & MCP reference](docs/en/orches-and-mcp.md).
<!-- /aa:block -->

<!-- aa:block id="readme.capabilities" -->
---

<a id="features"></a>

## Capabilities at a glance

| What you want to do | In Agents Anywhere v3 |
| --- | --- |
| **Run 19+ coding agents in one place** | **Automatic discovery, managed one-click installs with bundled runtime & fastest mirrors, and one-click updates**, plus any external ACP v1 / v2 or AAP agent ([full 19-agent list](#one-workbench-every-coding-agent)). |
| **Review plans and approve actions** | Unified timeline for reasoning, file diffs, **high-risk command approvals, and interactive plan reviews** — with queued messages, mid-run steering, compaction progress, and subscription usage tracking. |
| **Native direct Model Gateway** | **Zero local proxy process — atomically writes native configs for 13 agents (external terminals keep working after you quit the app)**, with automatic first-takeover backup, cross-device apply matrix, and `anywhere-cli config`. |
| **Local Direct & 1-hop relay** | **Cloudless peer-to-peer E2EE over the same Wi-Fi or Tailscale network (works offline)** via one-step QR pairing or 8-character security code, with per-device 1-hop relay controls on Desktop. |
| **Workspaces, terminals, and previews** | Cross-device file & Git browser, rich previews, persistent PTY terminals, **authenticated HTTPS localhost port previews**, and Cloud Drive transfers with revocable short download links. |
| **Share devices with collaborators** | Share conversations, files, and terminals on a work machine via reusable links, monitor live presence, and **revoke access in one click to disconnect immediately**. |
| **Orches CLI & MCP** | One-click Desktop setup with synced Agent Skills, **millisecond local fast-path plus cross-device Cloud MCP**, short session handles, idempotent sends, and multiline input. |
<!-- /aa:block -->

<!-- aa:block id="readme.downloads" -->
## Downloads and access

Sign in to our official cloud service (or your self-hosted server) for the complete cross-device experience—continuing seamlessly across desktop, phone, tablet, and browser with push alerts, Dynamic Island Live Activities, synced Model Gateway profiles, Cloud Drive transfers, and Device Sharing. Desktop also works offline locally and supports **Local Direct** pairing over the same Wi-Fi or Tailscale network.

**Open Web directly:** visit [v3.agents-anywhere.com](https://v3.agents-anywhere.com) (the website download page still serves legacy v2 for now; to try **v3** early on Desktop or Android, grab the latest pre-release from [**GitHub Releases**](https://github.com/anywhere-labs/Agents-Anywhere/releases), or join [TestFlight](https://testflight.apple.com/join/GKGaut99) on iOS / iPadOS).

| Platform | Get the client |
| --- | --- |
| **macOS** | [GitHub Releases (Apple Silicon / Intel)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Windows** | [GitHub Releases (x64 installer)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Linux** | [GitHub Releases (x64 / arm64)](https://github.com/anywhere-labs/Agents-Anywhere/releases) |
| **iOS / iPadOS** | [App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) · [TestFlight (v3 beta)](https://testflight.apple.com/join/GKGaut99) |
| **Android** | [GitHub Releases (APK)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Web** | [Open Web (v3)](https://v3.agents-anywhere.com) |
| **CLI / Headless Linux** | `npm install -g anywhere-cli@beta` (includes `anywhere-cli` and `orches`; see [Connector v3 docs](connector-v3/README.md)) |

**Headless Linux / CLI quick start** (Node.js ≥ 22.5):

```bash
npm install -g anywhere-cli@beta
anywhere-cli login          # Sign in via browser/QR (add --server https://<domain> for self-hosted)
anywhere-cli serve          # Connect this host to your workbench; see connector-v3/README.md
anywhere-cli service install   # Linux: run it in the background, online at boot without logging in (asks for sudo once)
```

> Hosting your own control plane and relay server? Follow the [Docker self-hosting guide](docker/README.en.md) (with [advanced modules](docker/ADVANCED_FEATURES.en.md), ready to hand directly to your AI coding assistant).

<details>
<summary>Platform requirements, in-app updates, and legacy v2.x archive</summary>

- **macOS**: Apple Silicon / Intel, signed and notarized, with silent in-app updates.
- **Windows**: x64 desktop workbench (with managed local Connector and one-click `anywhere-cli` / `orches` PATH installation) and silent in-place updates.
- **Linux / headless servers**: Node.js ≥ 22.5; install with `npm install -g anywhere-cli@beta` and connect via `anywhere-cli serve`.
- **iOS / iPadOS**: Native SwiftUI Liquid Glass app tailored for iPhone, iPad, and **iPhone Duo** foldables (with Live Activities & push notifications), iOS / iPadOS 26+; try v3 builds on TestFlight.
- **Android**: Native Jetpack Compose app for phones, tablets, and foldables (Android 10+ / API 29+), with in-app update checking and verified direct-APK upgrades.
- **Release tracks & v2 archive**: `main` tracks v3; the latest pre-release is [v3.0.0-beta.10](docs/releases/3.0.0-beta.10.md) (see [CHANGELOG.md](CHANGELOG.md)). Legacy v2.x source and docs have been archived under `_deprecated/v2/`; historical release notes remain in [2.2.0](docs/releases/2.2.0.md), [2.0.3](docs/releases/2.0.3.md), and the [upgrade guide](docs/upgrading.md).

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.sponsors" -->
<details open>
<summary>❤️ Sponsors</summary>

| Logo | Description |
| --- | --- |
| <a href="https://dshdesktop.cn/sponsors/wuying"><img src="docs/images/sponsors/wuying-cloud-computer-logo.png" alt="Alibaba Cloud Wuying Cloud Computer" width="96"></a> | [**Alibaba Cloud · Wuying Cloud Computer**](https://dshdesktop.cn/sponsors/wuying)<br>Thank you to **Alibaba Cloud** Wuying Cloud Computer for sponsoring this project! Wuying Cloud Computer Personal Edition provides cloud computers for individual users, hosting computing resources, storage, and desktop environments in the cloud. Access your computer from a variety of devices and choose specifications to suit your needs, whether for remote work, learning, development, or light creative tasks.<br><br>[**Open WeChat to register →**](https://dshdesktop.cn/sponsors/wuying) |
| <a href="https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/sponsors/modelgo-logo-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/images/sponsors/modelgo-logo-light.svg"><img src="docs/images/sponsors/modelgo-logo-light.svg" alt="ModelGo" width="120"></picture></a> | [**ModelGo**](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme)<br>Thanks to **ModelGo** for sponsoring this project! ModelGo is an all-in-one AI model aggregation platform for developers, teams, and enterprises, offering Claude, GPT, Gemini, DeepSeek, and the latest image, audio, and video multimodal models. It supports both OpenAI and Anthropic protocols with 99.99% uptime and 24/7 technical support. Every call is itemized in a visual dashboard with budget and spending-limit controls. **Sign up for [40% off DeepSeek V4.1 Flash](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme), plus up to $25 in bonus credit on your first top-up.** |
| <a href="https://88api.net/sign-up?aff=vQMT"><img src="docs/images/sponsors/88api-logo.png" alt="88API" width="120"></a> | [**88API Token Aggregation Platform**](https://88api.net/sign-up?aff=vQMT)<br><br>🧠 Access language and coding models including GPT, Claude, Gemini, Grok, DeepSeek, Kimi, and GLM;<br>🎨 Image models: GPT-Image, Gemini, Grok, and more;<br>🎬 Video models: Seedance, Veo, MiniMax H3, Kling, Grok, and more;<br>🎙️ Speech capabilities: Whisper, TTS, and more. From copywriting and image generation and editing to video generation and voiceovers.<br>🎁 New users receive trial credits upon registration to test model capabilities. Live customer support is available on the site!<br>👉 Operated by a registered Hong Kong company · Stable availability · Fully operational, full-capability service · No reduced model intelligence · Invoices available<br><br>[**Sign up now →**](https://88api.net/sign-up?aff=vQMT) |
| <a href="https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme"><img src="docs/images/sponsors/qiniu-logo.png" alt="Qiniu Cloud" width="96"></a> | [**Qiniu Cloud**](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme)<br>Thanks to **Qiniu Cloud** for sponsoring this project! Qiniu Cloud (02567.HK) runs an enterprise-grade MaaS platform that gives one-stop access to 150+ leading models worldwide. It is compatible with the protocols of major model vendors, covers text, image, audio, video, and file processing, and serves more than 1.8 million enterprise developers. **New enterprise users get 20 million free tokens; as a year-end offer, new users can [get up to 1 billion free tokens per day](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme).** |
| <a href="https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme"><img src="docs/images/sponsors/fenno-logo.png" alt="Fenno.ai" width="96"></a> | [**Fenno.ai**](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme)<br>Thanks to **Fenno.ai** for sponsoring this project! Fenno.ai is an API relay service built for coding, focused on Codex. It brings GPT, Claude, Grok, and other coding models under a single API key, supports both the OpenAI and Anthropic protocols, and connects directly to Codex, Claude Code, Cline, OpenCode, and other popular coding tools. Business-to-business settlement and invoicing are available for both mainland China and overseas entities. **New users can [try $50 of credit for $1.99](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme); invite friends to earn up to 20% commission — the more you invite, the more you earn.** |

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.security" -->
## Security and privacy

Agents execute exclusively on your own work machine with your local workspace and permissions. Each machine chooses its own protection level anytime under **Device Settings › Remote & Encryption**:

```mermaid
flowchart LR
    Clients["macOS · Windows · Linux<br/>iOS · iPadOS · Android · Web"] <-->|"Encrypted Connection<br/>(Standard / E2EE)"| Server["Control Plane & Relay<br/>(Official Cloud or Self-Hosted)"]
    Clients <-.->|"Local Direct (Same Wi-Fi / Tailscale)<br/>Always End-to-End Encrypted"| Connector
    Server <-->|"Device Connection"| Connector["Work Machine · anywhere-cli / Desktop"]
    Connector <--> Agents["19 Built-in Agents + Any ACP / AAP"]
    Connector <--> Workspace["Local Workspace · Files · Terminals · Previews"]
```

- **Standard Protection**: Protected in transit with TLS. The cloud relays traffic and **never stores conversation contents or code files**; it only temporarily keeps basic details (session titles, device names, agent names, and to-do progress) so cross-device lists, notifications, and Live Activities work.
- **End-to-End Encryption (8-character security code pairing)**: Establishes an end-to-end encrypted channel verified via an 8-character security code you compare across both devices. **The server never obtains session titles, folder names, or conversation contents**, and cloud external tool access stays off by design.
- **Local Direct (LAN / Virtual LAN)**: On the same Wi-Fi or Tailscale network, your phone, tablet, or another laptop can connect directly peer-to-peer (even offline) with mandatory end-to-end encryption and optional single-hop relay controls.
- **Sync Encryption (PIN)**: Optional passphrase-based encryption for cloud-synced Model Gateway configs and keys so only your devices can decrypt them.

Want to host on your own server? Follow the complete [**Docker self-hosting guide**](docker/README.en.md) (and [advanced features for S3/MinIO, FRP previews, and push](docker/ADVANCED_FEATURES.en.md)) — you can also hand them directly to your AI coding assistant (such as Claude Code, Codex, or Antigravity) to verify prerequisites, generate secrets, and complete the deployment for you.
<!-- /aa:block -->

<!-- aa:block id="readme.developers" -->
<a id="architecture-and-source"></a>

## For developers

Development uses **Node.js ≥ 22.5 (Corepack + Yarn 4), Python 3.12+ (`uv`), Go ≥ 1.24, Xcode 26+ (iOS), and JDK 17 (Android)**. Each subproject installs and tests independently; see the [v3 Development Guide](docs/en/development.md), [Architecture Reference](docs/en/architecture.md), and [AGENTS.md](AGENTS.md).

| What to explore | Start here |
| --- | --- |
| Work-machine host & `anywhere-cli` | [Connector v3](connector-v3/README.md) |
| Control plane backend | [Server v3](server-v3/README.md) |
| Web and desktop clients | [Web v3](web-v3/README.md) · [Desktop v3](desktop-v3/README.md) |
| Native mobile clients | [iOS / iPadOS v3](ios-v3/README.md) · [Android v3](android-v3/README.md) |
| Multi-agent orchestration CLI (Go) | [Orches CLI](orches-cli/README.md) |
| Architecture, contracts & docs | [Documentation Index (EN)](docs/en/README.md) · [Protocols & Contracts](docs/en/protocols-and-contracts.md) · [Env Vars & Ports](docs/en/env-and-ports.md) · [Open AAP Protocol](https://github.com/anywhere-labs/anywhere-agent-protocol) · [Changelog](CHANGELOG.md) |

Report issues in [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) or contribute via [Pull Requests](https://github.com/anywhere-labs/Agents-Anywhere/pulls). Include your client version, OS, agent runtime, and reproduction steps, and strip any credentials or secrets from logs.
<!-- /aa:block -->

<!-- aa:block id="readme.community" -->
<a id="cloud-access-and-community"></a>

## Community and feedback

Join the community to share your experience, report problems, or contribute. Scan a code to join WeChat or QQ.

| WeChat | QQ |
| --- | --- |
| <img src="docs/contact/wechat-beta.png" alt="WeChat community QR code" width="160"> | <img src="docs/contact/qq-beta.png" alt="QQ community QR code" width="160"> |
<!-- /aa:block -->

<!-- aa:block id="readme.license" -->
## License

Released under the [Apache License 2.0](LICENSE). The notice for code previously published under MIT is kept in [NOTICE](NOTICE). By contributing, you agree to license your contribution under the same terms. Third-party code and assets in this repository remain under their own licenses and terms; see [image sources and reproduction](docs/readme-artwork/README.md) for product screenshot and brand-asset notes.
<!-- /aa:block -->
