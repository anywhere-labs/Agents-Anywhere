import { deviceInfo } from "@kit.BasicServicesKit";
import { uiMaterial } from "@kit.ArkUI";
import { hilog } from "@kit.PerformanceAnalysisKit";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAGlass";
let cachedImmersiveSupport: boolean | null = null;

/**
 * Runtime check for HarmonyOS 7 native Liquid Glass (`uiMaterial.ImmersiveMaterial`, API 26+).
 * - Real HarmonyOS 7 devices (`deviceInfo.productModel !== "emulator"`) with hardware
 *   `isImmersiveMaterialSupported() === true` and `MaterialLevel !== SMOOTH` use native
 *   `.systemMaterial(new uiMaterial.ImmersiveMaterial(...))`.
 * - The macOS/Windows emulator (`express_display`, `supportWriteBack=false`) reports
 *   `isImmersiveMaterialSupported() === true` after window load even though its virtual
 *   RenderService skips the `ImmersiveMaterial` shader pass; routing emulator & SMOOTH devices
 *   to our calibrated GPU `backgroundEffect` + prominent solid fill ensures pixel-accurate
 *   Liquid Glass in both emulator development and real flagship phones.
 */
export function supportsImmersiveGlass(): boolean {
  if (cachedImmersiveSupport !== null) {
    return cachedImmersiveSupport;
  }
  try {
    const model: string = (deviceInfo.productModel ?? "").toLowerCase();
    const supported: boolean = uiMaterial.isImmersiveMaterialSupported();
    const level: uiMaterial.MaterialLevel = uiMaterial.getGlobalMaterialLevel();
    const info: uiMaterial.MaterialInfo = uiMaterial.getMaterialInfo();
    const isEmulator: boolean = model === "emulator" || model.includes("emulator");
    cachedImmersiveSupport = !isEmulator && supported && level !== uiMaterial.MaterialLevel.SMOOTH;
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      "supportsImmersiveGlass=%{public}s (model=%{public}s supported=%{public}s level=%{public}d state=%{public}d)",
      String(cachedImmersiveSupport),
      model,
      String(supported),
      level,
      info.state,
    );
  } catch (_err) {
    cachedImmersiveSupport = false;
  }
  return cachedImmersiveSupport;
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

  public static gpuEffect(kind: GlassKind, isDark: boolean, pressed: boolean = false): BackgroundEffectOptions {
    const isThin: boolean = kind === GlassKind.THIN;
    const isComposer: boolean = kind === GlassKind.COMPOSER;
    const glassTint: string = isDark
      ? (pressed
          ? "#CC2E2E30"
          : (isComposer ? "#CC1C1C1E" : (isThin ? "#BD1C1C1E" : "#C91E1E20")))
      : (pressed
          ? "#E8EBEBF0"
          : (isComposer ? "#E0F7F7FA" : (isThin ? "#DBFFFFFF" : "#E6F4F4F6")));

    return {
      radius: isComposer ? 28 : (isThin ? 22 : 24),
      saturation: isDark ? 1.35 : 1.85,
      brightness: isDark ? 1.05 : 1.02,
      color: glassTint,
      adaptiveColor: AdaptiveColor.DEFAULT,
      policy: BlurStyleActivePolicy.ALWAYS_ACTIVE,
    };
  }

  public static rimColor(isDark: boolean, pressed: boolean = false): string {
    if (isDark) {
      return pressed ? "#4DFFFFFF" : "#2EFFFFFF";
    }
    return pressed ? "#29000000" : "#1A000000";
  }

  public static shadow(kind: GlassKind, isDark: boolean): ShadowOptions {
    if (kind === GlassKind.PROMINENT) {
      return {
        radius: isDark ? 16 : 14,
        color: isDark ? "#66000000" : "#33000000",
        offsetX: 0,
        offsetY: 4,
      };
    }
    if (kind === GlassKind.DESTRUCTIVE_PROMINENT) {
      return {
        radius: 14,
        color: isDark ? "#5C000000" : "#38FF3B30",
        offsetX: 0,
        offsetY: 4,
      };
    }
    const isComposer: boolean = kind === GlassKind.COMPOSER;
    return {
      radius: isComposer ? 18 : 14,
      color: isDark ? "#59000000" : "#1F000000",
      offsetX: 0,
      offsetY: isComposer ? 4 : 3,
    };
  }
}
