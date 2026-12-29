import { AAWordmark } from "../components/AAWordmark";
import { AppStore } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { GlassToastOverlay } from "../uikit/GlassToast";
import { GlassLabPage } from "./GlassLabPage";
import { MainShellPage } from "./MainShellPage";
import { SignInPage } from "./SignInPage";

@Entry
@Component
struct Index {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_system_dark") systemDark: boolean = false;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_glass_lab") glassLab: boolean = false;

  private isDark(): boolean {
    const _rev: number = this.storeRev;
    const _sys: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private isHydrated(): boolean {
    const _rev: number = this.storeRev;
    return AppStore.getInstance().hydrated;
  }

  private isSignedIn(): boolean {
    const _rev: number = this.storeRev;
    return AppStore.getInstance().isSignedIn;
  }

  private currentToast(): string {
    const _rev: number = this.storeRev;
    return AppStore.getInstance().toastText;
  }

  onBackPress(): boolean {
    if (this.glassLab || !this.isSignedIn()) {
      return false;
    }
    return AppStore.getInstance().handleBack();
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      if (this.glassLab) {
        GlassLabPage()
      } else if (!this.isHydrated()) {
        Column({ space: 18 }) {
          AAWordmark({ wordSize: 38, isDark: this.isDark() })
          LoadingProgress()
            .width(24)
            .height(24)
            .color(AppTheme.secondaryText(this.isDark()))
        }
        .width("100%")
        .height("100%")
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(AppTheme.appBackground(this.isDark()))
      } else if (!this.isSignedIn()) {
        SignInPage()
      } else {
        MainShellPage()
      }

      GlassToastOverlay({
        message: this.currentToast(),
        tone: "neutral",
        topInsetVp: this.topInsetVp,
        isDark: this.isDark(),
      })
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }
}
