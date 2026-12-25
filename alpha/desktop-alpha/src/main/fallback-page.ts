import { getDesktopChannelProfile } from "./channel.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

/**
 * Lightweight built-in diagnostic page served at `app://aa/` whenever `build/web/index.html`
 * (the `web-v3` static export) is not yet built. Lets developers launch `desktop-v3` immediately,
 * inspect `window.aaDesktop` live state, local tunnel readiness, and SAS pairings.
 */
export function fallbackPageHtml(appName: string = getDesktopChannelProfile().appName): string {
  const safeName = escapeHtml(appName);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} v3 Desktop (Host Diagnostic)</title>
  <style>
    :root { color-scheme: dark light; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; }
    body { margin: 0; padding: 52px 28px 28px; background: #000000; color: #fafafa; line-height: 1.5; }
    .wrap { max-width: 860px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 18px; color: #a1a1aa; font-size: 14px; }
    .bar { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
    button { background: #18181b; color: #fafafa; border: 1px solid #27272a; border-radius: 9999px; padding: 8px 16px; cursor: pointer; font-size: 13px; }
    button:hover { background: #27272a; }
    pre { background: #09090b; border: 1px solid #18181b; border-radius: 16px; padding: 16px; overflow: auto; font-size: 12px; color: #d4d4d8; }
    @media (prefers-color-scheme: light) {
      body { background: #ffffff; color: #09090b; }
      p { color: #52525b; }
      button { background: #f4f4f5; color: #09090b; border-color: #e4e4e7; }
      button:hover { background: #e4e4e7; }
      pre { background: #f4f4f5; border-color: #e4e4e7; color: #18181b; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>${safeName} v3 Desktop — 宿主诊断页</h1>
    <p>当前未检测到 <code>web-v3</code> 静态导出（<code>build/web/index.html</code>），正在显示内建宿主诊断页。下方展示 <code>window.aaDesktop</code> 实时状态。</p>
    <div class="bar">
      <button id="refresh">刷新状态</button>
      <button id="start">启动 / 重连 Connector</button>
      <button id="restart">重启 Connector</button>
      <button id="tunnel">刷新本机隧道</button>
    </div>
    <pre id="out">Loading window.aaDesktop...</pre>
  </div>
  <script>
    const out = document.getElementById("out");
    function render(data) {
      out.textContent = JSON.stringify(data, null, 2);
    }
    async function boot() {
      const api = window.aaDesktop;
      if (!api) { render({ error: "window.aaDesktop bridge unavailable" }); return; }
      const state = await api.connector.getState();
      const keychain = await api.secureStore.available();
      render({ version: api.version, platform: api.platform, keychainAvailable: keychain, state });
      api.connector.onState((next) => render({ version: api.version, platform: api.platform, keychainAvailable: keychain, state: next }));
      document.getElementById("refresh").onclick = async () => render(await api.connector.getState());
      document.getElementById("start").onclick = async () => render(await api.connector.start());
      document.getElementById("restart").onclick = async () => render(await api.connector.restart());
      document.getElementById("tunnel").onclick = async () => render(await api.connector.refreshLocalConnection());
    }
    boot().catch((err) => render({ error: String(err) }));
  </script>
</body>
</html>
`;
}
