// Native Liquid Glass Approval Dock pinned above the Composer, wired directly to AAP v0.1 `AAPInteraction`.
// Supports tool permission buttons, free-text feedback, structured multi-field Q&A forms, and OAuth open_url flows.

import AAClientCore
import MeshCall
import SwiftUI

struct ApprovalDock: View {
    let interaction: AAPInteraction
    let totalCount: Int
    var enabled: Bool = true
    let onInteract: (_ interactionID: String, _ actionID: String, _ input: JSONValue?) -> Void
    let onOpenURL: (_ url: URL) -> Void

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @State private var textInputs: [String: String] = [:]
    @State private var formSingleValues: [String: String] = [:]
    @State private var formMultiValues: [String: Set<String>] = [:]
    @State private var formTextValues: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: roleIcon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(roleColor)
                Text(interaction.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if totalCount > 1 {
                    Text("1/\(totalCount)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            if let summary = interaction.summary, !summary.isEmpty {
                Text(summary)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
                    .textSelection(.enabled)
            }

            actionsBody
                .disabled(!enabled)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(GlassSurfaceModifier(cornerRadius: 24, interactive: false, reduceTransparency: reduceTransparency))
        .padding(.horizontal, 18)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var actionsBody: some View {
        let buttons = interaction.actions.filter { $0.kind == "button" }
        let nonButtons = interaction.actions.filter { $0.kind != "button" }

        if !nonButtons.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(nonButtons) { action in
                    switch action.kind {
                    case "text_input":
                        textInputActionView(action)
                    case "form":
                        formActionView(action)
                    case "open_url":
                        if let raw = action.url, let url = URL(string: raw) {
                            AppGlassButton(action.label, systemImage: "safari", style: .prominent) {
                                onOpenURL(url)
                                onInteract(interaction.id, action.id, nil)
                            }
                        }
                    default:
                        AppGlassButton(action.label) {
                            onInteract(interaction.id, action.id, nil)
                        }
                    }
                }
            }
        }

        if !buttons.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    buttonRow(buttons)
                }
                VStack(spacing: 8) {
                    buttonRow(buttons)
                }
            }
            .font(.subheadline)
        }
    }

    @ViewBuilder
    private func buttonRow(_ buttons: [AAPInteractionAction]) -> some View {
        ForEach(buttons) { action in
            let isDanger = action.tone == "danger"
            let isPrimary = action.tone == "accent" || action.tone == "primary" || action.tone == "success"
            AppGlassButton(
                action.label,
                role: isDanger ? .destructive : nil,
                style: isPrimary ? .prominent : .regular,
                maxWidth: .infinity
            ) {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                onInteract(interaction.id, action.id, nil)
            }
        }
    }

    private func textInputActionView(_ action: AAPInteractionAction) -> some View {
        let binding = Binding<String>(
            get: { textInputs[action.id] ?? action.initialValue ?? "" },
            set: { textInputs[action.id] = $0 }
        )
        return HStack(spacing: 8) {
            TextField(action.placeholder ?? action.label, text: binding)
                .textFieldStyle(.roundedBorder)
            AppGlassButton(action.submitLabel ?? "提交", style: .prominent, maxWidth: nil) {
                let value = binding.wrappedValue
                onInteract(interaction.id, action.id, .string(value))
            }
        }
    }

    private func formActionView(_ action: AAPInteractionAction) -> some View {
        let fields = action.fields ?? []
        return VStack(alignment: .leading, spacing: 10) {
            ForEach(fields) { field in
                VStack(alignment: .leading, spacing: 4) {
                    Text(field.label)
                        .font(.caption.weight(.semibold))
                    switch field.input.type {
                    case "single_select":
                        let options = field.input.options ?? []
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(options, id: \.value) { opt in
                                    let selected = formSingleValues[field.id] == opt.value
                                    Button(opt.label) {
                                        UISelectionFeedbackGenerator().selectionChanged()
                                        formSingleValues[field.id] = opt.value
                                    }
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(selected ? Color.accentColor : Color(uiColor: .secondarySystemFill), in: Capsule())
                                    .foregroundStyle(selected ? .white : .primary)
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    case "multi_select":
                        let options = field.input.options ?? []
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(options, id: \.value) { opt in
                                    let selected = formMultiValues[field.id]?.contains(opt.value) == true
                                    Button(opt.label) {
                                        UISelectionFeedbackGenerator().selectionChanged()
                                        var set = formMultiValues[field.id] ?? []
                                        if selected { set.remove(opt.value) } else { set.insert(opt.value) }
                                        formMultiValues[field.id] = set
                                    }
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(selected ? Color.accentColor : Color(uiColor: .secondarySystemFill), in: Capsule())
                                    .foregroundStyle(selected ? .white : .primary)
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    default:
                        let binding = Binding<String>(
                            get: { formTextValues[field.id] ?? field.input.defaultValue ?? "" },
                            set: { formTextValues[field.id] = $0 }
                        )
                        TextField(field.input.placeholder ?? field.label, text: binding)
                            .textFieldStyle(.roundedBorder)
                    }
                }
            }

            AppGlassButton(action.submitLabel ?? action.label, style: .prominent) {
                var payload: [String: JSONValue] = [:]
                for field in fields {
                    switch field.input.type {
                    case "single_select":
                        if let v = formSingleValues[field.id] { payload[field.id] = .string(v) }
                    case "multi_select":
                        let vals = Array(formMultiValues[field.id] ?? []).sorted().map { JSONValue.string($0) }
                        payload[field.id] = .array(vals)
                    default:
                        payload[field.id] = .string(formTextValues[field.id] ?? field.input.defaultValue ?? "")
                    }
                }
                onInteract(interaction.id, action.id, .object(payload))
            }
        }
    }

    private var roleIcon: String {
        switch interaction.role {
        case "permission": return "checkmark.shield"
        case "question": return "questionmark.circle"
        case "plan_review": return "doc.text.magnifyingglass"
        default: return "bell.badge"
        }
    }

    private var roleColor: Color {
        switch interaction.role {
        case "permission": return .orange
        case "question": return .blue
        case "plan_review": return .purple
        default: return .primary
        }
    }
}
