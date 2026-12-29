import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from "@kit.AbilityKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { display, KeyboardAvoidMode, uiMaterial, window } from "@kit.ArkUI";
import { hdsMaterial } from "@kit.UIDesignKit";
import { webview } from "@kit.ArkWeb";
import { LocalNotificationCenter } from "../push/LocalNotifications";
import { AppStore } from "../state/AppStore";

const LOG_DOMAIN: number = 0xAA01;
const LOG_TAG: string = "AAEntry";
const STORAGE_KEY_PENDING_CHAT: string = "aa_pending_chat";

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private lastAppliedColorMode: ConfigurationConstant.ColorMode | null = null;

  public onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, "EntryAbility onCreate");
    try {
      const supported: boolean = uiMaterial.isImmersiveMaterialSupported();
      const level: uiMaterial.MaterialLevel = uiMaterial.getGlobalMaterialLevel();
      const info: uiMaterial.MaterialInfo = uiMaterial.getMaterialInfo();
      const hdsTypes: Array<hdsMaterial.MaterialType> = hdsMaterial.getSystemMaterialTypes();
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        "UIMaterial probe: supported=%{public}s level=%{public}d state=%{public}d type=%{public}d hds=%{public}s",
        String(supported),
        level,
        info.state,
        info.type,
        JSON.stringify(hdsTypes),
      );
    } catch (matErr) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "UIMaterial probe failed: %{public}s", String(matErr));
    }
    try {
      webview.WebviewController.initializeWebEngine();
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "initializeWebEngine warning: %{public}s", String(err));
    }

    const isDark: boolean = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate<boolean>("aa_system_dark", isDark);
    AppStorage.setOrCreate<boolean>("aa_custom_liquid_glass", true);
    AppStorage.setOrCreate<number>("aa_top_inset_vp", 44);
    AppStorage.setOrCreate<number>("aa_bottom_inset_vp", 28);
    AppStorage.setOrCreate<number>("aa_keyboard_vp", 0);
    AppStorage.setOrCreate<number>("aa_window_width_vp", 390);
    AppStorage.setOrCreate<number>("aa_screen_corner_tl", 44);
    AppStorage.setOrCreate<number>("aa_screen_corner_tr", 44);
    AppStorage.setOrCreate<number>("aa_screen_corner_br", 44);
    AppStorage.setOrCreate<number>("aa_screen_corner_bl", 44);
    AppStorage.setOrCreate<number>("aa_store_rev", 0);

    const glassLabFlag: boolean = want.parameters !== undefined && want.parameters["debugGlassLab"] === "1";
    const previewThemeRaw: Object | undefined = want.parameters !== undefined ? want.parameters["debugTheme"] : undefined;
    const previewTheme: string = typeof previewThemeRaw === "string" ? previewThemeRaw : "";
    const frostRaw: Object | undefined = want.parameters !== undefined ? want.parameters["debugFrost"] : undefined;
    const frostParsed: number = typeof frostRaw === "string" ? parseFloat(frostRaw) : 0.5;
    AppStorage.setOrCreate<boolean>("aa_glass_lab", glassLabFlag);
    AppStorage.setOrCreate<boolean>("aa_glass_lab_dark", previewTheme === "light" ? false : (previewTheme === "dark" ? true : isDark));
    AppStorage.setOrCreate<number>("aa_glass_lab_frost", isNaN(frostParsed) ? 0.5 : frostParsed);

    const previewFlag: boolean = want.parameters !== undefined && want.parameters["debugPreview"] === "1";
    AppStorage.setOrCreate<string>(STORAGE_KEY_PENDING_CHAT, "");
    LocalNotificationCenter.getInstance().configure(this.context);
    this.consumeNotificationWant(want);
    const store: AppStore = AppStore.getInstance();
    store.onThemeChanged = () => {
      this.applySystemBarStyle();
    };
    store.init(this.context, previewFlag, previewTheme);
  }

  public onDestroy(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, "EntryAbility onDestroy");
    AppStore.getInstance().shutdown();
  }

  public onForeground(): void {
    LocalNotificationCenter.getInstance().setAppForeground(true);
    // Sessions/projects created on another client (Web/Desktop/another device) don't push a
    // device-watch frame, so re-pull devices + sessions whenever the app returns to the foreground.
    void AppStore.getInstance().refreshDevicesAndSessions();
  }

  public onBackground(): void {
    LocalNotificationCenter.getInstance().setAppForeground(false);
  }

  public onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.consumeNotificationWant(want);
  }

  private consumeNotificationWant(want: Want): void {
    const params: Record<string, Object> | undefined = want.parameters;
    if (params === undefined) {
      return;
    }
    const deviceRaw: Object | undefined = params["aa_device_id"];
    const deviceId: string = typeof deviceRaw === "string" ? deviceRaw.trim() : "";
    if (deviceId.length === 0) {
      return;
    }
    const sessionRaw: Object | undefined = params["aa_session_id"];
    const sessionId: string = typeof sessionRaw === "string" ? sessionRaw.trim() : "";
    hilog.info(LOG_DOMAIN, LOG_TAG, "notification tap device=%{public}s session=%{public}s",
      deviceId, sessionId.length > 0 ? sessionId : "(none)");
    AppStorage.setOrCreate<string>(STORAGE_KEY_PENDING_CHAT, deviceId + "|" + sessionId);
  }

  public onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, "EntryAbility onWindowStageCreate");
    windowStage.loadContent("pages/Index", (err) => {
      if (err && err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, "loadContent failed: %{public}s", JSON.stringify(err));
        return;
      }
      try {
        const win: window.Window = windowStage.getMainWindowSync();
        this.mainWindow = win;
        this.configureWindow(win);
      } catch (winErr) {
        hilog.error(LOG_DOMAIN, LOG_TAG, "configureWindow failed: %{public}s", String(winErr));
      }
    });
  }

  private configureWindow(win: window.Window): void {
    win.setWindowLayoutFullScreen(true).catch((e: Error) => {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "setWindowLayoutFullScreen err: %{public}s", e.message);
    });

    const uiCtx = win.getUIContext();
    try {
      // Disable crude whole-window OFFSET pan so FloatingTopBar stays rock-solid pinned at top
      // while ChatComposer tracks `aa_keyboard_vp` directly above the soft keyboard (1:1 iOS behavior).
      uiCtx.setKeyboardAvoidMode(KeyboardAvoidMode.NONE);
    } catch (kbErr) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "setKeyboardAvoidMode err: %{public}s", String(kbErr));
    }
    try {
      uiCtx.getFont().registerFont({
        familyName: "Caveat",
        familySrc: $rawfile("fonts/caveat_wght.ttf"),
      });
    } catch (fontErr) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "registerFont Caveat err: %{public}s", String(fontErr));
    }

    this.syncSafeAreas(win);
    this.syncDisplayCorners(win);
    this.applySystemBarStyle();

    try {
      const props: window.WindowProperties = win.getWindowProperties();
      const widthVp: number = uiCtx.px2vp(props.windowRect.width);
      if (widthVp > 0) {
        AppStorage.setOrCreate<number>("aa_window_width_vp", widthVp);
      }
    } catch (_e) {
      // Ignore initial properties error.
    }

    win.on("avoidAreaChange", (_data) => {
      this.syncSafeAreas(win);
    });
    win.on("windowSizeChange", (size: window.Size) => {
      try {
        AppStorage.setOrCreate<number>("aa_window_width_vp", uiCtx.px2vp(size.width));
      } catch (_e) {
        // Ignore
      }
      this.syncDisplayCorners(win);
    });
    win.on("keyboardHeightChange", (heightPx: number) => {
      try {
        const vp: number = heightPx > 0 ? uiCtx.px2vp(heightPx) : 0;
        AppStorage.setOrCreate<number>("aa_keyboard_vp", vp);
      } catch (_e) {
        // Ignore
      }
    });
  }

  private syncSafeAreas(win: window.Window): void {
    try {
      const uiCtx = win.getUIContext();
      const sysArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const navArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const topVp: number = uiCtx.px2vp(sysArea.topRect.height);
      const bottomVp: number = uiCtx.px2vp(navArea.bottomRect.height);
      AppStorage.setOrCreate<number>("aa_top_inset_vp", topVp > 0 ? topVp : 38);
      AppStorage.setOrCreate<number>("aa_bottom_inset_vp", bottomVp > 0 ? bottomVp : 24);
    } catch (_e) {
      // Keep defaults
    }
  }

  /**
   * Queries the device's physical display rounded-corner radii (`display.getRoundedCorner()`, API 23+)
   * with fallback to `window.getWindowCornerRadius()` and `44vp` when running on virtual/emulator displays.
   */
  private syncDisplayCorners(win: window.Window): void {
    let tl: number = 0;
    let tr: number = 0;
    let br: number = 0;
    let bl: number = 0;
    try {
      const uiCtx = win.getUIContext();
      const disp: display.Display = display.getDefaultDisplaySync();
      const corners: Array<display.RoundedCorner> = disp.getRoundedCorner();
      for (let i = 0; i < corners.length; i++) {
        const rc: display.RoundedCorner = corners[i];
        const rVp: number = rc.radius > 0 ? uiCtx.px2vp(rc.radius) : 0;
        if (rc.type === display.CornerType.TOP_LEFT) {
          tl = rVp;
        } else if (rc.type === display.CornerType.TOP_RIGHT) {
          tr = rVp;
        } else if (rc.type === display.CornerType.BOTTOM_RIGHT) {
          br = rVp;
        } else if (rc.type === display.CornerType.BOTTOM_LEFT) {
          bl = rVp;
        }
      }
    } catch (_e) {
      // Fallback below
    }
    if (tl <= 0 && tr <= 0 && br <= 0 && bl <= 0) {
      try {
        const winR: number = win.getWindowCornerRadius();
        if (winR > 0) {
          tl = winR;
          tr = winR;
          br = winR;
          bl = winR;
        }
      } catch (_e2) {
        // Fallback below
      }
    }
    if (tl <= 0 && tr <= 0 && br <= 0 && bl <= 0) {
      tl = 44;
      tr = 44;
      br = 44;
      bl = 44;
    }
    AppStorage.setOrCreate<number>("aa_screen_corner_tl", tl);
    AppStorage.setOrCreate<number>("aa_screen_corner_tr", tr);
    AppStorage.setOrCreate<number>("aa_screen_corner_br", br);
    AppStorage.setOrCreate<number>("aa_screen_corner_bl", bl);
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      "Display rounded corners (vp): tl=%{public}f tr=%{public}f br=%{public}f bl=%{public}f",
      tl,
      tr,
      br,
      bl,
    );
  }

  public onConfigurationUpdate(newConfig: Configuration): void {
    const isDark: boolean = newConfig.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate<boolean>("aa_system_dark", isDark);
    this.applySystemBarStyle();
  }

  private applySystemBarStyle(): void {
    const store: AppStore = AppStore.getInstance();
    const targetMode: ConfigurationConstant.ColorMode =
      store.appearance === "dark"
        ? ConfigurationConstant.ColorMode.COLOR_MODE_DARK
        : (store.appearance === "light"
            ? ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT
            : ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    if (this.lastAppliedColorMode !== targetMode) {
      this.lastAppliedColorMode = targetMode;
      try {
        this.context.getApplicationContext().setColorMode(targetMode);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "setColorMode failed: %{public}s", String(err));
      }
    }

    const win: window.Window | null = this.mainWindow;
    if (win === null) {
      return;
    }
    const isDark: boolean = store.isDarkEffective();
    const props: window.SystemBarProperties = {
      statusBarColor: "#00000000",
      navigationBarColor: "#00000000",
      statusBarContentColor: isDark ? "#FFFFFF" : "#0A0A0A",
      navigationBarContentColor: isDark ? "#FFFFFF" : "#0A0A0A",
    };
    win.setWindowSystemBarProperties(props).catch(() => {});
  }
}
