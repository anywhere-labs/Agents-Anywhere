import { deviceInfo } from "@kit.BasicServicesKit";
import { uiMaterial } from "@kit.ArkUI";
import { hilog } from "@kit.PerformanceAnalysisKit";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAGlass";
export const STORAGE_KEY_CUSTOM_LIQUID_GLASS: string = "aa_custom_liquid_glass";
let cachedHardwareImmersiveSupport: boolean | null = null;
let cachedRunningOnEmulator: boolean | null = null;

export function isRunningOnEmulator(): boolean {
  if (cachedRunningOnEmulator !== null) {
    return cachedRunningOnEmulator;
  }
  try {
    const model: string = (deviceInfo.productModel ?? "").toLowerCase();
    cachedRunningOnEmulator = model === "emulator" || model.includes("emulator");
  } catch (_err) {
    cachedRunningOnEmulator = false;
  }
  return cachedRunningOnEmulator;
}

/**
 * Hardware capability check for HarmonyOS 7 native immersive glass (`uiMaterial.ImmersiveMaterial`, API 26+).
 * - Real HarmonyOS 7 flagship devices (`productModel !== "emulator"`) where
 *   `info.state !== DISABLE`, `isImmersiveMaterialSupported() === true`, and `MaterialLevel !== SMOOTH`
 *   support native `.systemMaterial(new uiMaterial.ImmersiveMaterial(...))`.
 * - On the macOS/Windows emulator (where `ImmersiveMaterial` renders 0 pixels) and API 12–25 / SMOOTH
 *   devices, native mode falls back to clean system ArkUI `.backgroundEffect(...)`.
 */
export function isHardwareImmersiveSupported(): boolean {
  if (cachedHardwareImmersiveSupport !== null) {
    return cachedHardwareImmersiveSupport;
  }
  try {
    const model: string = (deviceInfo.productModel ?? "").toLowerCase();
    const supported: boolean = uiMaterial.isImmersiveMaterialSupported();
    const level: uiMaterial.MaterialLevel = uiMaterial.getGlobalMaterialLevel();
    const info: uiMaterial.MaterialInfo = uiMaterial.getMaterialInfo();
    const stateEnabled: boolean = info.state !== uiMaterial.MaterialState.DISABLE;
    const isEmulator: boolean = model === "emulator" || model.includes("emulator");
    cachedHardwareImmersiveSupport = !isEmulator && stateEnabled && supported && level !== uiMaterial.MaterialLevel.SMOOTH;
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      "isHardwareImmersiveSupported=%{public}s (model=%{public}s supported=%{public}s level=%{public}d state=%{public}d)",
      String(cachedHardwareImmersiveSupport),
      model,
      String(supported),
      level,
      info.state,
    );
  } catch (_err) {
    cachedHardwareImmersiveSupport = false;
  }
  return cachedHardwareImmersiveSupport;
}

/**
 * User preference: whether custom Liquid Glass (`libliquid_glass.so` GLES 3.00 refraction + SoftEdge)
 * is enabled. When `false`, the app uses system native effects (HarmonyOS 7 `ImmersiveMaterial` on
 * supported flagship hardware, or native ArkUI `.backgroundEffect(...)` elsewhere) with zero custom
 * compositor overhead and zero extra frame latency.
 */
export function isCustomLiquidGlassEnabled(): boolean {
  if (isRunningOnEmulator()) {
    return false;
  }
  const val: boolean | undefined = AppStorage.get<boolean>(STORAGE_KEY_CUSTOM_LIQUID_GLASS);
  return val !== false;
}

/**
 * True when controls should attach HarmonyOS 7 native `uiMaterial.ImmersiveMaterial`:
 * custom Liquid Glass switch is OFF and hardware supports native immersive glass.
 */
export function useNativeImmersiveGlass(customLiquidGlass: boolean = isCustomLiquidGlassEnabled()): boolean {
  return !customLiquidGlass && isHardwareImmersiveSupported();
}

export function supportsImmersiveGlass(): boolean {
  return useNativeImmersiveGlass();
}

export enum GlassKind {
  REGULAR = 0,
  THIN = 1,
  PROMINENT = 2,
  COMPOSER = 3,
  DESTRUCTIVE_PROMINENT = 4,
}

