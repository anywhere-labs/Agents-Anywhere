/**
 * Strict, zero-dependency monochrome SVG -> `AgentMark` compiler & validator.
 *
 * Security & design invariants:
 * - Rejects `<script>`, `<foreignObject>`, `<image>`, `<use>`, `<text>`, `<style>`,
 *   `javascript:`, `data:`, external URLs (`http://` / `https://`), and `on*=` attributes.
 * - Accepts ONLY pure SVG geometric primitives (`<path>`, `<circle>`, `<ellipse>`, `<rect>`,
 *   `<line>`, `<polygon>`, `<polyline>`), normalizing them into `AgentMark { viewBox, shapes }`.
 * - Strips all colors so icons render cleanly in `currentColor` across Dark/Light themes on
 *   Web, Desktop, iOS (`SVGPathParser`), Android (Compose `PathParser`), and HarmonyOS (`Path2D`).
 * - Enforces hard limits on shape count (`<= 64`) and serialized JSON size (`<= 8192` bytes).
 */

import { createHash } from "node:crypto";

import type { AgentMark, AgentMarkShape, CompiledAgentMark } from "./types.js";

export const MAX_AGENT_MARK_SHAPES = 64;
export const MAX_AGENT_MARK_BYTES = 8_192;
export const MAX_RAW_SVG_BYTES = 32_768;

const PATH_DATA_RE = /^[0-9a-zA-Z.,\s+-]+$/;
const FORBIDDEN_SVG_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /<\s*script\b/i, reason: "SVG must not contain <script>" },
  { pattern: /<\s*foreignObject\b/i, reason: "SVG must not contain <foreignObject>" },
  { pattern: /<\s*image\b/i, reason: "SVG must not contain raster <image>" },
  { pattern: /<\s*use\b/i, reason: "SVG must not contain <use> references" },
  { pattern: /<\s*text\b/i, reason: "SVG must not contain <text> (convert text to vector paths)" },
  { pattern: /<\s*style\b/i, reason: "SVG must not contain <style> blocks" },
  { pattern: /\bon[a-z]+\s*=/i, reason: "SVG must not contain inline event handlers" },
  { pattern: /\bjavascript\s*:/i, reason: "SVG must not contain javascript: URIs" },
  { pattern: /\bdata\s*:/i, reason: "SVG must not contain data: URIs" },
  { pattern: /\bhttps?:\/\//i, reason: "SVG must not reference external URLs" },
];

export class IconValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IconValidationError";
  }
}

function parseViewBox(raw: string): string {
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new IconValidationError(`Invalid SVG viewBox: "${raw}"`);
  }
  const [x, y, w, h] = parts as [number, number, number, number];
  if (w <= 0 || h <= 0) {
    throw new IconValidationError(`SVG viewBox width and height must be positive: "${raw}"`);
  }
  return `${x} ${y} ${w} ${h}`;
}

function parseAttributes(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tagContent)) !== null) {
    const key = match[1]!.toLowerCase();
    attrs[key] = (match[2] ?? match[3] ?? "").trim();
  }
  return attrs;
}

function numAttr(attrs: Record<string, string>, key: string, fallback = 0): number {
  const raw = attrs[key];
  if (raw === undefined || raw === "") return fallback;
  const val = Number(raw);
  if (!Number.isFinite(val)) {
    throw new IconValidationError(`Invalid numeric attribute ${key}="${raw}"`);
  }
  return val;
}

function circleToPath(cx: number, cy: number, r: number): string {
  if (r <= 0) throw new IconValidationError("SVG <circle> radius must be positive");
  return `M${cx - r} ${cy}A${r} ${r} 0 1 0 ${cx + r} ${cy}A${r} ${r} 0 1 0 ${cx - r} ${cy}Z`;
}

function ellipseToPath(cx: number, cy: number, rx: number, ry: number): string {
  if (rx <= 0 || ry <= 0) throw new IconValidationError("SVG <ellipse> radii must be positive");
  return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
}

