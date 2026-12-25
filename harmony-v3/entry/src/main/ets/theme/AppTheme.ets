/**
 * Exact monochrome & semantic color tokens and metrics calibrated 1:1 against
 * `ios-v3/AgentsAnywhere/Components/AppTheme.swift` and `android-v3/ui-kit/UIKitTokens.kt`.
 */
export class AppTheme {
  /** `--background`: `#000000` (dark) / `#FFFFFF` (light) */
  public static appBackground(isDark: boolean): string {
    return isDark ? "#000000" : "#FFFFFF";
  }

  /** `--foreground`: `#FFFFFF` (dark) / `#0A0A0A` (light) */
  public static primaryText(isDark: boolean): string {
    return isDark ? "#FFFFFF" : "#0A0A0A";
  }

  /** `--muted-foreground`: `#929292` (dark) / `#666666` (light) */
  public static secondaryText(isDark: boolean): string {
    return isDark ? "#929292" : "#666666";
  }

  public static mutedForeground(isDark: boolean): string {
    return AppTheme.secondaryText(isDark);
  }

  /** Tertiary subtle glyph / caption (`#636366` dark / `#8E8E93` light — exact iOS HIG) */
  public static tertiaryText(isDark: boolean): string {
    return isDark ? "#636366" : "#8E8E93";
  }

  /** `.insetGrouped` canvas background (`#000000` dark / `#F3F3F5` light — exact iOS Settings) */
  public static groupedCanvas(isDark: boolean): string {
    return isDark ? "#000000" : "#F3F3F5";
  }

  /** `.insetGrouped` card surface (`#141414` dark / `#FFFFFF` light on grouped canvas, `#F3F3F3` on white canvas) */
  public static groupedCard(isDark: boolean): string {
    return isDark ? "#141414" : "#FFFFFF";
  }

  /** `--card` on pure white/black page: `#141414` (dark) / `#F3F3F3` (light) */
  public static cardFill(isDark: boolean): string {
    return isDark ? "#141414" : "#F3F3F3";
  }

  /** `--muted` / `--surface-raised`: `#191919` (dark) / `#ECECEC` (light) */
  public static mutedFill(isDark: boolean): string {
    return isDark ? "#191919" : "#ECECEC";
  }

  /** `--secondary` / `--accent`: `#262626` (dark) / `#E4E4E4` (light) */
  public static secondaryFill(isDark: boolean): string {
    return isDark ? "#262626" : "#E4E4E4";
  }

  /** `--primary`: `#FFFFFF` (dark) / `#171717` (light) */
  public static primaryControlBackground(isDark: boolean): string {
    return isDark ? "#FFFFFF" : "#171717";
  }

  /** `--primary-foreground`: `#000000` (dark) / `#FAFAFA` (light) */
  public static primaryControlForeground(isDark: boolean): string {
    return isDark ? "#000000" : "#FAFAFA";
  }

  /** `--border`: 10% white (dark) / 10% black (light) */
  public static border(isDark: boolean): string {
    return isDark ? "#1AFFFFFF" : "#1A000000";
  }

  /** `--input`: 12% white (dark) / 12% black (light) */
  public static inputBorder(isDark: boolean): string {
    return isDark ? "#1FFFFFFF" : "#1F000000";
  }

  /** `--border-strong`: `#303030` (dark) / `#D0D0D0` (light) — wireframe capsules */
  public static borderStrong(isDark: boolean): string {
    return isDark ? "#303030" : "#D0D0D0";
  }

  /** Fallback glass fill (used when `uiMaterial.ImmersiveMaterial` is unsupported on API < 26) */
  public static glassSurface(isDark: boolean): string {
    return isDark ? "#CC1C1C1E" : "#E6FCFCFD";
  }

  /** Specular glass hairline rim */
  public static glassBorder(isDark: boolean): string {
    return isDark ? "#2EFFFFFF" : "#1A000000";
  }

  /** Sidebar surface: pure `#000000`/`#FFFFFF` in compact phone drawer; iOS `#202020`/`#F3F3F5` in wide split */
  public static sidebarBackground(isDark: boolean, isSplitWide: boolean = false): string {
    if (isSplitWide) {
      return isDark ? "#202020" : "#F3F3F5";
    }
    return isDark ? "#000000" : "#FFFFFF";
  }

  /** `--sidebar-accent`: `#191919` (dark) / `#E6E6E6` (light) */
  public static sidebarSelectionFill(isDark: boolean, isSplitWide: boolean = false): string {
    if (isSplitWide) {
      return isDark ? "#161616" : "#E5E5EA";
    }
    return isDark ? "#191919" : "#E6E6E6";
  }

  /** Drawer slide-over card border */
  public static drawerCardStroke(isDark: boolean): string {
    return isDark ? "#33FFFFFF" : "#1A000000";
  }

  /** Modal / drawer dim scrim */
  public static scrim(isDark: boolean): string {
    return isDark ? "#66000000" : "#33000000";
  }

  /** Semantic positive / connected accent (`#199E70`) */
  public static readonly STATUS_POSITIVE: string = "#199E70";

  /** Semantic warning / elevated-permission amber (`#FF9500`) */
  public static readonly STATUS_WARNING: string = "#FF9500";

  /** Semantic destructive red (exact iOS HIG) */
  public static danger(isDark: boolean): string {
    return isDark ? "#FF453A" : "#FF3B30";
  }

  /** Semantic warning amber (exact iOS HIG) */
  public static warning(isDark: boolean): string {
    return isDark ? "#FF9F0A" : "#FF9500";
  }
}

/** Exact iOS 26 / Android `:ui-kit` layout constants (`UIKitMetrics`). */
export class AppMetrics {
  public static readonly TOOLBAR_HEIGHT: number = 44;
  public static readonly TOOLBAR_HORIZONTAL_INSET: number = 16;
  public static readonly TOOLBAR_BUTTON_DIAMETER: number = 44;
  public static readonly TOOLBAR_ICON_SIZE: number = 21;
  public static readonly GLASS_BUTTON_HEIGHT: number = 48;
  public static readonly GLASS_BUTTON_COMPACT_HEIGHT: number = 42;
  public static readonly GLASS_BUTTON_ICON_GAP: number = 10;
  public static readonly ICON_DEFAULT: number = 20;
  public static readonly SHEET_PHONE_CORNER_RADIUS: number = 38;
  public static readonly SHEET_CARD_CORNER_RADIUS: number = 24;
  public static readonly SHEET_BUTTON_INSET: number = 16;
  public static readonly SIDEBAR_REVEAL_FRACTION: number = 0.78;
  public static readonly SIDEBAR_CARD_CORNER_RADIUS: number = 44;
  public static readonly TOP_EDGE_SKIRT: number = 40;
}
