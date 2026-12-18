/**
 * Exact monochrome & semantic color tokens from `ios-v3/AgentsAnywhere/Components/AppTheme.swift`
 * and `web-v3/app/globals.css`.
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

  /** Tertiary subtle glyph / dot */
  public static tertiaryText(isDark: boolean): string {
    return isDark ? "#5E5E5E" : "#9E9E9E";
  }

  /** `--card` / grouped surface fill: `#141414` (dark) / `#F3F3F3` (light) */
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

  /** Translucent glass pill / floating chrome fill */
  public static glassSurface(isDark: boolean): string {
    return isDark ? "#CC1C1C1E" : "#CCF5F5F7";
  }

  /** Subtle glass hairline border */
  public static glassBorder(isDark: boolean): string {
    return isDark ? "#24FFFFFF" : "#18000000";
  }

  /** Sidebar background surface */
  public static sidebarBackground(isDark: boolean): string {
    return isDark ? "#0A0A0A" : "#FAFAFA";
  }

  /** `--sidebar-accent`: `#191919` (dark) / `#E6E6E6` (light) */
  public static sidebarSelectionFill(isDark: boolean): string {
    return isDark ? "#191919" : "#E6E6E6";
  }

  /** Modal / drawer dim scrim */
  public static scrim(isDark: boolean): string {
    return isDark ? "#8C000000" : "#6B000000";
  }

  /** Semantic positive / connected accent (`#199E70`) */
  public static readonly STATUS_POSITIVE: string = "#199E70";

  /** Semantic destructive red */
  public static danger(isDark: boolean): string {
    return isDark ? "#FF5C5C" : "#D92D20";
  }

  /** Semantic warning amber */
  public static warning(isDark: boolean): string {
    return isDark ? "#F59E0B" : "#D97706";
  }
}
