import { AppTheme } from "../theme/AppTheme";

/**
 * Brand wordmark matching `ios-v3/AgentsAnywhere/Components/AAWordmark.swift`:
 * `"Agents Anywhere\u2009"` rendered in bundled `Caveat` medium font (`rawfile/fonts/caveat_wght.ttf`).
 */
@Component
export struct AAWordmark {
  @Prop wordSize: number = 42;
  @Prop isDark: boolean = false;

  build() {
    Text("Agents Anywhere\u2009")
      .fontFamily("Caveat")
      .fontSize(this.wordSize)
      .fontWeight(FontWeight.Medium)
      .fontColor(AppTheme.primaryText(this.isDark))
      .maxLines(1)
      .textOverflow({ overflow: TextOverflow.Clip })
  }
}
