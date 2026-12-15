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
  windowsBloom,
  macosOrches,
  sentPills,
  iphonePlan,
  iphoneChat,
  iphoneMentionPicker,
  ipadApproval,
  iphoneDuo,
  androidChat,
  androidTablet,
] = await Promise.all(
  [
    "macbook-v3.webp",
    "windows-bloom.webp",
    "macos-orches.webp",
    "sent-mention-pills.webp",
    "iphone-plan-v3.webp",
    "iphone-chat-v3.webp",
    "iphone-mention-picker-v3.webp",
    "ipad-approval-v3.webp",
    "iphone-duo-v3.webp",
    "android-chat.webp",
    "android-tablet-device.webp",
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
.eyebrow { position:absolute; left:80px; top:44px; color:#b4b4bc; font-size:20px; font-weight:500; letter-spacing:2.2px; text-transform:uppercase; }
.kicker { position:absolute; right:80px; top:45px; color:#7c7c85; font-size:19px; font-weight:400; letter-spacing:0.2px; }
.panel {
  position:absolute;
  overflow:hidden;
  border-radius:14px;
  border:1px solid rgba(255,255,255,0.14);
  background:#0a0a0c;
  box-shadow:0 24px 70px rgba(0,0,0,0.65);
}
.panel-header {
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:10px 18px;
  border-bottom:1px solid rgba(255,255,255,0.08);
  background:rgba(255,255,255,0.025);
  color:#b4b4bc;
  font-size:13px;
  font-weight:500;
  letter-spacing:0.8px;
  text-transform:uppercase;
}
.panel-header span { color:#72727c; font-weight:400; text-transform:none; letter-spacing:0.2px; }
.crop-slice {
  position:relative;
  overflow:hidden;
  width:100%;
  background:#0a0a0c;
}
.device-label {
  position:absolute;
  color:#a8a8b2;
  font-size:21px;
  font-weight:500;
  letter-spacing:0.6px;
  text-align:center;
}
.device-label span { color:#6e6e78; font-weight:400; }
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

  // 1. Bilingual Hero Posters: MacBook Pro M5 14" Space Black + iPhone (Apple Device Family)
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
      <img src="${macbook}" alt="Desktop workbench on MacBook Pro"
           style="position:absolute;left:50px;top:430px;width:1360px;">
      <img src="${iphonePlan}" alt="Plan review on iPhone"
           style="position:absolute;right:78px;top:604px;width:292px;filter:drop-shadow(0 24px 32px rgba(0,0,0,0.75));">
      `,
      locale === "zh" ? "zh-CN" : "en",
    );
  }

  // 2. Desktop Workbench: Clean, unobstructed full-width Windows 11 Bloom workspace (zero overlap, zero fake bezel)
  await render(
    "readme-workbench",
    1080,
    `
    <div class="eyebrow">WINDOWS / DESKTOP WORKBENCH</div>
    <div class="kicker">macOS · Windows · Linux · 18 Built-in Agents</div>
    <div class="panel" style="left:80px;top:102px;width:1640px;">
      <img src="${windowsBloom}" alt="Windows 11 three-pane Agents Anywhere workbench" style="width:100%;">
    </div>
    `,
  );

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

  // 4. Orches & Inline @ Mentions: Clean 2-column non-overlapping layout + Official Apple iPhone bezel
  await render(
    "readme-orches",
    1120,
    `
    <div class="eyebrow">ORCHES · @ CROSS-DEVICE COLLABORATION</div>
    <div class="kicker">CLI · MCP · Inline @ Mention Pills</div>
    <div class="panel" style="left:80px;top:106px;width:1264px;height:604px;">
      <img src="${macosOrches}" alt="Orches one-click multi-agent orchestration setup on macOS"
           style="width:1264px;height:auto;">
    </div>
    <div class="panel" style="left:80px;top:734px;width:1264px;">
      <div class="panel-header">
        <div>INLINE @ MENTION PILLS · SENT &amp; QUEUED</div>
        <span>Sessions · Files · Projects · Agents · Encrypted Devices</span>
      </div>
      <div class="crop-slice" style="height:118px;">
        <img src="${sentPills}" alt="Sent user message rendered with inline @ mention pills"
             style="position:absolute;left:-320px;top:-64px;width:1520px;height:auto;max-width:none;">
      </div>
      <div class="crop-slice" style="height:208px;border-top:1px solid rgba(255,255,255,0.07);">
        <img src="${sentPills}" alt="Queued tray and live composer with inline @ mention pills"
             style="position:absolute;left:-280px;top:-796px;width:1520px;height:auto;max-width:none;">
      </div>
    </div>
    <img src="${iphoneMentionPicker}" alt="iPhone inline @ cross-session and file mention picker"
         style="position:absolute;right:74px;top:248px;width:326px;filter:drop-shadow(0 24px 32px rgba(0,0,0,0.75));">
    `,
  );
} finally {
  await browser.close();
}
