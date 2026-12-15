<p align="center">
  <a href="https://www.agents-anywhere.com/en"><img src="docs/images/readme-hero-en.webp" alt="Agents Anywhere: an open-source agent workbench across your devices, showing the macOS three-pane workspace on MacBook Pro and plan review on iPhone, with 18 built-in agents." width="100%"></a>
</p>

<p align="center">
  <strong>Connect your work machines. Manage all your AI agents from desktop, phone, tablet, and Web.</strong><br>
  Open source · 18 built-in agents · Local-first &amp; optional E2EE · Orches orchestration · Native Model Gateway · Self-hosted
</p>

<p align="center">
  <a href="https://www.agents-anywhere.com/en">Website</a> ·
  <a href="#downloads-and-access">Download</a> ·
  <a href="https://v3.agents-anywhere.com">Open Web</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="README.md">简体中文</a>
</p>

<p align="center">
  <a href="docs/releases/3.0.0-beta.8.md"><img src="https://img.shields.io/badge/release-v3.0.0--beta.8-222222?style=flat" alt="Release v3.0.0-beta.8"></a>
  <a href="https://www.npmjs.com/package/anywhere-cli"><img src="https://img.shields.io/badge/npm-anywhere--cli-222222?style=flat" alt="npm anywhere-cli"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-Apache--2.0-222222?style=flat" alt="Apache-2.0"></a>
  <a href="#self-hosting-v3-with-docker"><img src="https://img.shields.io/badge/self--hosted-Docker-222222?style=flat" alt="Self-host with Docker"></a>
</p>

**Agents Anywhere** is an open-source agent workbench across all your devices. Install the desktop app or run `anywhere-cli` on your work machines to drive **18 built-in coding agents — including Claude Code, Codex, Antigravity, DeepSeek Harness, Pi, WorkBuddy, OpenCode, CodeBuddy, Qoder, and more (plus custom ACP / AAP agents)** — from macOS, Windows, Linux, iOS, iPadOS, Android, and Web. Review plans, approve commands, inspect files and terminals, and coordinate agents across machines using `orches` and inline `@` mentions. Every task executes directly on your own work machines.

## Downloads and access

The desktop client works **locally out of the box without creating an account**. Sign in to Cloud or your self-hosted server whenever you want to continue from your phone, tablet, browser, or another computer.

