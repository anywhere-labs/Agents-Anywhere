/* Agents Anywhere v3 Service Worker — offline Web Push delivery & notification click navigation.
 *
 * Intentionally does NOT register a `fetch` handler so Next.js static assets, API calls, and app
 * updates are never trapped behind a stale cache.
 */

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

function safeRelativeUrl(raw) {
  if (typeof raw !== "string") return "/"
  const trimmed = raw.trim()
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) return "/"
  if (trimmed.includes("\\") || trimmed.includes("\0")) return "/"
  return trimmed
}

const SW_DEVICE_PALETTE = ["emerald", "blue", "violet", "amber", "rose", "orange", "green", "crimson"]
const SW_DEVICE_HEX = {
  emerald: "#199e70",
  blue: "#3987e5",
  violet: "#9085e9",
  amber: "#eda100",
  rose: "#e87ba4",
  orange: "#eb6834",
  green: "#22a559",
  crimson: "#e66767",
}

// High-frequency built-in agent marks (subset mirrored from `components/workbench/agent-marks.ts`)
// so background Web Push notifications on Chrome/Edge/Android PWA match the sidebar icon offline.
const SW_AGENT_MARKS = {
  antigravity: {
    vb: [0, 0, 308, 308],
    paths: [
      "M19.6 294.5C30.7 291.2 52.2 272.5 66 254.1C70.3 248.4 78.7 235.6 84.5 225.6C106 189.2 115.2 177.7 128 171.2C146.4 162 169.4 163.4 185.8 175C195.6 181.9 203 191.2 215.6 212.5C237.9 250.1 242.6 256.7 257.9 272.1C276.6 290.7 289.5 297.8 299.8 295.1C304.8 293.7 307.2 291 307.2 286.7C307.2 281.8 305 278.1 296.4 268.8C281.3 252.2 269.3 231.3 259.2 204C251.8 183.9 247.4 169.5 235.6 127C212.5 43.8 193.9 16.3 158 12.5C139 10.5 119.6 20.9 106.3 40.2C93.4 58.9 86.4 77.9 66.6 147.1C46.6 217.3 35 243 11.2 269.2C0.9 280.5-1.6 285.8 0.6 291.5C2.2 295.6 11.1 297 19.6 294.5Z",
    ],
  },
  claude: {
    vb: [0, 0, 125, 125],
    paths: [
      "M54.375 118.75L56.125 111L58.125 101L59.75 93L61.25 83.125L62.125 79.875L62 79.625L61.375 79.75L53.875 90L42.5 105.375L33.5 114.875L31.375 115.75L27.625 113.875L28 110.375L30.125 107.375L42.5 91.5L50 81.625L54.875 76L54.75 75.25H54.5L21.5 96.75L15.625 97.5L13 95.125L13.375 91.25L14.625 90L24.5 83.125L49.125 69.375L49.5 68.125L49.125 67.5H47.875L43.75 67.25L29.75 66.875L17.625 66.375L5.75 65.75L2.75 65.125L0 61.375L0.25 59.5L2.75 57.875L6.375 58.125L14.25 58.75L26.125 59.5L34.75 60L47.5 61.375H49.5L49.75 60.5L49.125 60L48.625 59.5L36.25 51.25L23 42.5L16 37.375L12.25 34.75L10.375 32.375L9.625 27.125L13 23.375L17.625 23.75L18.75 24L23.375 27.625L33.25 35.25L46.25 44.875L48.125 46.375L49 45.875V45.5L48.125 44.125L41.125 31.375L33.625 18.375L30.25 13L29.375 9.75C29.0417 8.625 28.875 7.375 28.875 6L32.75 0.750006L34.875 0L40.125 0.750006L42.25 2.625L45.5 10L50.625 21.625L58.75 37.375L61.125 42.125L62.375 46.375L62.875 47.75H63.75V47L64.375 38L65.625 27.125L66.875 13.125L67.25 9.125L69.25 4.375L73.125 1.87501L76.125 3.25L78.625 6.875L78.25 9.125L76.875 18.75L73.875 33.875L72 44.125H73.125L74.375 42.75L79.5 36L88.125 25.25L91.875 21L96.375 16.25L99.25 14H104.625L108.5 19.875L106.75 26L101.25 33L96.625 38.875L90 47.75L86 54.875L86.375 55.375H87.25L102.125 52.125L110.25 50.75L119.75 49.125L124.125 51.125L124.625 53.125L122.875 57.375L112.625 59.875L100.625 62.25L82.75 66.5L82.5 66.625L82.75 67L90.75 67.75L94.25 68H102.75L118.5 69.125L122.625 71.875L125 75.125L124.625 77.75L118.25 80.875L109.75 78.875L89.75 74.125L83 72.5H82V73L87.75 78.625L98.125 88L111.25 100.125L111.875 103.125L110.25 105.625L108.5 105.375L97 96.625L92.5 92.75L82.5 84.375H81.875V85.25L84.125 88.625L96.375 107L97 112.625L96.125 114.375L92.875 115.5L89.5 114.875L82.25 104.875L74.875 93.5L68.875 83.375L68.25 83.875L64.625 121.625L63 123.5L59.25 125L56.125 122.625L54.375 118.75Z",
    ],
  },
  codex: {
    vb: [0, 0, 100, 100],
    paths: [
      "M38.355 36.52v-9.415c0-.793.297-1.388.99-1.784l18.93-10.902c2.578-1.486 5.65-2.18 8.82-2.18 11.894 0 19.426 9.218 19.426 19.029 0 .694 0 1.486-.1 2.28L66.799 22.05c-1.189-.694-2.379-.694-3.568 0L38.355 36.52Zm44.202 36.67V50.694c0-1.388-.596-2.38-1.785-3.073L55.897 33.15l8.126-4.658c.694-.396 1.289-.396 1.982 0l18.93 10.902c5.452 3.172 9.118 9.91 9.118 16.452 0 7.531-4.46 14.47-11.496 17.344Zm-50.05-19.82-8.127-4.757c-.693-.396-.99-.99-.99-1.784V25.025c0-10.605 8.126-18.633 19.127-18.633 4.163 0 8.028 1.388 11.3 3.865l-19.525 11.3c-1.189.693-1.784 1.684-1.784 3.072v28.74ZM50 63.478l-11.645-6.541V43.062L50 36.522l11.645 6.54v13.875L50 63.477Zm7.483 30.129c-4.163 0-8.028-1.388-11.3-3.865l19.525-11.3c1.189-.693 1.784-1.684 1.784-3.071V46.629l8.226 4.757c.694.396.991.991.991 1.784v21.803c0 10.605-8.226 18.633-19.226 18.633v.001Zm-23.49-22.101-18.93-10.902c-5.45-3.172-9.117-9.91-9.117-16.451 0-7.632 4.559-14.47 11.595-17.344v22.596c0 1.388.595 2.379 1.784 3.072l24.777 14.37-8.126 4.659c-.694.396-1.289.396-1.982 0ZM32.905 87.76c-11.2 0-19.425-8.425-19.425-18.83 0-.794.1-1.587.198-2.38L33.2 77.85c1.189.693 2.379.693 3.568 0l24.876-14.37v9.415c0 .793-.298 1.388-.992 1.784L41.724 85.58c-2.576 1.486-5.649 2.18-8.82 2.18h.001Zm24.579 11.793c11.992 0 22.001-8.523 24.281-19.822C92.864 76.857 100 66.451 100 55.846c0-6.937-2.973-13.676-8.325-18.533.496-2.081.793-4.163.793-6.243 0-14.172-11.496-24.777-24.777-24.777-2.676 0-5.253.396-7.83 1.288C55.401 3.221 49.257.445 42.517.445c-11.992 0-22.001 8.523-24.281 19.822C7.136 23.14 0 33.547 0 44.152c0 6.938 2.973 13.676 8.325 18.533-.496 2.081-.793 4.163-.793 6.243 0 14.172 11.497 24.778 24.777 24.778 2.676 0 5.253-.397 7.83-1.289 4.459 4.36 10.604 7.136 17.344 7.136Z",
    ],
  },
  cursor: {
    vb: [-32.678, -0.003, 532.095, 532.095],
    paths: [
      "M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z",
    ],
  },
  dsh: {
    vb: [0, 0, 50, 50],
    paths: [
      "M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398Z",
    ],
  },
  kimi: {
    vb: [0, 0, 24, 24],
    paths: [
      "M19.514 7.342C19.711 7.862 19.814 8.413 19.816 8.969C19.816 12.494 15.998 14.697 12.946 12.934C11.529 12.116 10.657 10.605 10.657 8.969C10.657 5.646 14.085 3.431 17.115 4.793C15.26 3.373 12.99 2.607 10.655 2.612C4.772 2.614 0.005 7.381 0 13.265C0.002 19.148 4.772 23.918 10.655 23.92C16.538 23.916 21.306 19.147 21.31 13.265C21.312 11.155 20.687 9.095 19.514 7.342ZM14.841 4.666C14.841 8.191 18.657 10.395 21.709 8.632C23.127 7.814 24 6.302 24 4.666C24 1.14 20.184-1.061 17.13 0.699C15.714 1.519 14.841 3.03 14.841 4.666",
    ],
  },
  minimax: {
    vb: [0.857, 0.857, 14.286, 14.286],
    paths: ["M2 3h3l3 5 3-5h3v10h-2V6.5l-4 6-4-6V13H2V3Z"],
  },
  opencode: {
    vb: [0.857, 0.857, 14.286, 14.286],
    paths: ["M13 14H3V2H13V14ZM10.5 4.4H5.5V11.6H10.5V4.4Z"],
    evenOdd: true,
  },
  omp: {
    vb: [0, 0, 120, 120],
    paths: [
      "M11 14H109Q112 14 112 17V29Q112 32 109 32H11Q8 32 8 29V17Q8 14 11 14ZM24 32H42V103Q42 106 39 106H27Q24 106 24 103V32ZM76 32H94V60H76V32Z",
      "M72 66H98Q103 66 103 71V91Q103 96 98 96H72Q67 96 67 91V71Q67 66 72 66ZM76.5 73H79.5Q81 73 81 74.5V87.5Q81 89 79.5 89H76.5Q75 89 75 87.5V74.5Q75 73 76.5 73ZM90.5 73H93.5Q95 73 95 74.5V87.5Q95 89 93.5 89H90.5Q89 89 89 87.5V74.5Q89 73 90.5 73Z",
    ],
    evenOdd: true,
  },
  pi: {
    vb: [-70, -70, 700, 700],
    paths: [
      "M420 280H280V140H0V0H420V280ZM560 560H420V280H560V560ZM140 560H0V140H140V280H280V420H140V560Z",
    ],
  },
  qwen: {
    vb: [0, -0.695, 141.39, 141.39],
    paths: [
      "m140.93 85-16.35-28.33-1.93-3.34 8.66-15a3.323 3.323 0 0 0 0-3.34l-9.62-16.67c-.3-.51-.72-.93-1.22-1.22s-1.07-.45-1.67-.45H82.23l-8.66-15a3.33 3.33 0 0 0-2.89-1.67H51.43c-.59 0-1.17.16-1.66.45-.5.29-.92.71-1.22 1.22L32.19 29.98l-1.92 3.33H12.96c-.59 0-1.17.16-1.66.45-.5.29-.93.71-1.22 1.22L.45 51.66a3.323 3.323 0 0 0 0 3.34l18.28 31.67-8.66 15a3.32 3.32 0 0 0 0 3.34l9.62 16.67c.3.51.72.93 1.22 1.22s1.07.45 1.67.45h36.56l8.66 15a3.35 3.35 0 0 0 2.89 1.67h19.25a3.34 3.34 0 0 0 2.89-1.67l18.28-31.67h17.32c.6 0 1.17-.16 1.67-.45s.92-.71 1.22-1.22l9.62-16.67a3.323 3.323 0 0 0 0-3.34ZM51.44 3.33 61.07 20l-9.63 16.66h76.98l-9.62 16.66H45.67l-11.54-20zM57.21 120H22.58l9.63-16.67h19.25l-38.5-66.67h19.25l9.62 16.67L68.78 100l-11.55 20Zm61.59-33.34-9.62-16.67-38.49 66.67-9.63-16.67 9.63-16.66 26.94-46.67h23.1l17.32 30z",
    ],
  },
  workbuddy: {
    vb: [0, 0, 24, 24],
    paths: [
      "M9.41 6.28C11.41 5.63 12.57 5.46 13.42 5.5C13.75 3.45 14.27 1.65 15.22 1.34C16.17 1.03 17.21 2.27 18.64 5.7C20.38 6.86 21.51 8.87 22.14 11.13C23.25 15.03 21.01 18.49 14.11 20.73C7.22 22.97 3.37 21.49 1.98 17.68C1.15 15.48 0.89 13.2 1.61 11.23C0.75 7.62 0.86 6 1.81 5.7C2.76 5.39 4.24 6.54 5.72 8C6.39 7.47 7.42 6.92 9.41 6.28ZM7.06 10.51L13.81 8.32C15.99 7.61 18.33 8.8 19.04 10.98L19.36 11.98C20.07 14.16 18.88 16.5 16.7 17.21L9.95 19.4C7.77 20.11 5.43 18.92 4.72 16.74L4.39 15.74C3.68 13.56 4.88 11.22 7.06 10.51Z",
      "M8.21 12.76C8.97 12.52 9.79 12.93 10.04 13.7L10.53 15.22C10.78 15.98 10.36 16.8 9.6 17.04C8.84 17.29 8.02 16.88 7.77 16.11L7.28 14.59C7.03 13.83 7.45 13.01 8.21 12.76ZM14.2 10.82C14.96 10.57 15.78 10.99 16.03 11.75L16.52 13.27C16.77 14.03 16.35 14.85 15.59 15.1C14.83 15.35 14.01 14.93 13.77 14.17L13.27 12.65C13.02 11.88 13.44 11.07 14.2 10.82Z",
    ],
    evenOdd: true,
  },
  zcode: {
    vb: [0, 0, 24, 24],
    paths: ["M3 5H10V8H3Z", "M10 5H14L8 19H4Z", "M14 19H21V22H14Z"],
  },
}

