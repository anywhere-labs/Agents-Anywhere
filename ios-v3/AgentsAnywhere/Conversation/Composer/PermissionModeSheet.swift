// Native Permission Mode picker sheet (`{agent} 可以做什么`), 1:1 aligned with Web v3 `ModePicker`
// in `web-v3/components/conversation/config-pickers.tsx` and styled with the app's shared monochrome sheet system.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

struct PermissionModeSheet: View {
    let selection: AAPSelection
    let agentLabel: String
    let onSelect: (_ value: JSONValue) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let options = selection.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: selection)

        NavigationStack {
            WebAlignedList {
                Section {
                    ForEach(options, id: \.value) { opt in
                        let selected = opt.value == current
                        let level = ComposerModeLevel.resolve(value: opt.value)
                        Button {
                            guard !selected else {
                                dismiss()
                                return
                            }
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onSelect(.string(opt.value))
                            dismiss()
                        } label: {
                            HStack(alignment: .center, spacing: 12) {
                                AppSymbol(level.symbolName, size: 18)
                                    .foregroundStyle(
                                        level.isElevatedWarning
                                            ? Color.orange
                                            : AppTheme.secondaryText(colorScheme)
                                    )
                                    .frame(width: 22, alignment: .center)

                                VStack(alignment: .leading, spacing: 3) {
                                    Text(opt.label)
                                        .font(.body.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                        .lineLimit(2)

                                    if let desc = opt.description, !desc.isEmpty {
                                        Text(desc)
                                            .font(.caption)
                                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }

                                Spacer(minLength: 8)

                                if selected {
                                    AppSymbol("checkmark", size: 16)
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                }
                            }
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(selection.disabled == true)
                    }
                } footer: {
                    if let reason = selection.disabledReason, !reason.isEmpty, selection.disabled == true {
                        Text(reason)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle("\(agentLabel) 可以做什么")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }
}
