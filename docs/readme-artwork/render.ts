import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);

// Offline composition of real v3 product captures; no server or runtime is started.
const root = import.meta.dirname;
const output = resolve(root, "../images");
const preview = resolve(root, "preview");
await mkdir(output, { recursive: true });
await mkdir(preview, { recursive: true });

function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    return require(resolve(root, "../../web-v3/node_modules/playwright-core"));
  }
}

async function encodeWebp(pngBuffer: Buffer, outPath: string) {
  try {
    const sharp = require("sharp");
    await sharp(pngBuffer).webp({ quality: 90, effort: 6 }).toFile(outPath);
    return;
  } catch {
    const tmp = `${outPath}.tmp.png`;
    await writeFile(tmp, pngBuffer);
    try {
      execFileSync("cwebp", ["-quiet", "-q", "90", "-m", "6", tmp, "-o", outPath]);
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
}

async function source(name: string) {
  const data = await readFile(resolve(root, "sources", name));
  return `data:image/webp;base64,${data.toString("base64")}`;
}

async function agentMark(name: string) {
  const data = await readFile(resolve(root, "sources/agents", `${name}.svg`));
  return `data:image/svg+xml;base64,${data.toString("base64")}`;
}

const font = (await readFile(resolve(root, "sources/caveat.woff2"))).toString("base64");

const [
  macbook,
  iphoneChat,
  iphoneMentionPicker,
  ipadApproval,
  iphoneDuo,
  androidChat,
  androidTablet,
] = await Promise.all(
  [
    "macbook-v3.webp",
    "iphone-chat-v3.webp",
    "iphone-mention-picker-v3.webp",
    "ipad-approval-v3.webp",
    "iphone-duo-v3.webp",
    "android-chat.webp",
    "android-tablet-device.webp",
  ].map(source),
);

const [
  markClaude,
  markCodex,
  markAntigravity,
  markDeepseek,
  markPi,
  markWorkbuddy,
  markOmp,
  markOpencode,
  markCursor,
  markCopilot,
  markQoder,
  markCodebuddy,
  markQwen,
  markKimi,
  markMinimax,
  markKilo,
  markGoose,
  markAmp,
  markAuggie,
] = await Promise.all(
  [
    "claude",
    "codex",
    "antigravity",
    "deepseek",
    "pi",
    "workbuddy",
    "omp",
    "opencode",
    "cursor",
    "copilot",
    "qoder",
    "codebuddy",
    "qwen",
    "kimi",
    "minimax",
    "kilo",
    "goose",
    "amp",
    "auggie",
  ].map(agentMark),
);

const css = `
@font-face { font-family:Caveat; src:url(data:font/woff2;base64,${font}); font-weight:400 700; }
* { box-sizing: border-box; }
html, body { margin:0; width:1800px; color:#fff; background:#080808; }
body { font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; -webkit-font-smoothing:antialiased; }
.canvas { position:relative; overflow:hidden; width:1800px; background:#080808; }
img { display:block; height:auto; }
.wordmark { position:absolute; left:96px; top:56px; font:500 46px/1 Caveat; letter-spacing:0; white-space:nowrap; color:#f5f5f7; }
h1 { position:absolute; left:96px; top:146px; margin:0; font-size:80px; font-weight:600; line-height:1.15; letter-spacing:-3px; color:#ffffff; }
h1 span { color:#9c9ca4; }
.sub { position:absolute; left:96px; top:344px; margin:0; font-size:21px; font-weight:400; color:#86868b; letter-spacing:0.2px; }
.agents-box { position:absolute; right:96px; top:152px; width:560px; }
.agents-grid { display:grid; grid-template-columns:1fr 1fr; gap:18px 28px; }
.agent { display:flex; align-items:center; gap:14px; font-size:23px; font-weight:500; line-height:32px; color:#ebebef; white-space:nowrap; }
.agent img { width:28px; height:28px; object-fit:contain; flex:none; }
.agents-more { margin:20px 0 0; color:#7e7e86; font-size:19px; line-height:1.4; }
.hero-cta-wrap {
  position:absolute;
  left:1272px;
  right:72px;
  top:422px;
  height:224px;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
}
.hero-cta-hint {
  margin:0 0 14px;
  color:#8c8c96;
  font-size:16.5px;
  font-weight:400;
  letter-spacing:0.2px;
  white-space:nowrap;
}
.hero-cta-btn {
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:14px;
  min-width:356px;
  height:82px;
  padding:0 52px;
  border-radius:999px;
  background:#ffffff;
  color:#09090b;
  font-size:28px;
  font-weight:600;
  letter-spacing:-0.4px;
  white-space:nowrap;
}
.hero-cta-platforms {
  margin:18px 0 0;
  display:flex;
  align-items:center;
  justify-content:center;
  gap:24px;
  color:#8c8c96;
  font-size:16.5px;
  font-weight:400;
}
.hero-cta-platform {
  display:inline-flex;
  align-items:center;
  gap:7px;
}
.hero-cta-sub {
  margin:8px 0 0;
  color:#666670;
  font-size:15.5px;
  font-weight:400;
  letter-spacing:0.3px;
}
.eyebrow { position:absolute; left:80px; top:44px; color:#b4b4bc; font-size:20px; font-weight:500; letter-spacing:2.2px; text-transform:uppercase; }
.kicker { position:absolute; right:80px; top:45px; color:#7c7c85; font-size:19px; font-weight:400; letter-spacing:0.2px; }
.device-label {
  position:absolute;
  color:#a8a8b2;
  font-size:21px;
  font-weight:500;
  letter-spacing:0.6px;
  text-align:center;
}
.device-label span { color:#6e6e78; font-weight:400; }
.eco-split {
  position:absolute;
  inset:0;
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:72px 104px;
  gap:116px;
}
.eco-icons {
  display:grid;
  grid-template-columns:repeat(5, 1fr);
  gap:48px 58px;
  width:656px;
  flex:none;
  align-items:center;
  justify-items:center;
}
.eco-icons img {
  width:46px;
  height:46px;
  object-fit:contain;
  opacity:0.94;
}
.eco-dots {
  display:flex;
  align-items:center;
  justify-content:center;
  width:46px;
  height:46px;
}
.eco-copy {
  flex:1;
  min-width:0;
  display:flex;
  flex-direction:column;
  justify-content:center;
}
.eco-title {
  margin:0;
  font-size:70px;
  font-weight:600;
  line-height:1.15;
  letter-spacing:-2.6px;
  color:#ffffff;
}
.eco-title span { color:#9c9ca4; }
.eco-desc {
  margin:28px 0 0;
  font-size:21.5px;
  font-weight:400;
  line-height:1.7;
  color:#8a8a94;
  letter-spacing:0.1px;
}
.eco-desc strong { color:#ebebef; font-weight:500; }
.eco-protos {
  margin:28px 0 0;
  color:#6c6c76;
  font-size:18px;
  font-weight:500;
  letter-spacing:1.2px;
}
.orches-split {
  position:absolute;
  inset:0;
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:54px 128px 54px 104px;
  gap:104px;
}
.orches-copy {
  flex:1;
  min-width:0;
  max-width:1040px;
  display:flex;
  flex-direction:column;
  justify-content:center;
}
.orches-eyebrow {
  margin:0 0 18px;
  color:#7e7e88;
  font-size:16px;
  font-weight:600;
  letter-spacing:2.8px;
  text-transform:uppercase;
}
.orches-divider {
  width:100%;
  height:1px;
  margin:44px 0 36px;
  background:rgba(255,255,255,0.09);
}
.orches-points {
  display:grid;
  grid-template-columns:repeat(3, 1fr);
  gap:38px;
}
.orches-point h3 {
  margin:0 0 10px;
  font-size:19.5px;
  font-weight:600;
  line-height:1.35;
  color:#f0f0f4;
  letter-spacing:-0.2px;
}
.orches-point p {
  margin:0;
  font-size:16.5px;
  font-weight:400;
  line-height:1.65;
  color:#7e7e88;
}
.orches-phone {
  flex:none;
  width:344px;
  height:auto;
}
`;

const { chromium } = loadPlaywright();
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || (existsSync(chrome) ? chrome : undefined),
});