function resolveSwAgentMark(agentId) {
  if (typeof agentId !== "string") return null
  const id = agentId.trim().toLowerCase()
  if (!id) return null
  if (Object.prototype.hasOwnProperty.call(SW_AGENT_MARKS, id)) return SW_AGENT_MARKS[id]
  if (id.startsWith("claude")) return SW_AGENT_MARKS.claude
  if (id.startsWith("codex")) return SW_AGENT_MARKS.codex
  if (id.startsWith("zcode") || id === "z-code") return SW_AGENT_MARKS.zcode
  if (id.startsWith("antigravity") || id === "agy") return SW_AGENT_MARKS.antigravity
  if (id.startsWith("dsh") || id === "deepseek" || id === "deepseekharness") return SW_AGENT_MARKS.dsh
  if (id.startsWith("minimax") || id === "mcode") return SW_AGENT_MARKS.minimax
  if (id.startsWith("omp") || id === "oh-my-pi" || id === "ohmypi") return SW_AGENT_MARKS.omp
  if (id.startsWith("workbuddy") || id === "wb") return SW_AGENT_MARKS.workbuddy
  if (id.startsWith("pi-")) return SW_AGENT_MARKS.pi
  return null
}

function resolveSwDeviceHex(deviceId, customColor) {
  if (typeof customColor === "string" && Object.prototype.hasOwnProperty.call(SW_DEVICE_HEX, customColor)) {
    return SW_DEVICE_HEX[customColor]
  }
  if (typeof deviceId !== "string" || !deviceId) return null
  let hash = 0
  for (let i = 0; i < deviceId.length; i++) {
    hash = (hash * 31 + deviceId.charCodeAt(i)) >>> 0
  }
  const id = SW_DEVICE_PALETTE[hash % SW_DEVICE_PALETTE.length]
  return SW_DEVICE_HEX[id] || SW_DEVICE_HEX.blue
}

