import { AGENT_MARKS, type AgentMark } from "@/components/workbench/agent-marks"
import { DEVICE_COLOR_PALETTE, resolveDeviceColor } from "@/components/workbench/device-status"

/**
 * Exact hex values matching `--series-1..8` in `app/globals.css` (dark-surface high-contrast values)
 * for rasterizing OS notification icons that match the sidebar's Agent + device color dot badge.
 */
export const DEVICE_COLOR_HEX: Readonly<Record<string, string>> = {
  emerald: "#199e70",
  blue: "#3987e5",
  violet: "#9085e9",
  amber: "#eda100",
  rose: "#e87ba4",
  orange: "#eb6834",
  green: "#22a559",
  crimson: "#e66767",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  sky: "#0ea5e9",
  indigo: "#6366f1",
  purple: "#a855f7",
  fuchsia: "#d946ef",
  lime: "#84cc16",
  yellow: "#eab308",
}

export interface NotificationIconSpec {
  agent?: string | null
  agentName?: string | null
  deviceId?: string | null
  deviceColor?: string | null
  isOrches?: boolean
}

const ICON_SIZE = 128
const MAX_CACHE_ENTRIES = 64
const dataUrlCache = new Map<string, string>()

export function resolveAgentMarkForNotification(agent?: string | null): AgentMark | undefined {
  if (!agent) return undefined
  const id = agent.trim().toLowerCase()
  if (!id) return undefined
  if (Object.hasOwn(AGENT_MARKS, id)) return AGENT_MARKS[id]
  if (id.startsWith("claude")) return AGENT_MARKS.claude
  if (id.startsWith("codebuddy") || id === "cbc") return AGENT_MARKS.codebuddy
  if (id.startsWith("codex")) return AGENT_MARKS.codex
  if (id.startsWith("zcode") || id === "z-code") return AGENT_MARKS.zcode
  if (id.startsWith("antigravity") || id === "agy") return AGENT_MARKS.antigravity
  if (id.startsWith("dsh") || id === "deepseek" || id === "deepseekharness") return AGENT_MARKS.dsh
  if (id.startsWith("minimax") || id === "mcode") return AGENT_MARKS.minimax
  if (id.startsWith("omp") || id === "oh-my-pi" || id === "ohmypi") return AGENT_MARKS.omp
  if (id.startsWith("qoder")) return AGENT_MARKS.qoder
  if (id.startsWith("workbuddy") || id === "wb") return AGENT_MARKS.workbuddy
  if (id.startsWith("pi-")) return AGENT_MARKS.pi
  return undefined
}

