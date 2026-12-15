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
  windowsBloom,
  macosAgents,
  macosLight,
  macosOrches,
  sentPills,
  iphoneChat,
  iphonePlan,
  iphoneMentionPicker,
  ipadApproval,
  androidChat,
] = await Promise.all(
  [
    "windows-bloom.webp",
    "macos-agents.webp",
    "macos-light.webp",
    "macos-orches.webp",
    "sent-mention-pills.webp",
    "iphone-chat.webp",
    "iphone-plan.webp",
    "iphone-mention-picker.webp",
    "ipad-approval.webp",
    "android-chat.webp",
  ].map(source),
);

const [markClaude, markCodex, markAntigravity, markDeepseek, markPi, markWorkbuddy] =
  await Promise.all(
    ["claude", "codex", "antigravity", "deepseek", "pi", "workbuddy"].map(agentMark),
  );

const css = `
@font-face { font-family:Caveat; src:url(data:font/woff2;base64,${font}); font-weight:400 700; }
* { box-sizing: border-box; }
html, body { margin:0; width:1800px; color:#fff; background:#080808; }
body { font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; -webkit-font-smoothing:antialiased; }
.canvas { position:relative; overflow:hidden; width:1800px; background:#080808; }
.glow { position:absolute; pointer-events:none; border-radius:9999px; filter:blur(120px); opacity:0.35; }
.wordmark { position:absolute; left:96px; top:56px; font:500 44px/1 Caveat; letter-spacing:0; white-space:nowrap; color:#f5f5f7; }
h1 { position:absolute; left:96px; top:146px; margin:0; font-size:80px; font-weight:600; line-height:1.15; letter-spacing:-3px; color:#ffffff; }
h1 span { color:#9c9ca4; }
.sub { position:absolute; left:96px; top:344px; margin:0; font-size:22px; font-weight:400; color:#86868b; letter-spacing:0.2px; }
.agents-box { position:absolute; right:96px; top:152px; width:560px; }
.agents-grid { display:grid; grid-template-columns:1fr 1fr; gap:18px 28px; }
.agent { display:flex; align-items:center; gap:14px; font-size:23px; font-weight:500; line-height:32px; color:#ebebef; white-space:nowrap; }
.agent img { display:block; width:28px; height:28px; object-fit:contain; flex:none; }
.agents-more { margin:20px 0 0; color:#7e7e86; font-size:19px; line-height:1.4; }
.eyebrow { position:absolute; left:80px; top:46px; color:#b4b4bc; font-size:20px; font-weight:500; letter-spacing:2.4px; text-transform:uppercase; }
.kicker { position:absolute; right:80px; top:47px; color:#7c7c85; font-size:19px; font-weight:400; letter-spacing:0.3px; }
.frame-desktop {
  position:absolute;
  overflow:hidden;
  border-radius:18px;
  border:1px solid rgba(255,255,255,0.16);
  background:#0c0c0e;
  box-shadow:0 36px 96px rgba(0,0,0,0.86), 0 0 0 0.5px rgba(255,255,255,0.06) inset;
}
.frame-desktop img { display:block; width:100%; height:auto; }
.frame-desktop-light {
  position:absolute;
  overflow:hidden;
  border-radius:16px;
  border:1px solid rgba(255,255,255,0.28);
  background:#ffffff;
  box-shadow:0 40px 104px rgba(0,0,0,0.88);
}
.frame-desktop-light img { display:block; width:100%; height:auto; }
.frame-phone {
  position:absolute;
  padding:9px;
  border-radius:46px;
  background:linear-gradient(180deg, #252529 0%, #141417 100%);
  border:1.5px solid rgba(255,255,255,0.22);
  box-shadow:0 34px 86px rgba(0,0,0,0.92), 0 1px 0 rgba(255,255,255,0.12) inset;
}
.frame-phone img { display:block; width:100%; height:auto; border-radius:37px; }
.frame-android {
  position:absolute;
  padding:9px;
  border-radius:38px;
  background:linear-gradient(180deg, #242428 0%, #131316 100%);
  border:1.5px solid rgba(255,255,255,0.20);
  box-shadow:0 34px 86px rgba(0,0,0,0.92), 0 1px 0 rgba(255,255,255,0.10) inset;
}
.frame-android img { display:block; width:100%; height:auto; border-radius:30px; }
.frame-ipad {
  position:absolute;
  padding:13px;
  border-radius:32px;
  background:linear-gradient(180deg, #242428 0%, #141417 100%);
  border:1.5px solid rgba(255,255,255,0.18);
  box-shadow:0 36px 96px rgba(0,0,0,0.88);
}
.frame-ipad img { display:block; width:100%; height:auto; border-radius:21px; }
.device-label {
  position:absolute;
  bottom:38px;
  color:#a8a8b2;
  font-size:21px;
  font-weight:500;
  letter-spacing:0.6px;
  text-align:center;
}
.device-label span { color:#6e6e78; font-weight:400; }
.crop-card {
  position:absolute;
  overflow:hidden;
  border-radius:18px;
  border:1px solid rgba(255,255,255,0.20);
  background:#0a0a0c;
  box-shadow:0 36px 96px rgba(0,0,0,0.92);
}
.crop-card-header {
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:11px 18px;
  border-bottom:1px solid rgba(255,255,255,0.08);
  background:rgba(255,255,255,0.03);
  color:#b4b4bc;
  font-size:13px;
  font-weight:500;
  letter-spacing:0.8px;
  text-transform:uppercase;
}
.crop-card-header span { color:#72727c; font-weight:400; text-transform:none; letter-spacing:0.2px; }
.crop-slice {
  position:relative;
  overflow:hidden;
  width:100%;
  background:#0a0a0c;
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

  // 1. Bilingual Hero Posters (Windows 11 Bloom 3-pane Desktop + iPhone 18 Pro Plan Review)
  for (const locale of ["zh", "en"] as const) {
    const title =
      locale === "zh"
        ? "跨设备的<br><span>开源 Agent 工作台。</span>"
        : "An agent workbench.<br><span>Across your devices.</span>";
    const sub =
      locale === "zh"
        ? "本地优先 · 可选端到端加密 · 多 Agent 协同 · 原生模型网关"
        : "Local-first · Optional E2EE · Multi-agent orchestration · Native Model Gateway";
    const more =
      locale === "zh"
        ? "内置 18 款主流 Agent · 支持自定义 ACP / AAP"
        : "18 built-in agents · Custom ACP / AAP";

    await render(
      `readme-hero-${locale}`,
      1240,
      `
      <div class="glow" style="left:160px;top:420px;width:960px;height:620px;background:#1b3b7a;"></div>
      <div class="glow" style="right:60px;top:520px;width:420px;height:520px;background:#2a2438;"></div>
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
      <div class="frame-desktop" style="left:76px;top:430px;width:1360px;">
        <img src="${windowsBloom}" alt="Agents Anywhere desktop three-pane workspace">
      </div>
      <div class="frame-phone" style="right:66px;top:492px;width:332px;">
        <img src="${iphonePlan}" alt="Agents Anywhere iPhone native plan review card">
      </div>
      `,
      locale === "zh" ? "zh-CN" : "en",
    );
  }

  // 2. Desktop Workbench: Dark Multi-Agent Hub + Light macOS 3-Pane Workspace
  await render(
    "readme-workbench",
    1120,
    `
    <div class="glow" style="left:80px;top:140px;width:720px;height:540px;background:#3a281d;opacity:0.28;"></div>
    <div class="glow" style="right:100px;bottom:80px;width:780px;height:520px;background:#263042;opacity:0.32;"></div>
    <div class="eyebrow">DESKTOP WORKBENCH · MACOS · WINDOWS · LINUX</div>
    <div class="kicker">18 Built-in Agents · Native Dark &amp; Light Surfaces</div>
    <div class="frame-desktop" style="left:76px;top:106px;width:1160px;">
      <img src="${macosAgents}" alt="macOS device view managing 18 built-in coding agents">
    </div>
    <div class="frame-desktop-light" style="right:76px;top:352px;width:1120px;">
      <img src="${macosLight}" alt="macOS light-mode three-pane workspace with live preview">
    </div>
    `,
  );

  // 3. Mobile & Tablet Clients: iOS + iPadOS (High-risk Approval) + Android (1:1 Liquid Glass parity)
  await render(
    "readme-mobile",
    1060,
    `
    <div class="glow" style="left:520px;top:240px;width:760px;height:520px;background:#22304a;opacity:0.26;"></div>
    <div class="eyebrow">IOS · IPADOS · ANDROID</div>
    <div class="kicker">Spot the Android — 1:1 calibrated Liquid Glass on both</div>
    <div class="frame-ipad" style="left:395px;top:138px;width:1010px;">
      <img src="${ipadApproval}" alt="iPad Pro workspace with native high-risk command approval card">
    </div>
    <div class="frame-phone" style="left:66px;top:210px;width:296px;">
      <img src="${iphoneChat}" alt="iPhone native Liquid Glass conversation">
    </div>
    <div class="frame-android" style="right:66px;top:210px;width:296px;">
      <img src="${androidChat}" alt="Android native Liquid Glass conversation matching iOS 1:1">
    </div>
    <div class="device-label" style="left:66px;width:296px;">iOS</div>
    <div class="device-label" style="left:395px;width:1010px;">iPadOS</div>
    <div class="device-label" style="right:66px;width:296px;">Android <span>(really.)</span></div>
    `,
  );

  // 4. Orches Multi-Agent Orchestration & Inline @ Cross-Device Mentions
  await render(
    "readme-orches",
    1140,
    `
    <div class="glow" style="left:120px;top:140px;width:760px;height:520px;background:#3f2719;opacity:0.32;"></div>
    <div class="glow" style="right:80px;top:300px;width:480px;height:540px;background:#1e2f4d;opacity:0.32;"></div>
    <div class="eyebrow">ORCHES · @ CROSS-DEVICE COLLABORATION</div>
    <div class="kicker">CLI · MCP · Inline @ Mention Pills</div>
    <div class="frame-desktop" style="left:76px;top:106px;width:1180px;">
      <img src="${macosOrches}" alt="Orches one-click multi-agent orchestration setup on macOS">
    </div>
    <div class="crop-card" style="left:112px;top:724px;width:1080px;">
      <div class="crop-card-header">
        <div>INLINE @ MENTION PILLS · SENT &amp; QUEUED</div>
        <span>Sessions · Files · Projects · Agents · Encrypted Devices</span>
      </div>
      <div class="crop-slice" style="height:118px;">
        <img src="${sentPills}" alt="Sent user message rendered with inline @ mention pills"
             style="position:absolute;left:-410px;top:-64px;width:1520px;height:auto;max-width:none;">
      </div>
      <div class="crop-slice" style="height:208px;border-top:1px solid rgba(255,255,255,0.07);">
        <img src="${sentPills}" alt="Queued tray and live composer with inline @ mention pills"
             style="position:absolute;left:-375px;top:-796px;width:1520px;height:auto;max-width:none;">
      </div>
    </div>
    <div class="frame-phone" style="right:72px;top:174px;width:366px;">
      <img src="${iphoneMentionPicker}" alt="iPhone inline @ cross-session and file mention picker">
    </div>
    `,
  );
} finally {
  await browser.close();
}