async function renderSwNotificationIcon(payload) {
  if (typeof OffscreenCanvas === "undefined" || typeof Path2D === "undefined") return "/icon-192.png"
  const agentId = typeof payload.agent_id === "string" && !payload.encrypted ? payload.agent_id.trim() : ""
  const dotHex = resolveSwDeviceHex(payload.device_id, payload.device_color)
  if (!agentId && !dotHex) return "/icon-192.png"

  try {
    const size = 128
    const canvas = new OffscreenCanvas(size, size)
    const ctx = canvas.getContext("2d")
    if (!ctx) return "/icon-192.png"

    // Dark squircle badge matching desktop/web sidebar notifications.
    const r = 28
    ctx.beginPath()
    ctx.moveTo(4 + r, 4)
    ctx.lineTo(124 - r, 4)
    ctx.quadraticCurveTo(124, 4, 124, 4 + r)
    ctx.lineTo(124, 124 - r)
    ctx.quadraticCurveTo(124, 124, 124 - r, 124)
    ctx.lineTo(4 + r, 124)
    ctx.quadraticCurveTo(4, 124, 4, 124 - r)
    ctx.lineTo(4, 4 + r)
    ctx.quadraticCurveTo(4, 4, 4 + r, 4)
    ctx.closePath()
    ctx.fillStyle = "#18181b"
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = "rgba(255,255,255,0.14)"
    ctx.stroke()

    // Draw Agent mark (or initial letter, or `>_` fallback for encrypted notices).
    const mark = resolveSwAgentMark(agentId)
    ctx.save()
    ctx.fillStyle = "#fafafa"
    ctx.strokeStyle = "#fafafa"
    if (mark) {
      const [vx, vy, vw, vh] = mark.vb
      const box = 68
      const scale = Math.min(box / vw, box / vh)
      const ox = (size - vw * scale) / 2 - vx * scale
      const oy = (size - vh * scale) / 2 - vy * scale
      ctx.translate(ox, oy)
      ctx.scale(scale, scale)
      for (const d of mark.paths) {
        const p = new Path2D(d)
        ctx.fill(p, mark.evenOdd ? "evenodd" : "nonzero")
      }
    } else if (agentId) {
      ctx.font = "600 54px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      ctx.fillText(agentId.charAt(0).toUpperCase(), 64, 67)
    } else {
      ctx.translate(28, 28)
      ctx.scale(72 / 64, 72 / 64)
      ctx.lineWidth = 9.5
      ctx.lineCap = "round"
      ctx.lineJoin = "round"
      ctx.stroke(new Path2D("M13.5 14 L28.5 28 L13.5 42"))
      ctx.fillRect(24, 47, 30, 7)
    }
    ctx.restore()

    if (dotHex) {
      ctx.beginPath()
      ctx.arc(96, 96, 15, 0, Math.PI * 2)
      ctx.fillStyle = dotHex
      ctx.fill()
      ctx.lineWidth = 6
      ctx.strokeStyle = "#18181b"
      ctx.stroke()
    }

    const blob = await canvas.convertToBlob({ type: "image/png" })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ""
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return `data:image/png;base64,${btoa(binary)}`
  } catch {
    return "/icon-192.png"
  }
}