export function resolveNotificationDeviceColorHex(
  deviceId?: string | null,
  customColorId?: string | null
): { id: string; hex: string } | null {
  if (customColorId) {
    const matched = DEVICE_COLOR_PALETTE.find((c) => c.id === customColorId)
    if (matched) {
      return { id: matched.id, hex: DEVICE_COLOR_HEX[matched.id] ?? DEVICE_COLOR_HEX.blue! }
    }
  }
  if (!deviceId) return null
  const swatch = resolveDeviceColor(deviceId, customColorId)
  return { id: swatch.id, hex: DEVICE_COLOR_HEX[swatch.id] ?? DEVICE_COLOR_HEX.blue! }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function renderInnerMarkSvg(spec: NotificationIconSpec): string {
  const fg = "#fafafa"
  if (spec.isOrches) {
    return `<svg x="28" y="28" width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5"/><path d="M12 8a4 4 0 1 0 4 4"/><circle cx="19" cy="5" r="2" fill="${fg}" stroke="none"/></svg>`
  }

  const mark = resolveAgentMarkForNotification(spec.agent)
  if (mark) {
    const paths = mark.shapes
      .map((shape) => {
        if (typeof shape === "string") {
          return `<path d="${escapeXml(shape)}"/>`
        }
        const attrs = [
          `d="${escapeXml(shape.d)}"`,
          shape.evenOdd ? `fill-rule="evenodd"` : "",
          shape.opacity !== undefined ? `opacity="${shape.opacity}"` : "",
          shape.stroke
            ? `fill="none" stroke="${fg}" stroke-width="${shape.stroke}" stroke-linecap="round" stroke-linejoin="round"`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
        return `<path ${attrs}/>`
      })
      .join("")
    return `<svg x="30" y="30" width="68" height="68" viewBox="${escapeXml(mark.viewBox)}" fill="${fg}">${paths}</svg>`
  }

  if (spec.agent || spec.agentName) {
    const initial = escapeXml((spec.agentName || spec.agent || "?").trim().charAt(0).toUpperCase() || "?")
    return `<svg x="30" y="30" width="68" height="68" viewBox="0 0 24 24"><rect x="1.5" y="1.5" width="21" height="21" rx="6" fill="none" stroke="${fg}" stroke-width="1.9"/><text x="12" y="16.6" text-anchor="middle" font-size="13" font-weight="600" fill="${fg}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">${initial}</text></svg>`
  }

  // Fallback: crisp Agents Anywhere `>_` favicon glyph (for encrypted/device-only alerts).
  return `<svg x="28" y="28" width="72" height="72" viewBox="0 0 64 64"><path d="M13.5 14 L28.5 28 L13.5 42" fill="none" stroke="${fg}" stroke-width="9.5" stroke-linecap="round" stroke-linejoin="round"/><rect x="24" y="47" width="30" height="7" rx="2.5" fill="${fg}"/></svg>`
}

/**
 * Builds a 128x128 SVG mirroring the sidebar's Agent icon + bottom-right colored device dot.
 * Works in both browser and Node environments (pure string output).
 */
export function buildNotificationIconSvg(spec: NotificationIconSpec): string | null {
  const hasAgent = Boolean(spec.isOrches || spec.agent?.trim() || spec.agentName?.trim())
  const color = resolveNotificationDeviceColorHex(spec.deviceId, spec.deviceColor)
  if (!hasAgent && !color) return null

  const innerMark = renderInnerMarkSvg(spec)
  const dotMarkup = color
    ? `<circle cx="96" cy="96" r="15" fill="${color.hex}" stroke="#18181b" stroke-width="6"/>`
    : ""

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}"><rect x="4" y="4" width="120" height="120" rx="28" fill="#18181b" stroke="#ffffff" stroke-opacity="0.14" stroke-width="2"/>${innerMark}${dotMarkup}</svg>`
}

/**
 * Rasterizes the Agent + device color dot badge into a cached 128x128 PNG data URL
 * suitable for Electron `Notification({ icon })` and Web `new Notification({ icon })`.
 */
export async function renderNotificationIconDataUrl(spec: NotificationIconSpec): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null
  const svg = buildNotificationIconSvg(spec)
  if (!svg) return null

  const color = resolveNotificationDeviceColorHex(spec.deviceId, spec.deviceColor)
  const cacheKey = `${spec.isOrches ? "orches" : (spec.agent ?? spec.agentName ?? "").trim().toLowerCase()}|${color?.id ?? ""}`
  const cached = dataUrlCache.get(cacheKey)
  if (cached) return cached

  try {
    const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("failed to decode notification icon SVG"))
      el.src = svgUrl
    })
    const canvas = document.createElement("canvas")
    canvas.width = ICON_SIZE
    canvas.height = ICON_SIZE
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.clearRect(0, 0, ICON_SIZE, ICON_SIZE)
    ctx.drawImage(img, 0, 0, ICON_SIZE, ICON_SIZE)
    const pngUrl = canvas.toDataURL("image/png")
    if (!pngUrl.startsWith("data:image/png;base64,")) return null
    if (dataUrlCache.size >= MAX_CACHE_ENTRIES) {
      const firstKey = dataUrlCache.keys().next().value
      if (firstKey !== undefined) dataUrlCache.delete(firstKey)
    }
    dataUrlCache.set(cacheKey, pngUrl)
    return pngUrl
  } catch {
    return null
  }
}
