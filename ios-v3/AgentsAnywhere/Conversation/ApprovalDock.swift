// Native Liquid Glass Approval Dock (`v3poc/ios` styling) wired directly to AAP v0.1 `AAPInteraction`.
// Supports tool permission buttons, free-text feedback, structured multi-field Q&A forms, and OAuth `open_url`.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

struct ApprovalDock: View {
    let interaction: AAPInteraction
    let agentLabel: String
    let totalCount: Int
    var enabled: Bool = true
    let onInteract: (_ interactionID: String, _ actionID: String, _ input: JSONValue?) -> Void
    let onOpenURL: (_ url: URL) -> Void

    @ScaledMetric(relativeTo: .subheadline) private var lineHeight: CGFloat = 20
    @State private var textInputs: [String: String] = [:]
    @State private var formSingleValues: [String: String] = [:]
    @State private var formMultiValues: [String: Set<String>] = [:]
    @State private var formTextValues: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                AppSymbol(roleSymbol, size: 18)
                Text(headerTitle)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if totalCount > 1 {
                    Text("1/\(totalCount)")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }
            .frame(minHeight: 28)

            if let detail = detailText, !detail.isEmpty {
                Text(detail)
                    .font(.system(.subheadline, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, minHeight: lineHeight * 2, alignment: .topLeading)
                    .textSelection(.enabled)
            }

            actionsBody
                .font(.subheadline)
                .disabled(!enabled)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .padding(.horizontal, 24)
        .accessibilityElement(children: .contain)
    }

    private var headerTitle: String {
        if let summary = interaction.summary, !summary.isEmpty {
            return interaction.title
        }
        return "\(agentLabel) 请求确认"
    }

    private var detailText: String? {
        if let summary = interaction.summary, !summary.isEmpty {
            return summary
        }
        return interaction.title
    }

    private var roleSymbol: String {
        switch interaction.role {
        case "permission", "approval": "checkmark.shield"
        case "auth": "key"
        case "question": "hand.raised"
        default: "checkmark.shield"
        }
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
                            AppGlassButton(action.label, systemImage: "globe", style: .prominent) {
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
                    buttonItems(buttons)
                }
                HStack(spacing: 8) {
                    let primarySet = Array(buttons.prefix(2))
                    let overflowSet = Array(buttons.dropFirst(2))
                    buttonItems(primarySet)
                    if !overflowSet.isEmpty {
                        Menu {
                            ForEach(overflowSet) { opt in
                                Button(opt.label, role: opt.tone == "danger" ? .destructive : nil) {
                                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                    onInteract(interaction.id, opt.id, nil)
                                }
                            }
                        } label: {
                            Label("更多", appSymbol: "ellipsis")
                        }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.glass)
                        .buttonBorderShape(.circle)
                        .controlSize(.large)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func buttonItems(_ actions: [AAPInteractionAction]) -> some View {
        ForEach(actions) { action in
            let isDanger = action.tone == "danger"
            let isProminent = action.tone == "accent" || action.tone == "primary" || action.tone == "success"
            AppGlassButton(
                action.label,
                role: isDanger ? .destructive : nil,
                style: isProminent ? .prominent : .regular,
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
                onInteract(interaction.id, action.id, .string(binding.wrappedValue))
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
                                    .background(selected ? Color.primary : Color(uiColor: .secondarySystemFill), in: Capsule())
                                    .foregroundStyle(selected ? Color(uiColor: .systemBackground) : .primary)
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
                                    .background(selected ? Color.primary : Color(uiColor: .secondarySystemFill), in: Capsule())
                                    .foregroundStyle(selected ? Color(uiColor: .systemBackground) : .primary)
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
}