const SW_LIVE_ACTIVITY_ONLY_EVENTS = new Set(["started", "progress", "interrupted"])

const SW_PUSH_AUTH_DB = "aa-v3-push-auth"
const SW_PUSH_AUTH_DB_VERSION = 1
const SW_PUSH_AUTH_STORE = "state"
const SW_PUSH_AUTH_KEY = "allowlist"

function getSwIndexedDb() {
  if (self && self.indexedDB) return self.indexedDB
  if (typeof indexedDB !== "undefined") return indexedDB
  return null
}

function readSwPushAllowlist(idb) {
  return new Promise((resolve, reject) => {
    let req
    try {
      req = idb.open(SW_PUSH_AUTH_DB, SW_PUSH_AUTH_DB_VERSION)
    } catch (err) {
      reject(err)
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SW_PUSH_AUTH_STORE)) {
        db.createObjectStore(SW_PUSH_AUTH_STORE)
      }
    }
    req.onerror = () => reject(req.error || new Error("Failed to open push auth IDB"))
    req.onblocked = () => reject(new Error("Push auth IDB open blocked"))
    req.onsuccess = () => {
      const db = req.result
      let settled = false
      const finish = (ok, value) => {
        if (settled) return
        settled = true
        try {
          db.close()
        } catch {
          // Ignore close failures.
        }
        if (ok) resolve(value)
        else reject(value)
      }
      try {
        const tx = db.transaction(SW_PUSH_AUTH_STORE, "readonly")
        const getReq = tx.objectStore(SW_PUSH_AUTH_STORE).get(SW_PUSH_AUTH_KEY)
        getReq.onsuccess = () => finish(true, getReq.result || null)
        getReq.onerror = () => finish(false, getReq.error || new Error("Failed to read push allowlist"))
        tx.onabort = () => finish(false, tx.error || new Error("Push allowlist transaction aborted"))
      } catch (err) {
        finish(false, err)
      }
    }
  })
}