try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  await page.route("**/*", (route: { abort: () => Promise<void> }) => route.abort());

  async function render(name: string, height: number, body: string, language = "en") {
    const html = `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><style>${css}</style></head><body><main class="canvas" style="height:${height}px">${body}</main></body></html>`;
    await page.setViewportSize({ width: 1800, height });
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((image) => image.decode()));
    });
    const invalid = await page
      .locator("img")
      .evaluateAll((images: Element[]) =>
        images.some(
          (image) =>
            !(image instanceof HTMLImageElement) || !image.complete || image.naturalWidth === 0,
        ),
      );
    if (invalid) throw new Error(`Missing source image in ${name}`);
    const screenshot: Buffer = await page.screenshot({ type: "png" });
    await encodeWebp(screenshot, resolve(output, `${name}.webp`));
    await writeFile(resolve(preview, `${name}.html`), html);
    console.log(`${name}.webp: 1800 × ${height}`);
  }

  // 1. Bilingual Hero Posters: MacBook Pro M5 14" Space Black + iPhone Duo Star White (Apple Device Family)
  for (const locale of ["zh", "en"] as const) {
    const title =
      locale === "zh"
        ? "跨设备的<br><span>开源 Agent 工作台。</span>"
        : "An agent workbench.<br><span>Across your devices.</span>";
    const sub =
      locale === "zh"
        ? "本地执行 · 本地直连与可选端到端加密 · 多 Agent 协同 · 原生模型网关"
        : "Runs locally · Local Direct & optional E2EE · Multi-agent orchestration · Model Gateway";
    const more =
      locale === "zh"
        ? "内置 19 款主流 Agent · 支持任意 ACP / AAP"
        : "19 built-in agents · Any ACP / AAP agent";
    const ctaHint =
      locale === "zh"
        ? "点击图片任意位置前往官网下载"
        : "Click anywhere on this image to download";
    const cta = locale === "zh" ? "立即下载" : "Download Now";
    const ctaSub = "agents-anywhere.com";

    await render(
      `readme-hero-${locale}`,
      1290,
      `
      <div class="wordmark">Agents Anywhere</div>
      <h1>${title}</h1>
      <p class="sub">${sub}</p>
      <div class="agents-box">
        <div class="agents-grid">
          <div class="agent"><img src="${markClaude}" alt="Claude Code">Claude Code</div>
          <div class="agent"><img src="${markCodex}" alt="Codex">Codex</div>
          <div class="agent"><img src="${markAntigravity}" alt="Antigravity">Antigravity</div>
          <div class="agent"><img src="${markDeepseek}" alt="DeepSeek Harness">DeepSeek Harness</div>
          <div class="agent"><img src="${markPi}" alt="Pi">Pi</div>
          <div class="agent"><img src="${markWorkbuddy}" alt="WorkBuddy">WorkBuddy</div>
        </div>
        <p class="agents-more">${more}</p>
      </div>
      <div class="hero-cta-wrap">
        <p class="hero-cta-hint">${ctaHint}</p>
        <div class="hero-cta-btn">
          <span>${cta}</span>
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 19h14"/></svg>
        </div>
        <div class="hero-cta-platforms">
          <span class="hero-cta-platform"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.64-.78 1.08-1.86.96-2.94-.93.04-2.06.62-2.72 1.4-.58.68-1.1 1.79-.96 2.84 1.04.08 2.09-.52 2.72-1.3"/></svg>Apple</span>
          <span class="hero-cta-platform"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M2 3.5h9.2v8H2v-8Zm10.8 0H22v8h-9.2v-8ZM2 13h9.2v7.5H2V13Zm10.8 0H22v7.5h-9.2V13Z"/></svg>Windows</span>
          <span class="hero-cta-platform"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.29-.15-.65-.06-.83.22l-1.88 3.24a11.46 11.46 0 0 0-8.94 0L5.65 5.67c-.19-.28-.54-.37-.83-.22-.3.16-.42.54-.26.85l1.84 3.18C3.25 11.18 1.15 14.3 1 18h22c-.15-3.7-2.25-6.82-5.4-8.52ZM7 15.25a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm10 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Z"/></svg>Android</span>
        </div>
        <p class="hero-cta-sub">${ctaSub} ↗</p>
      </div>
      <img src="${macbook}" alt="Desktop workbench on MacBook Pro"
           style="position:absolute;left:28px;top:424px;width:1320px;">
      <img src="${iphoneDuo}" alt="Unfolded workspace on iPhone Duo"
           style="position:absolute;right:40px;top:658px;width:784px;">
      `,
      locale === "zh" ? "zh-CN" : "en",
    );
  }

  // 2. Clean 19 Built-in Agents Grid (5 × 4 = 19 agents + ••• on left, editorial copy on right)
  const ecosystemAgents: Array<{ name: string; mark: string }> = [
    { name: "Claude Code", mark: markClaude },
    { name: "Codex", mark: markCodex },
    { name: "Antigravity", mark: markAntigravity },
    { name: "DeepSeek Harness", mark: markDeepseek },
    { name: "Pi", mark: markPi },
    { name: "WorkBuddy", mark: markWorkbuddy },
    { name: "Oh My Pi", mark: markOmp },
    { name: "OpenCode", mark: markOpencode },
    { name: "Cursor", mark: markCursor },
    { name: "GitHub Copilot", mark: markCopilot },
    { name: "Qoder", mark: markQoder },
    { name: "CodeBuddy", mark: markCodebuddy },
    { name: "Qwen Code", mark: markQwen },
    { name: "Kimi Code", mark: markKimi },
    { name: "MiniMax Code", mark: markMinimax },
    { name: "Kilo Code", mark: markKilo },
    { name: "Goose", mark: markGoose },
    { name: "Amp", mark: markAmp },
    { name: "Auggie", mark: markAuggie },
  ];

  for (const locale of ["zh", "en"] as const) {
    const isZh = locale === "zh";
    const headline = isZh
      ? "一个工作台，<br><span>驱动全部编码 Agent。</span>"
      : "One workbench.<br><span>Every coding agent.</span>";
    const desc = isZh
      ? "内置兼容 <strong>19 款</strong>主流编码 Agent，开箱自动发现、一键安装与更新。<br>同时兼容更多支持 <strong>ACP v1 / v2</strong> 的 Agent，并原生兼容 <strong>AAP</strong> 协议。"
      : "Built-in support for <strong>19 coding agents</strong> — auto-discovery, install &amp; updates.<br>Also supports additional <strong>ACP v1 &amp; v2</strong> agents and the <strong>AAP</strong> protocol.";

    const iconsHtml = [
      ...ecosystemAgents.map((a) => `<img src="${a.mark}" alt="${a.name}">`),
      `<div class="eco-dots" aria-label="More agents"><svg width="36" height="36" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="7" cy="18" r="3.2" fill="#8e8e98"/><circle cx="18" cy="18" r="3.2" fill="#8e8e98"/><circle cx="29" cy="18" r="3.2" fill="#8e8e98"/></svg></div>`,
    ].join("");

    await render(
      `readme-agents-${locale}`,
      560,
      `
      <div class="eco-split">
        <div class="eco-icons">${iconsHtml}</div>
        <div class="eco-copy">
          <h2 class="eco-title">${headline}</h2>
          <p class="eco-desc">${desc}</p>
          <p class="eco-protos">ACP v1 · ACP v2 · AAP</p>
        </div>
      </div>
      `,
      isZh ? "zh-CN" : "en",
    );
  }

  // 3. Mobile, Tablet & Foldable Clients:
  //    Row 1: Official Apple iPhone + clean unframed Android phone (side by side) + Official Apple iPad Pro
  //    Row 2: Official Apple iPhone Duo (Star White) + clean unframed Android Tablet
  await render(
    "readme-mobile",
    1618,
    `
    <div class="eyebrow">IOS · IPADOS · IPHONE DUO · ANDROID</div>
    <div class="kicker">Phone · Tablet · Foldable</div>
    <img src="${iphoneChat}" alt="iPhone native Liquid Glass conversation"
         style="position:absolute;left:69px;top:175px;width:294px;filter:drop-shadow(0 18px 28px rgba(0,0,0,0.65));">
    <img src="${androidChat}" alt="Android phone native Liquid Glass conversation"
         style="position:absolute;left:395px;top:176px;width:274px;border-radius:24px;box-shadow:0 0 0 1px rgba(255,255,255,0.22), 0 18px 28px rgba(0,0,0,0.65);">
    <img src="${ipadApproval}" alt="iPad Pro workspace with native high-risk command approval card"
         style="position:absolute;left:725px;top:120px;width:1006px;">
    <div class="device-label" style="left:69px;top:866px;width:294px;">iPhone</div>
    <div class="device-label" style="left:395px;top:866px;width:274px;">Android</div>
    <div class="device-label" style="left:725px;top:866px;width:1006px;">iPad</div>

    <img src="${iphoneDuo}" alt="iPhone Duo unfolded split workspace inside official Apple Star White bezel"
         style="position:absolute;left:69px;top:954px;width:768px;filter:drop-shadow(0 20px 32px rgba(0,0,0,0.7));">
    <img src="${androidTablet}" alt="Android tablet split workspace showing multi-agent device management"
         style="position:absolute;right:69px;top:974px;width:830px;border-radius:22px;box-shadow:0 0 0 1px rgba(255,255,255,0.22), 0 20px 32px rgba(0,0,0,0.7);">
    <div class="device-label" style="left:69px;top:1538px;width:768px;">iPhone Duo</div>
    <div class="device-label" style="right:69px;top:1538px;width:830px;">Android Tablet</div>
    `,
  );

  // 4. Bilingual Orches & Inline @ Mentions: Clean borderless editorial left + Official Apple iPhone right
  for (const locale of ["zh", "en"] as const) {
    const isZh = locale === "zh";
    const headline = isZh
      ? "让你的 Agent，<br><span>彼此分工与接力。</span>"
      : "Let your agents<br><span>work together.</span>";
    const desc = isZh
      ? "在任意对话中输入 <strong>@</strong>，即可引用其他会话、项目、文件或工作电脑；<br>配合零依赖 <strong>orches CLI</strong> 与 <strong>MCP</strong>，让不同设备上的编码 Agent 协同工作。"
      : "Type <strong>@</strong> in any chat to reference another session, project, file, or computer.<br>Backed by the zero-dependency <strong>orches CLI</strong> and <strong>MCP</strong> across all your machines.";
    const points = isZh
      ? [
          {
            title: "@ 跨对话引用",
            body: "在输入框直接 @ 其他对话、项目或文件，将上下文交接给下一位 Agent。",
          },
          {
            title: "跨设备分工与测试",
            body: "向另一台在线电脑派发任务、跑测试或审阅代码，完成后自动带回结果。",
          },
          {
            title: "CLI 与 MCP 即装即用",
            body: "桌面端一键启用 orches 与 Skill，支持本机直连与跨设备加密通道。",
          },
        ]
      : [
          {
            title: "Inline @ mentions",
            body: "Reference any session, project, agent, or file from your desktop or mobile composer.",
          },
          {
            title: "Cross-device handoffs",
            body: "Dispatch builds, tests, or reviews to another connected machine and bring results back.",
          },
          {
            title: "CLI & MCP ready",
            body: "One-click setup with synced Agent Skills — direct local fast-path on-device, encrypted across machines.",
          },
        ];

    const pointsHtml = points
      .map(
        (point) => `
          <div class="orches-point">
            <h3>${point.title}</h3>
            <p>${point.body}</p>
          </div>
        `,
      )
      .join("");

    await render(
      `readme-orches-${locale}`,
      820,
      `
      <div class="orches-split">
        <div class="orches-copy">
          <p class="orches-eyebrow">ORCHES · @ COLLABORATION</p>
          <h2 class="eco-title">${headline}</h2>
          <p class="eco-desc">${desc}</p>
          <div class="orches-divider"></div>
          <div class="orches-points">${pointsHtml}</div>
        </div>
        <img class="orches-phone" src="${iphoneMentionPicker}" alt="iPhone inline @ cross-session and file mention picker">
      </div>
      `,
      isZh ? "zh-CN" : "en",
    );
  }
} finally {
  await browser.close();
}
