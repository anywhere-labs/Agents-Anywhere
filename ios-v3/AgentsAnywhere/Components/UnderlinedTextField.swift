import SwiftUI
import UIKit

/// V2's minimal underlined text field (`ManualLoginView`), extended with optional password visibility toggle.
struct UnderlinedTextField: View {
    let placeholder: String
    @Binding var text: String
    var isSecure: Bool = false
    var keyboardType: UIKeyboardType = .default
    var textContentType: UITextContentType? = nil
    var submitLabel: SubmitLabel = .done
    var onSubmit: () -> Void = {}

    @State private var revealsPassword = false

    var body: some View {
        HStack(spacing: 10) {
            Group {
                if isSecure && !revealsPassword {
                    SecureField(placeholder, text: $text)
                } else {
                    TextField(placeholder, text: $text)
                }
            }
            .textFieldStyle(.plain)
            .textInputAutocapitalization(.never)
            .keyboardType(keyboardType)
            .autocorrectionDisabled()
            .textContentType(textContentType)
            .submitLabel(submitLabel)
            .onSubmit(onSubmit)
            .font(.title3)

            if isSecure && !text.isEmpty {
                Button {
                    revealsPassword.toggle()
                } label: {
                    AppSymbol(revealsPassword ? "eye.slash" : "eye", size: 18)
                        .foregroundStyle(.secondary)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(revealsPassword ? "隐藏密码" : "显示密码")
            }
        }
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) {
            Divider()
        }
    }
}
