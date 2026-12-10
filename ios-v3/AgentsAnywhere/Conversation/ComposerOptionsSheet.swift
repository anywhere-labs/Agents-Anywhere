// V2 / v3poc `ComposerOptionsSheet`:
// 1. Two side-by-side attachment tiles (`照片` / `文件`) on `ComposerOptionSurface`
// 2. Dynamic AAP v0.1 `selections` (Model, Mode, Reasoning Effort, toggles) with `InlineSelectionButton`
// 3. `ContextRing` context window usage (`usage.contextUsedTokens / contextLimitTokens`)

import AAClientCore
import MeshCall
import SwiftUI

struct ComposerOptionsSheet: View {
    let selections: [AAPSelection]
    let usage: AAPUsageSummary?
    let onPhotos: () -> Void
    let onFiles: () -> Void
    let onSelectOption: (_ id: String, _ value: JSONValue) -> Void

    @State private var path: [String] = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(spacing: 22) {
                    HStack(spacing: 12) {
                        attachmentTile("照片", icon: "photo.on.rectangle", action: onPhotos)
                        attachmentTile("文件", icon: "doc", action: onFiles)
                    }

                    if !selections.isEmpty {
                        VStack(spacing: 0) {
                            ForEach(Array(selections.enumerated()), id: \.element.id) { index, sel in
                                if index > 0 {
                                    Divider().padding(.leading, 52)
                                }
                                selectionEntry(sel)
                            }
                        }
                        .background { ComposerOptionSurface() }
                    } else {
                        Text("Agent 还没有报告可调整的设置")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }

                    if let usage,
                       let used = usage.contextUsedTokens,
                       let limit = usage.contextLimitTokens,
                       limit > 0 {
                        let fraction = Double(used) / Double(limit)
                        HStack(spacing: 14) {
                            ContextRing(fraction: fraction)
                                .frame(width: 23, height: 23)
                            VStack(alignment: .leading, spacing: 5) {
                                Text("上下文")
                                    .font(.body)
                                Text("\(Int((fraction * 100).rounded()))% · \(used / 1000)k / \(limit / 1000)k tokens")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(16)
                        .background { ComposerOptionSurface() }
                    }
                }
                .padding(20)
            }
            .buttonStyle(.plain)
            .navigationTitle("对话选项")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: String.self) { id in
                if let sel = selections.first(where: { $0.id == id }) {
                    selectionDetailPage(sel)
                }
            }
            .toolbar { SheetCloseToolbar { dismiss() } }
        }
        .appSheetPresentation(.compact)
    }

    static func icon(for role: String) -> String {
        switch role {
        case "model": "sparkles"
        case "mode", "permission": "checkmark.shield"
        case "thought_level", "reasoning", "effort": "bolt"
        default: "slider.horizontal.3"
        }
    }

    private func attachmentTile(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 12) {
                AppSymbol(icon, size: 27)
                    .foregroundStyle(.primary)
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 104)
            .background { ComposerOptionSurface() }
        }
    }

    @ViewBuilder
    private func selectionEntry(_ sel: AAPSelection) -> some View {
        if sel.kind == "toggle" {
            HStack(spacing: 14) {
                AppSymbol(Self.icon(for: sel.role), size: 20)
                    .frame(width: 23)
                Text(sel.label)
                    .font(.body)
                    .foregroundStyle(.primary)
                Spacer(minLength: 8)
                Toggle("", isOn: Binding(
                    get: { sel.boolValue ?? false },
                    set: { onSelectOption(sel.id, .bool($0)) }
                ))
                .labelsHidden()
                .tint(.green)
                .disabled(sel.disabled == true)
            }
            .padding(16)
        } else {
            NavigationLink(value: sel.id) {
                HStack(spacing: 14) {
                    AppSymbol(Self.icon(for: sel.role), size: 20)
                        .frame(width: 23)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(sel.label)
                            .font(.body)
                        Text(currentValueLabel(for: sel))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    AppSymbol("chevron.right", size: 14)
                        .foregroundStyle(.secondary)
                }
                .foregroundStyle(.primary)
                .padding(16)
                .contentShape(Rectangle())
            }
            .disabled(sel.disabled == true)
        }
    }

    private func currentValueLabel(for sel: AAPSelection) -> String {
        let cur = sel.stringValue ?? sel.values?.first ?? ""
        if let matched = sel.options?.first(where: { $0.value == cur }) {
            return matched.label
        }
        return cur.isEmpty ? "默认" : cur
    }

    private func selectionDetailPage(_ sel: AAPSelection) -> some View {
        let options = sel.options ?? []
        let current = sel.stringValue ?? sel.values?.first ?? ""
        return List {
            Section {
                ForEach(options, id: \.value) { opt in
                    InlineSelectionButton(
                        title: opt.label,
                        detail: opt.description,
                        isSelected: opt.value == current
                    ) {
                        onSelectOption(sel.id, .string(opt.value))
                        path.removeAll()
                    }
                }
            } footer: {
                if let desc = options.first(where: { $0.value == current })?.description, !desc.isEmpty {
                    Text(desc)
                } else if let reason = sel.disabledReason, !reason.isEmpty {
                    Text(reason)
                }
            }
        }
        .navigationTitle(sel.label)
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ComposerOptionSurface: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let dark = colorScheme == .dark
        RoundedRectangle(cornerRadius: 22, style: .continuous)
            .fill(
                (dark ? Color(white: 0.17) : Color.white)
                    .opacity(reduceTransparency || contrast == .increased ? 1 : 0.92)
            )
    }
}

struct ContextRing: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle()
                .stroke(.secondary.opacity(0.25), lineWidth: 3)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(
                    fraction > 0.8 ? Color.orange : Color.primary,
                    style: StrokeStyle(lineWidth: 3, lineCap: .round)
                )
                .rotationEffect(.degrees(-90))
        }
        .accessibilityLabel("上下文已用 \(Int((fraction * 100).rounded()))%")
    }
}
