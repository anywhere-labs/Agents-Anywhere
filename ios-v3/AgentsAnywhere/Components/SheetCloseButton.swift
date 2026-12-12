import SwiftUI

struct SheetCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(role: .close, action: action) {
            Label("关闭", appSymbol: "xmark")
        }
        .labelStyle(.iconOnly)
        .keyboardShortcut(.cancelAction)
    }
}

/// Sheet dismissal uses a consistent trailing circular Liquid Glass X (matching `AccountSettingsSheet`
/// and `DeviceSettingsSheet`), keeping the top-left slot clear for native Back navigation on pushed pages.
struct SheetCloseToolbar: ToolbarContent {
    var disabled = false
    let action: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            SheetCloseButton(action: action).disabled(disabled)
        }
    }
}

struct SheetEditorToolbar: ToolbarContent {
    var saveTitle = "保存"
    var isWorking = false
    var saveDisabled = false
    let onCancel: () -> Void
    let onSave: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            SheetCloseButton(action: onCancel).disabled(isWorking)
        }
        SheetSaveToolbar(saveTitle: saveTitle, isWorking: isWorking, saveDisabled: saveDisabled, onSave: onSave)
    }
}

struct SheetSaveToolbar: ToolbarContent {
    var saveTitle = "保存"
    var isWorking = false
    var saveDisabled = false
    let onSave: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button(role: .confirm, action: onSave) {
                Text(saveTitle)
                    .opacity(isWorking ? 0 : 1)
                    .overlay {
                        if isWorking { WebSpinner(size: 15, color: .primary) }
                    }
            }
            .disabled(isWorking || saveDisabled)
            .keyboardShortcut("s", modifiers: .command)
        }
    }
}

extension View {
    func confirmDiscardChanges(_ isPresented: Binding<Bool>, onDiscard: @escaping () -> Void) -> some View {
        confirmationDialog("放弃未保存的更改？", isPresented: isPresented, titleVisibility: .visible) {
            Button("放弃更改", role: .destructive, action: onDiscard)
            Button("继续编辑", role: .cancel) {}
        }
    }
}