export class GlassMaterial {
  public static immersiveFor(
    kind: GlassKind,
    isDark: boolean,
    interactive: boolean = true,
  ): uiMaterial.ImmersiveMaterial {
    if (kind === GlassKind.PROMINENT) {
      return new uiMaterial.ImmersiveMaterial({
        style: uiMaterial.ImmersiveStyle.THICK,
        materialColor: isDark ? "#F5FFFFFF" : "#F2171717",
        applyShadow: true,
        interactive: interactive,
        lightEffect: interactive ? { color: isDark ? "#44000000" : "#55FFFFFF" } : null,
      });
    }
    if (kind === GlassKind.DESTRUCTIVE_PROMINENT) {
      return new uiMaterial.ImmersiveMaterial({
        style: uiMaterial.ImmersiveStyle.THICK,
        materialColor: isDark ? "#F2FF453A" : "#F2FF3B30",
        applyShadow: true,
        interactive: interactive,
        lightEffect: interactive ? { color: "#55FFFFFF" } : null,
      });
    }
    if (kind === GlassKind.THIN) {
      return new uiMaterial.ImmersiveMaterial({
        style: uiMaterial.ImmersiveStyle.THIN,
        materialColor: undefined,
        applyShadow: true,
        interactive: interactive,
        lightEffect: interactive ? { color: isDark ? "#66FFFFFF" : "#BBFFFFFF" } : null,
      });
    }
    if (kind === GlassKind.COMPOSER) {
      return new uiMaterial.ImmersiveMaterial({
        style: uiMaterial.ImmersiveStyle.REGULAR,
        materialColor: undefined,
        applyShadow: true,
        interactive: false,
        lightEffect: null,
      });
    }
    return new uiMaterial.ImmersiveMaterial({
      style: uiMaterial.ImmersiveStyle.REGULAR,
      materialColor: undefined,
      applyShadow: true,
      interactive: interactive,
      lightEffect: interactive ? { color: isDark ? "#55FFFFFF" : "#AAFFFFFF" } : null,
    });
  }

  /**
   * Exact Android `IOSLiquidGlass.staticBaseGlassColor` (`LiquidGlassShader.kt:620-627`)
   * for buttons on solid `#000000` / `#FFFFFF` canvases (0 background blur nodes!):
   * - Dark (`tone.c0 = 0.125`): `#202020` (neutral, zero blue-grey cast)
   * - Light (`c0 + c1 + c2 = 0.992`): `#FDFDFD`
   */
  public static staticFillColor(kind: GlassKind, isDark: boolean): string {
    if (isDark) {
      return kind === GlassKind.THIN ? "#1B1B1B" : "#202020";
    }
    return "#FDFDFD";
  }

  /**
   * Single clean hardware GPU backdrop blur (`Live` glass over scrolling `ArkWeb` / `Sidebar`).
   * Pure neutral tint (no blue cast, no nested double-blur seam) calibrated so scrolling code
   * and text shine vibrantly through while maintaining WCAG AA foreground contrast.
   */
  public static liveBackdropEffect(kind: GlassKind, isDark: boolean): BackgroundEffectOptions {
    const isComposer: boolean = kind === GlassKind.COMPOSER;
    const isThin: boolean = kind === GlassKind.THIN;
    return {
      radius: isComposer ? 28 : (isThin ? 20 : 24),
      saturation: isDark ? 1.32 : 1.55,
      brightness: isDark ? 1.02 : 1.0,
      color: isDark
        ? (isComposer ? "#781C1C1C" : (isThin ? "#661B1B1B" : "#701D1D1D"))
        : (isComposer ? "#88FCFCFC" : (isThin ? "#78FFFFFF" : "#80FCFCFC")),
      adaptiveColor: AdaptiveColor.DEFAULT,
      policy: BlurStyleActivePolicy.ALWAYS_ACTIVE,
    };
  }

  public static nativeFallbackBorderColor(isDark: boolean): string {
    return isDark ? "#29FFFFFF" : "#1A000000";
  }

  /**
   * Calibrated outer drop shadow ported 1:1 from Android `IOSLiquidGlass.outerShadow` (`LiquidGlassShader.kt:295`).
   * CRITICAL: ArkUI `ShadowOptions.radius` & `offsetY` are in **px** (`common.d.ts:8123`), so we multiply
   * every vp metric by `density` (`uiContext.vp2px(1)`).
   */
  public static shadow(kind: GlassKind, isDark: boolean, density: number = 3.0): ShadowOptions {
    const px: number = Math.max(1.0, density);
    if (kind === GlassKind.PROMINENT) {
      return {
        radius: (isDark ? 14 : 12) * px,
        color: isDark ? "#5C000000" : "#2E000000",
        offsetX: 0,
        offsetY: 4 * px,
        fill: false,
      };
    }
    if (kind === GlassKind.DESTRUCTIVE_PROMINENT) {
      return {
        radius: 14 * px,
        color: isDark ? "#5C000000" : "#38FF3B30",
        offsetX: 0,
        offsetY: 4 * px,
        fill: false,
      };
    }
    const isComposer: boolean = kind === GlassKind.COMPOSER;
    return {
      radius: (isDark ? 14 : 12.5) * px,
      color: isDark ? "#3D000000" : "#20000000",
      offsetX: 0,
      offsetY: (isDark || isComposer ? 4.5 : 4.0) * px,
      fill: false,
    };
  }
}
