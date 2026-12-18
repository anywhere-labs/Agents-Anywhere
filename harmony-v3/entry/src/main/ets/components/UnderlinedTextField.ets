import { AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/UnderlinedTextField.swift`.
 */
@Component
export struct UnderlinedTextField {
  @Prop label: string = "";
  @Prop placeholder: string = "";
  @Link value: string;
  @Prop isPassword: boolean = false;
  @Prop isEmail: boolean = false;
  @Prop isUrl: boolean = false;
  @Prop isDark: boolean = false;
  onSubmitAction: () => void = () => {};

  @State private focused: boolean = false;

  private inputType(): InputType {
    if (this.isPassword) {
      return InputType.Password;
    }
    if (this.isEmail) {
      return InputType.Email;
    }
    if (this.isUrl) {
      return InputType.URL;
    }
    return InputType.Normal;
  }

  build() {
    Column({ space: 6 }) {
      if (this.label.length > 0) {
        Text(this.label)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(AppTheme.secondaryText(this.isDark))
          .width("100%")
      }

      TextInput({ text: this.value, placeholder: this.placeholder })
        .type(this.inputType())
        .fontSize(16)
        .fontColor(AppTheme.primaryText(this.isDark))
        .placeholderColor(AppTheme.tertiaryText(this.isDark))
        .caretColor(AppTheme.primaryText(this.isDark))
        .backgroundColor(Color.Transparent)
        .padding({ left: 0, right: 0, top: 8, bottom: 10 })
        .width("100%")
        .onChange((next: string) => {
          this.value = next;
        })
        .onFocus(() => {
          this.focused = true;
        })
        .onBlur(() => {
          this.focused = false;
        })
        .onSubmit(() => {
          this.onSubmitAction();
        })

      Divider()
        .strokeWidth(this.focused ? 1.5 : 0.8)
        .color(this.focused ? AppTheme.primaryText(this.isDark) : AppTheme.borderStrong(this.isDark))
        .animation({ duration: 150, curve: Curve.EaseOut })
    }
    .width("100%")
    .alignItems(HorizontalAlign.Start)
  }
}