async function getCurrentSwPushEndpoint() {
  try {
    const pm = self.registration && self.registration.pushManager
    if (!pm || typeof pm.getSubscription !== "function") return ""
    const sub = await pm.getSubscription()
    return sub && typeof sub.endpoint === "string" ? sub.endpoint.trim() : ""
  } catch {
    return ""
  }
}

async function isSwPushAuthorized(payload) {
  const idb = getSwIndexedDb()
  if (!idb) {
    // Minimal non-browser unit-test sandboxes without IndexedDB fall through cleanly.
    return true
  }
  let state = null
  try {
    state = await readSwPushAllowlist(idb)
  } catch {
    return false
  }
  if (!state || typeof state !== "object" || !Array.isArray(state.bindings) || state.bindings.length === 0) {
    return false
  }

  const currentEndpoint = await getCurrentSwPushEndpoint()
  const payloadUserId =
    typeof payload.user_id === "string" && payload.user_id.trim()
      ? payload.user_id.trim()
      : typeof payload.account_id === "string" && payload.account_id.trim()
        ? payload.account_id.trim()
        : ""
  const payloadClientId =
    typeof payload.client_id === "string" && payload.client_id.trim() ? payload.client_id.trim() : ""
  const payloadSubVersion =
    typeof payload.subscription_version === "string" && payload.subscription_version.trim()
      ? payload.subscription_version.trim()
      : ""

  const endpointMatches = (binding) => {
    if (!currentEndpoint) return true
    const boundEndpoint =
      typeof binding.endpoint === "string" && binding.endpoint.trim() ? binding.endpoint.trim() : ""
    return !boundEndpoint || boundEndpoint === currentEndpoint
  }

  if (payloadUserId) {
    return state.bindings.some((binding) => {
      if (!binding || typeof binding !== "object") return false
      const bUser = typeof binding.userId === "string" ? binding.userId.trim() : ""
      const bAcct = typeof binding.accountId === "string" ? binding.accountId.trim() : ""
      if (bUser !== payloadUserId && bAcct !== payloadUserId) return false
      if (payloadClientId) {
        const bClient = typeof binding.clientId === "string" ? binding.clientId.trim() : ""
        if (bClient && bClient !== payloadClientId) return false
      }
      const bVer =
        typeof binding.subscriptionVersion === "string" ? binding.subscriptionVersion.trim() : ""
      if (bVer && bVer !== payloadSubVersion) return false
      return endpointMatches(binding)
    })
  }

  if (payloadClientId) {
    return state.bindings.some((binding) => {
      if (!binding || typeof binding !== "object") return false
      const bClient = typeof binding.clientId === "string" ? binding.clientId.trim() : ""
      if (bClient !== payloadClientId) return false
      const bVer =
        typeof binding.subscriptionVersion === "string" ? binding.subscriptionVersion.trim() : ""
      if (bVer && bVer !== payloadSubVersion) return false
      return endpointMatches(binding)
    })
  }

  // Legacy pre-upgrade payload without user_id/client_id: allow only while an authorized
  // legacy binding (lacking subscriptionVersion) remains active on this browser.
  return state.bindings.some((binding) => {
    if (!binding || typeof binding !== "object") return false
    const bVer =
      typeof binding.subscriptionVersion === "string" ? binding.subscriptionVersion.trim() : ""
    return !bVer && endpointMatches(binding)
  })
}