function rectToPath(x: number, y: number, w: number, h: number, rxRaw: number, ryRaw: number): string {
  if (w <= 0 || h <= 0) throw new IconValidationError("SVG <rect> width and height must be positive");
  const rx = Math.min(w / 2, Math.max(0, rxRaw || ryRaw));
  const ry = Math.min(h / 2, Math.max(0, ryRaw || rxRaw));
  if (rx === 0 && ry === 0) {
    return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
  }
  return [
    `M${x + rx} ${y}`,
    `H${x + w - rx}`,
    `A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}`,
    `V${y + h - ry}`,
    `A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}`,
    `H${x + rx}`,
    `A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}`,
    `V${y + ry}`,
    `A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`,
  ].join("");
}

function pointsToPath(pointsRaw: string, close: boolean): string {
  const nums = pointsRaw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (nums.length < 4 || nums.length % 2 !== 0 || nums.some((n) => !Number.isFinite(n))) {
    throw new IconValidationError(`Invalid SVG points attribute: "${pointsRaw}"`);
  }
  const cmds: string[] = [`M${nums[0]} ${nums[1]}`];
  for (let i = 2; i < nums.length; i += 2) {
    cmds.push(`L${nums[i]} ${nums[i + 1]}`);
  }
  if (close) cmds.push("Z");
  return cmds.join("");
}

const INHERITABLE_GROUP_ATTRS = [
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "fill-rule",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
] as const;

const NON_RENDERED_SVG_BLOCK_RES: readonly RegExp[] = [
  /<(defs|clipPath|mask|title|desc|metadata|symbol|pattern|marker|linearGradient|radialGradient|filter)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
  /<(defs|clipPath|mask|title|desc|metadata|symbol|pattern|marker|linearGradient|radialGradient|filter)\b[^>]*\/>/gi,
];

function stripNonRenderedSvgBlocks(svg: string): string {
  let out = svg;
  for (let pass = 0; pass < 8; pass += 1) {
    let next = out;
    for (const re of NON_RENDERED_SVG_BLOCK_RES) {
      next = next.replace(re, "");
    }
    if (next === out) break;
    out = next;
  }
  return out;
}

function mergeInheritedAttributes(
  parent: Readonly<Record<string, string>>,
  own: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...parent };
  for (const key of INHERITABLE_GROUP_ATTRS) {
    const val = own[key];
    if (val === undefined || val === "") continue;
    if (key === "opacity" && parent.opacity !== undefined) {
      const pNum = Number(parent.opacity);
      const oNum = Number(val);
      if (Number.isFinite(pNum) && Number.isFinite(oNum)) {
        merged.opacity = String(Number((pNum * oNum).toFixed(4)));
        continue;
      }
    }
    merged[key] = val;
  }
  return merged;
}