**Open Web directly:** visit [v3.agents-anywhere.com](https://v3.agents-anywhere.com) (or head to the [download page](https://www.agents-anywhere.com/en/download) for installers).

| Platform | Get the client |
| --- | --- |
| **macOS** | [GitHub Releases (Apple Silicon / Intel)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Windows** | [GitHub Releases (x64 installer)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Linux** | [GitHub Releases (x64 / arm64)](https://github.com/anywhere-labs/Agents-Anywhere/releases) |
| **iOS / iPadOS** | [App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) · [TestFlight (v3 beta)](https://testflight.apple.com/join/GKGaut99) |
| **Android** | [GitHub Releases (APK)](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [Download page](https://www.agents-anywhere.com/en/download) |
| **Web** | [Open Web (v3)](https://v3.agents-anywhere.com) |
| **CLI / Headless Linux** | `npm install -g anywhere-cli@beta` (includes `anywhere-cli` and `orches`; see [Connector v3 docs](connector-v3/README.md)) |

<details>
<summary>Platform requirements, in-app updates, and legacy v2.x releases</summary>

- **macOS**: Apple Silicon / Intel, signed and notarized, with silent in-app updates.
- **Windows**: x64 desktop workbench (with managed local Connector and one-click `anywhere-cli` / `orches` PATH installation) and silent in-place updates.
- **Linux / headless servers**: Node.js ≥ 22.5; install with `npm install -g anywhere-cli@beta` and connect via `anywhere-cli serve`.
- **iOS / iPadOS**: Native SwiftUI Liquid Glass app tailored for iPhone, iPad, and **iPhone Duo** foldables (with Live Activities & push notifications), iOS / iPadOS 26+; try v3 builds on TestFlight.
- **Android**: Native Jetpack Compose app for phones, tablets, and foldables (Android 10+ / API 29+), with in-app update checking and verified direct-APK upgrades.
- **Release tracks**: `main` tracks v3; the latest pre-release is [v3.0.0-beta.8](docs/releases/3.0.0-beta.8.md) (see [CHANGELOG.md](CHANGELOG.md)). v3 is separate from v2.x and does not overwrite v2 data. For legacy v2.x releases, see [2.2.0](docs/releases/2.2.0.md), [2.0.3](docs/releases/2.0.3.md), and the [upgrade guide](docs/upgrading.md).

</details>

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

## Desktop workbench and multi-agent management

<p align="center">
  <img src="docs/images/readme-workbench.webp" alt="Agents Anywhere desktop workbench on Windows 11: dark three-pane layout with devices and sessions on the left, live agent timeline in the center, and file & code preview on the right." width="100%">
</p>

<a id="features"></a>

| What you want to do | In Agents Anywhere v3 |
| --- | --- |
| **Run 18+ coding agents in one place** | Automatic discovery, one-click managed installation, and one-click updates for **Claude Code, Codex, Antigravity, DeepSeek Harness, WorkBuddy, Pi, OpenCode, CodeBuddy, Qoder, Cursor, GitHub Copilot, Kimi Code, Qwen Code, MiniMax Code, Goose, Kilo Code, Amp, and Auggie**, plus custom ACP / AAP agents. |
| **Review plans and approve actions** | Unified timeline for reasoning, tool calls, file diffs, high-risk command approvals, multi-step questionnaires, and interactive plan review cards — with queued messages, mid-run steering, compaction progress, and subscription usage tracking. |
| **Native direct Model Gateway** | Zero local proxy daemons or localhost ports — atomically writes curated models, display names, and reasoning levels directly into each agent's native config so external terminals keep working even after you quit the app, with lossless first-takeover backup & restore and a cross-device apply matrix (also via `anywhere-cli config` / `profile`). |
| **Workspaces, terminals, and previews** | Cross-device file & Git browser, rich previews (code, Markdown, images, HTML, PDF), persistent interactive PTY terminals, authenticated localhost port previews, and Cloud Drive transfers with revocable short download links. |
| **Share devices with collaborators** | Generate reusable links to share access to conversations, files, and terminals on a work machine, monitor live collaborator presence, and revoke access immediately at any time. |

Model accounts and usage charges follow the rules of the agent or provider you use. Available controls adapt dynamically to each agent's declared capabilities. [Connect DSH →](dsh-bridge-next/README.md)

## Mobile: iOS, iPadOS, and Android

<p align="center">
  <img src="docs/images/readme-mobile.webp" alt="Real native iOS, iPadOS, and Android clients: iPad Pro displaying a high-risk command approval card in the center, flanked by iPhone on the left and Android running the exact same calibrated Liquid Glass interface on the right." width="100%">
</p>

Follow long-running tasks, approve risky commands, or review implementation plans from your phone; open a split workspace on iPad, **iPhone Duo**, or Android foldables to read logs alongside code; then pick right back up at your desk. **Your phone controls the work; your connected machine runs it.**

> And yes — the phone on the right really is **Android**. We calibrated our Jetpack Compose Liquid Glass optics, dual-scale soft edges, and gestures to match iOS 1:1.

## Orches multi-agent orchestration & `@` mentions

<p align="center">
  <img src="docs/images/readme-orches.webp" alt="Orches one-click setup on macOS, inline @ mention pills rendered inside sent and queued messages (sessions, files, projects, agents, and encrypted devices), and the iPhone @ resource picker on the right." width="100%">
</p>

Let your coding agents delegate to and hand off work across machines:

- **Inline `@` mention pills in composer & sent messages**: Type `@` to reference another session, project folder, agent, device, or local/remote file. Sent and queued messages display clean composer-matched pills (clickable to jump straight to a session or open a file preview) while embedding precise `orches` instructions for the receiving agent.
- **Zero-dependency `orches` CLI & MCP**: One-click install from Desktop with automatic Agent Skill sync, loopback fast-path for local commands, Cloud MCP for cross-device handoffs, short session handles, idempotent sends, and Cloud Drive artifact transfers.

## Security model and self-hosting

Agents execute exclusively on your own work machine with your local workspace and permissions. Each machine chooses its own protection level anytime under **Device Settings › Remote & Encryption**:

```mermaid
flowchart LR
    Clients["macOS · Windows · Linux<br/>iOS · iPadOS · Android · Web"] <-->|"MeshCall Tunnel<br/>(Standard / E2EE)"| Server["Control Plane & Router<br/>(Cloud or Docker Self-Hosted)"]
    Server <-->|"Connector Tunnel"| Connector["Work Machine · anywhere-cli / Desktop"]
    Connector <--> Agents["18 Built-in Agents + Custom ACP / AAP"]
    Connector <--> Workspace["Local Workspace · Files · Terminals · Previews"]
```

- **Local-only mode**: Use the desktop app locally without signing in — manage agents, sessions, and the Model Gateway completely offline.
- **Standard Protection**: Protected in transit with TLS. The cloud relays traffic and **never stores conversation contents or code files**; it only temporarily keeps basic metadata (session titles, device names, agent names, and to-do progress) so cross-device lists, notifications, and Live Activities work.
- **End-to-End Encryption (E2EE + 8-character SAS pairing)**: Establishes a sealed `Noise_IK` tunnel verified via an 8-character device-side pairing code. **The server never obtains session titles, folder names, or conversation contents**, and cloud MCP access is excluded by design.
- **Sync Encryption (PIN)**: Optional passphrase-based encryption for cloud-synced Model Gateway credentials and keys so only your devices can decrypt them.

<a id="self-hosting-v3-with-docker"></a>
<a id="self-hosting-quickstart"></a>

### Self-hosting v3 with Docker

Production Docker Compose templates live in [docker/v3/](docker/v3/) — bundling Caddy (automatic HTTPS), `web-v3`, `server-v3`, `meshcall-router`, PostgreSQL 17, and Redis 8, with optional `--profile drive` (S3/RustFS Cloud Drive) and `--profile previews` (`frps` port previews):

```bash
cd docker/v3
cp .env.example .env
# Edit .env to configure AA_DOMAIN and strong random secrets

docker compose up -d
# Optionally enable bundled Cloud Drive and Port Previews:
# docker compose --profile drive --profile previews up -d
```

Multi-architecture container images (`linux/amd64` + `linux/arm64`) are also published to GHCR: `ghcr.io/anywhere-labs/aa-control`, `ghcr.io/anywhere-labs/aa-web`, and `ghcr.io/anywhere-labs/aa-router`.

[Docker deployment guide](docker/README.md) · [Server v3 docs](server-v3/README.md) · [MCP & Orches guide](docs/v3/mcp-guide.md)

<a id="architecture-and-source"></a>

## For developers

Development uses **Node.js ≥ 22.5 (Corepack + Yarn 4), Python 3.12+ (`uv`), Go ≥ 1.24, Xcode 26+ (iOS), and JDK 17 (Android)**. Each subproject installs and tests independently; see the [development guide](docs/development.md) and [AGENTS.md](AGENTS.md).

| What to explore | Start here |
| --- | --- |
| Work-machine host & `anywhere-cli` | [Connector v3](connector-v3/README.md) |
| Control plane backend | [Server v3](server-v3/README.md) |
| Web and desktop clients | [Web v3](web-v3/README.md) · [Desktop v3](desktop-v3/README.md) |
| Native mobile clients | [iOS / iPadOS v3](ios-v3/README.md) · [Android v3](android-v3/README.md) |
| Multi-agent orchestration CLI (Go) | [Orches CLI](orches-cli/README.md) |
| Architecture, contracts & docs | [Documentation index](docs/README.md) · [Contracts](contracts/) · [Changelog](CHANGELOG.md) |

Report issues in [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) or contribute via [Pull Requests](https://github.com/anywhere-labs/Agents-Anywhere/pulls). Include your client version, OS, agent runtime, and reproduction steps, and strip any credentials or secrets from logs.

<a id="cloud-access-and-community"></a>

## Community and feedback

Join the community to share your experience, report problems, or contribute. Scan a code to join WeChat or QQ. Self-hosted accounts are managed by your own administrator.

| WeChat | QQ |
| --- | --- |
| <img src="docs/contact/wechat-beta.png" alt="WeChat community QR code" width="160"> | <img src="docs/contact/qq-beta.png" alt="QQ community QR code" width="160"> |

## License

Released under the [Apache License 2.0](LICENSE). The notice for code previously published under MIT is kept in [NOTICE](NOTICE). By contributing, you agree to license your contribution under the same terms. Third-party code and assets in this repository remain under their own licenses and terms; see [image sources and reproduction](docs/readme-artwork/README.md) for product screenshot and brand-asset notes.
