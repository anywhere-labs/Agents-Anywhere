import { AAWordmark } from "../components/AAWordmark";
import { AppStore } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { MainShellPage } from "./MainShellPage";
import { SignInPage } from "./SignInPage";

@Entry
@Component
struct Index {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_system_dark") systemDark: boolean = false;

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

  build() {
    Stack({ alignContent: Alignment.Center }) {
      if (!this.isHydrated()) {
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

      if (AppStore.getInstance().toastText.length > 0 && this.storeRev >= 0) {
        Column() {
          Text(AppStore.getInstance().toastText)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(AppTheme.primaryControlForeground(this.isDark()))
            .padding({ left: 18, right: 18, top: 10, bottom: 10 })
            .borderRadius(22)
            .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
            .shadow({ radius: 16, color: "#33000000", offsetX: 0, offsetY: 6 })
        }
        .position({ x: 0, y: 88 })
        .width("100%")
        .alignItems(HorizontalAlign.Center)
        .hitTestBehavior(HitTestMode.None)
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }
}
