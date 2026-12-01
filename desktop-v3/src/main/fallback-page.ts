/**
 * Lightweight built-in diagnostic page served at `app://aa/` whenever `build/web/index.html`
 * (the `web-v3` static export) is not yet built. Lets developers launch `desktop-v3` immediately,
 * inspect `window.aaDesktop` live state, local tunnel readiness, and SAS pairings.
 */
export function fallbackPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agents Anywhere v3 Desktop (Host Diagnostic)</title>
  <style>
    :root { color-scheme: dark; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; }
    body { margin: 0; padding: 28px; background: #0b0d12; color: #e6eaf2; line-height: 1.5; }
    .wrap { max-width: 860px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 18px; color: #9aa4b6; font-size: 14px; }
    .bar { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
    button { background: #1e293b; color: #e6eaf2; border: 1px solid #334155; border-radius: 8px; padding: 8px 14px; cursor: pointer; font-size: 13px; }
    button:hover { background: #2b3a52; }
    pre { background: #111520; border: 1px solid #222a3a; border-radius: 10px; padding: 16px; overflow: auto; font-size: 12px; color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Agents Anywhere v3 Desktop — 宿主诊断页</h1>
    <p>当前未检测到 <code>web-v3</code> 静态导出（<code>build/web/index.html</code>），正在显示内建宿主诊断页。下方展示 <code>window.aaDesktop</code> 实时状态。</p>
    <div class="bar">
      <button id="refresh">刷新状态</button>
      <button id="start">启动 / 重连 Connector</button>
      <button id="stop">停止 / 断开 Connector</button>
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
      document.getElementById("stop").onclick = async () => render(await api.connector.stop());
      document.getElementById("tunnel").onclick = async () => render(await api.connector.refreshLocalConnection());
    }
    boot().catch((err) => render({ error: String(err) }));
  </script>
</body>
</html>
`;
}
