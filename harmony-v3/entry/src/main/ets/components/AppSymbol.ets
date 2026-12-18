/**
 * Unified monochrome vector icon component backed by HarmonyOS native `SymbolGlyph($r('sys.symbol.*'))`,
 * mirroring `ios-v3/AgentsAnywhere/Components/AppSymbol.swift` 1:1 with zero emoji or broken Unicode glyphs.
 */
@Component
export struct AppSymbol {
  @Prop name: string = "";
  @Prop iconSize: number = 18;
  @Prop iconColor: string = "#0A0A0A";
  @Prop iconWeight: FontWeight = FontWeight.Medium;

  private resolveSymbol(): Resource {
    switch (this.name) {
      case "qrcode.viewfinder":
        return $r("sys.symbol.line_viewfinder");
      case "qrcode":
        return $r("sys.symbol.qrcode");
      case "link":
        return $r("sys.symbol.link");
      case "wifi":
        return $r("sys.symbol.wifi");
      case "cloud":
        return $r("sys.symbol.cloud");
      case "server":
        return $r("sys.symbol.arrow_left_arrow_right");
      case "globe":
        return $r("sys.symbol.compass");
      case "arrow.right":
        return $r("sys.symbol.arrow_right");
      case "arrow.up":
        return $r("sys.symbol.arrow_up");
      case "arrow.down":
        return $r("sys.symbol.arrow_down");
      case "arrow.up.right":
        return $r("sys.symbol.arrow_up_right");
      case "arrow.clockwise":
        return $r("sys.symbol.arrow_clockwise");
      case "plus":
        return $r("sys.symbol.plus");
      case "xmark":
        return $r("sys.symbol.xmark");
      case "chevron.left":
        return $r("sys.symbol.chevron_left");
      case "chevron.right":
        return $r("sys.symbol.chevron_right");
      case "chevron.down":
        return $r("sys.symbol.chevron_down");
      case "chevron.up":
        return $r("sys.symbol.chevron_up");
      case "sidebar":
        return $r("sys.symbol.open_sidebar");
      case "gear":
        return $r("sys.symbol.gearshape");
      case "lock":
        return $r("sys.symbol.lock");
      case "lock.open":
        return $r("sys.symbol.lock_open");
      case "shield.check":
        return $r("sys.symbol.checkmark_shield");
      case "checkmark.circle":
        return $r("sys.symbol.checkmark_circle");
      case "checkmark":
        return $r("sys.symbol.checkmark");
      case "key":
        return $r("sys.symbol.key");
      case "person.2":
        return $r("sys.symbol.person_2");
      case "more":
        return $r("sys.symbol.more");
      case "clipboard":
        return $r("sys.symbol.text_clipboard");
      case "copy":
        return $r("sys.symbol.doc_text_on_doc_text");
      case "share":
        return $r("sys.symbol.share");
      default:
        return $r("sys.symbol.more");
    }
  }

  build() {
    SymbolGlyph(this.resolveSymbol())
      .fontSize(this.iconSize)
      .fontColor([this.iconColor])
      .fontWeight(this.iconWeight)
      .renderingStrategy(SymbolRenderingStrategy.SINGLE)
  }
}