function normalizeRoutePath(rawUrl) {
  try {
    const pathname = new URL(rawUrl, "https://aa.local").pathname
    return pathname
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg)
        } catch {
          return seg
        }
      })
      .join("/")
  } catch {
    return ""
  }
}

self.addEventListener("push", (event) => {
  let payload = {
    title: "Agents Anywhere",
    body: "",
    event_type: "activity",
    url: "/",
    tag: "aa-notification",
    event_id: "",
    silent: undefined,
    encrypted: false,
    device_id: "",
    agent_id: "",
    device_color: "",
  }

  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === "object") {
        payload = { ...payload, ...parsed }
      }
    } catch {
      try {
        const text = event.data.text()
        if (text) payload.body = text
      } catch {
        // Ignore unreadable push body and show generic title.
      }
    }
  }

  const targetUrl = safeRelativeUrl(payload.url)
  const eventType = typeof payload.event_type === "string" ? payload.event_type : "activity"
  if (SW_LIVE_ACTIVITY_ONLY_EVENTS.has(eventType)) {
    return
  }
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Agents Anywhere"
  const body = typeof payload.body === "string" ? payload.body.trim() : ""
  const eventId = typeof payload.event_id === "string" && payload.event_id.trim() ? payload.event_id.trim() : ""
  // Align cross-channel tag with live Web `Notification` (`aa-ev-<event_id>`) so browser/SW never double-pop.
  const tag = eventId
    ? `aa-ev-${eventId}`
    : typeof payload.tag === "string" && payload.tag.trim()
      ? payload.tag.trim()
      : `aa-${eventType}`
  // Honor explicit `payload.silent`; non-blocking questions default to silent unless explicitly `false`.
  const silent = payload.silent === true || (payload.silent !== false && eventType === "question")
  const targetNormPath = normalizeRoutePath(targetUrl)

  event.waitUntil(
    (async () => {
      const authorized = await isSwPushAuthorized(payload)
      if (!authorized) return

      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      })

      // Suppress duplicate OS push when a focused visible tab is already open on the target view.
      const focusedSameView = windowClients.some((client) => {
        if (!client.focused || client.visibilityState !== "visible") return false
        try {
          const clientPath = new URL(client.url).pathname
          if (targetUrl === "/") return true
          if (clientPath === targetUrl) return true
          const clientNormPath = normalizeRoutePath(client.url)
          return Boolean(targetNormPath) && clientNormPath === targetNormPath
        } catch {
          return false
        }
      })
      if (focusedSameView) return

      const icon = await renderSwNotificationIcon(payload)

      await self.registration.showNotification(title, {
        body,
        icon,
        badge: "/icon-192.png",
        tag,
        silent,
        // Chromium rejects `renotify: true` combined with `silent: true`; guard strictly.
        renotify: !silent && (eventType === "approval" || eventType === "error"),
        requireInteraction: eventType === "approval",
        data: {
          url: targetUrl,
          event_type: eventType,
          ...(eventId ? { event_id: eventId } : {}),
          silent,
          agent_id: payload.encrypted ? undefined : payload.agent_id || undefined,
          device_color: payload.device_color || undefined,
        },
      })
    })()
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const targetUrl = safeRelativeUrl(event.notification?.data?.url)

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      })

      for (const client of windowClients) {
        try {
          if ("focus" in client) {
            await client.focus()
          }
          client.postMessage({ type: "aa-notification-navigate", url: targetUrl })
          return
        } catch {
          // Fall through to try next client or open a new window.
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl)
      }
    })()
  )
})
