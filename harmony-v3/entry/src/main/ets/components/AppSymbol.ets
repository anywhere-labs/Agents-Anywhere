import { common2D, drawing } from "@kit.ArkGraphics2D";
import { AppSymbolAssets } from "./AppSymbolAssets";

const TINT_FILTER_CACHE: Map<string, drawing.ColorFilter> = new Map<string, drawing.ColorFilter>();

function parseHexColor(rawHex: string): common2D.Color {
  const clean: string = rawHex.startsWith("#") ? rawHex.slice(1) : rawHex;
  if (clean.length === 8) {
    const a: number = parseInt(clean.slice(0, 2), 16);
    const r: number = parseInt(clean.slice(2, 4), 16);
    const g: number = parseInt(clean.slice(4, 6), 16);
    const b: number = parseInt(clean.slice(6, 8), 16);
    return {
      alpha: Number.isNaN(a) ? 255 : a,
      red: Number.isNaN(r) ? 0 : r,
      green: Number.isNaN(g) ? 0 : g,
      blue: Number.isNaN(b) ? 0 : b,
    };
  }
  if (clean.length === 6) {
    const r: number = parseInt(clean.slice(0, 2), 16);
    const g: number = parseInt(clean.slice(2, 4), 16);
    const b: number = parseInt(clean.slice(4, 6), 16);
    return {
      alpha: 255,
      red: Number.isNaN(r) ? 0 : r,
      green: Number.isNaN(g) ? 0 : g,
      blue: Number.isNaN(b) ? 0 : b,
    };
  }
  return { alpha: 255, red: 10, green: 10, blue: 10 };
}

function getTemplateTintFilter(hexColor: string): drawing.ColorFilter {
  const key: string = hexColor.toUpperCase();
  const cached: drawing.ColorFilter | undefined = TINT_FILTER_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const filter: drawing.ColorFilter = drawing.ColorFilter.createBlendModeColorFilter(
    parseHexColor(key),
    drawing.BlendMode.SRC_IN,
  );
  TINT_FILTER_CACHE.set(key, filter);
  return filter;
}

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/AppSymbol.swift`:
 * Renders Web/iOS's exact Lucide SVG template library (`rawfile/icons/aa-*.svg`)
 * tinted via hardware `BlendMode.SRC_IN` color filter so both stroked Lucide paths
 * and filled shapes preserve crisp anti-aliasing with zero fill-bleed.
 */
@Component
export struct AppSymbol {
  @Prop name: string = "";
  @Prop iconSize: number = 18;
  @Prop iconColor: string = "#0A0A0A";

  private assetName(): string {
    return AppSymbolAssets.resolveIconAsset(this.name);
  }

  build() {
    if (AppSymbolAssets.isFilledAsset(this.assetName())) {
      Image($rawfile("icons/" + this.assetName() + ".svg"))
        .width(this.iconSize)
        .height(this.iconSize)
        .objectFit(ImageFit.Contain)
        .interpolation(ImageInterpolation.High)
        .syncLoad(true)
        .fillColor(this.iconColor)
        .draggable(false)
    } else {
      Image($rawfile("icons/" + this.assetName() + ".svg"))
        .width(this.iconSize)
        .height(this.iconSize)
        .objectFit(ImageFit.Contain)
        .interpolation(ImageInterpolation.High)
        .syncLoad(true)
        .colorFilter(getTemplateTintFilter(this.iconColor))
        .draggable(false)
    }
  }
}

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/SessionAgentIcon.swift`:
 * Renders the real brand SVG mark for all 26 supported Agents (Claude Code, Codex,
 * DeepSeek, Antigravity, Cursor, Copilot, OpenCode, Pi, Qwen, Kimi, etc.) with `aa-Bot` fallback.
 * Uses `.fillColor()` on pure-fill vector marks and `BlendMode.SRC_IN` `.colorFilter()` on stroked
 * marks so every single Agent icon renders razor-sharp across HarmonyOS API 12–26 in Light & Dark modes.
 */
@Component
export struct SessionAgentIcon {
  @Prop agent: string = "";
  @Prop iconSize: number = 16;
  @Prop iconColor: string = "#666666";

  private assetName(): string {
    return AppSymbolAssets.resolveAgentAsset(this.agent);
  }

  build() {
    if (AppSymbolAssets.isFilledAsset(this.assetName())) {
      Image($rawfile("icons/" + this.assetName() + ".svg"))
        .width(this.iconSize)
        .height(this.iconSize)
        .objectFit(ImageFit.Contain)
        .interpolation(ImageInterpolation.High)
        .syncLoad(true)
        .fillColor(this.iconColor)
        .draggable(false)
    } else {
      Image($rawfile("icons/" + this.assetName() + ".svg"))
        .width(this.iconSize)
        .height(this.iconSize)
        .objectFit(ImageFit.Contain)
        .interpolation(ImageInterpolation.High)
        .syncLoad(true)
        .colorFilter(getTemplateTintFilter(this.iconColor))
        .draggable(false)
    }
  }
}

/**
 * 1:1 port of `AppFileSymbol` in `ios-v3/AgentsAnywhere/Components/AppSymbol.swift`.
 */
export class AppFileSymbol {
  private static readonly IMAGE_EXTS: Set<string> = new Set<string>([
    "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico",
  ]);
  private static readonly ARCHIVE_EXTS: Set<string> = new Set<string>(["zip", "tar", "gz", "7z", "rar"]);
  private static readonly AUDIO_EXTS: Set<string> = new Set<string>(["mp3", "wav", "ogg", "aac", "m4a"]);
  private static readonly VIDEO_EXTS: Set<string> = new Set<string>(["mp4", "mov", "webm", "avi"]);
  private static readonly SHEET_EXTS: Set<string> = new Set<string>(["csv", "xlsx", "xls"]);
  private static readonly CODE_EXTS: Set<string> = new Set<string>([
    "ts", "tsx", "js", "jsx", "json", "py", "rs", "go", "java", "c", "cpp", "h", "css", "html", "vue", "sh",
    "yaml", "yml", "toml", "swift", "ets", "kt",
  ]);
  private static readonly DOC_EXTS: Set<string> = new Set<string>(["md", "mdx", "txt", "log", "pdf"]);

  public static nameForFilename(filename: string): string {
    const parts: Array<string> = filename.toLowerCase().split(".");
    const ext: string = parts.length > 1 ? parts[parts.length - 1] : "";
    if (AppFileSymbol.IMAGE_EXTS.has(ext)) {
      return "doc.text.image";
    }
    if (AppFileSymbol.ARCHIVE_EXTS.has(ext)) {
      return "doc.zipper";
    }
    if (AppFileSymbol.AUDIO_EXTS.has(ext)) {
      return "music.note";
    }
    if (AppFileSymbol.VIDEO_EXTS.has(ext)) {
      return "video";
    }
    if (AppFileSymbol.SHEET_EXTS.has(ext)) {
      return "tablecells";
    }
    if (AppFileSymbol.CODE_EXTS.has(ext)) {
      return "doc.text.magnifyingglass";
    }
    if (AppFileSymbol.DOC_EXTS.has(ext)) {
      return "doc.text";
    }
    return "doc";
  }
}