function buildShape(d: string, attrs: Record<string, string>): AgentMarkShape {
  const cleanedD = d.trim();
  if (!cleanedD || !PATH_DATA_RE.test(cleanedD)) {
    throw new IconValidationError("SVG path data contains invalid or disallowed characters");
  }
  const fillAttr = attrs.fill?.toLowerCase();
  const isStrokeOnly = fillAttr === "none";
  const evenOdd = attrs["fill-rule"]?.toLowerCase() === "evenodd";
  const strokeWidthRaw = attrs["stroke-width"];
  const stroke = isStrokeOnly
    ? strokeWidthRaw !== undefined && Number.isFinite(Number(strokeWidthRaw)) && Number(strokeWidthRaw) > 0
      ? Number(strokeWidthRaw)
      : 2
    : undefined;
  const opacityRaw = attrs.opacity ?? attrs["fill-opacity"] ?? attrs["stroke-opacity"];
  const opacityNum = opacityRaw !== undefined ? Number(opacityRaw) : undefined;
  const opacity =
    opacityNum !== undefined && Number.isFinite(opacityNum) && opacityNum > 0 && opacityNum < 1
      ? Number(opacityNum.toFixed(3))
      : undefined;

  if (!evenOdd && stroke === undefined && opacity === undefined) {
    return cleanedD;
  }
  return {
    d: cleanedD,
    ...(evenOdd ? { evenOdd: true as const } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
  };
}

/** Validate and hash an already-structured `AgentMark` object. */
export function validateAgentMark(input: AgentMark): CompiledAgentMark {
  if (!input || typeof input !== "object") {
    throw new IconValidationError("AgentMark must be an object");
  }
  const viewBox = parseViewBox(String(input.viewBox ?? ""));
  if (!Array.isArray(input.shapes) || input.shapes.length === 0) {
    throw new IconValidationError("AgentMark must contain at least one shape");
  }
  if (input.shapes.length > MAX_AGENT_MARK_SHAPES) {
    throw new IconValidationError(
      `AgentMark has ${input.shapes.length} shapes (max ${MAX_AGENT_MARK_SHAPES})`,
    );
  }

  const normalizedShapes: AgentMarkShape[] = input.shapes.map((raw) => {
    if (typeof raw === "string") {
      const d = raw.trim();
      if (!d || !PATH_DATA_RE.test(d)) {
        throw new IconValidationError("Invalid SVG path data in AgentMark");
      }
      return d;
    }
    if (!raw || typeof raw !== "object" || typeof raw.d !== "string") {
      throw new IconValidationError("Invalid shape object in AgentMark");
    }
    const d = raw.d.trim();
    if (!d || !PATH_DATA_RE.test(d)) {
      throw new IconValidationError("Invalid SVG path data in AgentMark shape");
    }
    if (raw.stroke !== undefined && (!Number.isFinite(raw.stroke) || raw.stroke <= 0 || raw.stroke > 64)) {
      throw new IconValidationError(`Invalid AgentMark stroke width: ${raw.stroke}`);
    }
    if (raw.opacity !== undefined && (!Number.isFinite(raw.opacity) || raw.opacity <= 0 || raw.opacity > 1)) {
      throw new IconValidationError(`Invalid AgentMark opacity: ${raw.opacity}`);
    }
    if (!raw.evenOdd && raw.stroke === undefined && (raw.opacity === undefined || raw.opacity === 1)) {
      return d;
    }
    return {
      d,
      ...(raw.evenOdd ? { evenOdd: true as const } : {}),
      ...(raw.stroke !== undefined ? { stroke: raw.stroke } : {}),
      ...(raw.opacity !== undefined && raw.opacity < 1 ? { opacity: Number(raw.opacity.toFixed(3)) } : {}),
    };
  });

  const mark: AgentMark = { viewBox, shapes: normalizedShapes };
  const serialized = JSON.stringify(mark);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_AGENT_MARK_BYTES) {
    throw new IconValidationError(
      `Compiled AgentMark is ${bytes} bytes (max ${MAX_AGENT_MARK_BYTES} bytes)`,
    );
  }
  const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 12);
  return { mark, hash, bytes };
}

/** Compile and sanitize a monochrome `.svg` string into a validated `AgentMark` + `iconHash`. */
export function compileSvgToAgentMark(svgSource: string): CompiledAgentMark {
  if (typeof svgSource !== "string" || !svgSource.trim()) {
    throw new IconValidationError("SVG source is empty");
  }
  if (Buffer.byteLength(svgSource, "utf8") > MAX_RAW_SVG_BYTES) {
    throw new IconValidationError(`Raw SVG exceeds ${MAX_RAW_SVG_BYTES} bytes`);
  }

  // Strip XML declarations and HTML comments before checking for disallowed tags/URIs.
  const withoutComments = svgSource
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  // Reject dangerous SVG constructs (ignore standard xmlns="http://www.w3.org/2000/svg" namespace URL).
  const sanitizedForUrlCheck = withoutComments.replace(
    /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"https?:\/\/www\.w3\.org\/[^"]*"|'https?:\/\/www\.w3\.org\/[^']*')/gi,
    "",
  );
  for (const rule of FORBIDDEN_SVG_PATTERNS) {
    if (rule.pattern.test(sanitizedForUrlCheck)) {
      throw new IconValidationError(rule.reason);
    }
  }

  const svgOpen = /<svg\b([^>]*)>/i.exec(withoutComments);
  if (!svgOpen) {
    throw new IconValidationError("Missing <svg> root element");
  }
  const rootAttrs = parseAttributes(svgOpen[1] ?? "");
  let rawViewBox = rootAttrs.viewbox;
  if (!rawViewBox && rootAttrs.width && rootAttrs.height) {
    const w = Number.parseFloat(rootAttrs.width);
    const h = Number.parseFloat(rootAttrs.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      rawViewBox = `0 0 ${w} ${h}`;
    }
  }
  if (!rawViewBox) {
    throw new IconValidationError("SVG root must declare a viewBox (or numeric width & height)");
  }
  const viewBox = parseViewBox(rawViewBox);

  // Strip non-rendered definition/clip/mask/metadata subtrees AFTER security validation so
  // Figma `<clipPath><rect .../></clipPath>` never compiles into a solid full-canvas shape.
  const renderableSvg = stripNonRenderedSvgBlocks(withoutComments);

  const inheritedStack: Record<string, string>[] = [mergeInheritedAttributes({}, rootAttrs)];
  const shapes: AgentMarkShape[] = [];
  const tokenRe = /<(\/?)(g|path|circle|ellipse|rect|line|polygon|polyline)\b([^>]*?)(\/?)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(renderableSvg)) !== null) {
    const isClosing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    const attrText = match[3] ?? "";
    const isSelfClosing = match[4] === "/";

    if (tag === "g") {
      if (isClosing) {
        if (inheritedStack.length > 1) inheritedStack.pop();
      } else if (!isSelfClosing) {
        const groupAttrs = parseAttributes(attrText);
        inheritedStack.push(
          mergeInheritedAttributes(inheritedStack[inheritedStack.length - 1]!, groupAttrs),
        );
      }
      continue;
    }
    if (isClosing) continue;

    const ownAttrs = parseAttributes(attrText);
    const effectiveAttrs = {
      ...ownAttrs,
      ...mergeInheritedAttributes(inheritedStack[inheritedStack.length - 1]!, ownAttrs),
    };
    let d: string;
    switch (tag) {
      case "path":
        if (!ownAttrs.d) continue;
        d = ownAttrs.d;
        break;
      case "circle":
        d = circleToPath(numAttr(ownAttrs, "cx"), numAttr(ownAttrs, "cy"), numAttr(ownAttrs, "r"));
        break;
      case "ellipse":
        d = ellipseToPath(
          numAttr(ownAttrs, "cx"),
          numAttr(ownAttrs, "cy"),
          numAttr(ownAttrs, "rx"),
          numAttr(ownAttrs, "ry"),
        );
        break;
      case "rect":
        d = rectToPath(
          numAttr(ownAttrs, "x"),
          numAttr(ownAttrs, "y"),
          numAttr(ownAttrs, "width"),
          numAttr(ownAttrs, "height"),
          numAttr(ownAttrs, "rx"),
          numAttr(ownAttrs, "ry"),
        );
        break;
      case "line":
        d = `M${numAttr(ownAttrs, "x1")} ${numAttr(ownAttrs, "y1")}L${numAttr(ownAttrs, "x2")} ${numAttr(ownAttrs, "y2")}`;
        break;
      case "polygon":
        if (!ownAttrs.points) continue;
        d = pointsToPath(ownAttrs.points, true);
        break;
      case "polyline":
        if (!ownAttrs.points) continue;
        d = pointsToPath(ownAttrs.points, false);
        break;
      default:
        continue;
    }
    shapes.push(buildShape(d, effectiveAttrs));
  }

  return validateAgentMark({ viewBox, shapes });
}
