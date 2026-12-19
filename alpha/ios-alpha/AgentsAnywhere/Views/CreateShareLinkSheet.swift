import AAClientCore
import SwiftUI

/// Compact modal sheet for generating and sharing a device invitation link.
/// Extracted from `DeviceSettingsSheet.swift` and aligned with `.appSheetPresentation(.compact)`,
/// `SheetCloseToolbar`, `AppGlassButton`, and Lucide `AppSymbol`.
struct CreateShareLinkSheet: View {
    @Binding var expiryHours: Int
    let creating: Bool
    @Binding var createdShareURL: String?
    let onCreate: () async -> Void
    let onCopy: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var copiedRecently = false

    private func expiryLabel(for hours: Int) -> String {
        switch hours {
        case 1: return "1 小时"
        case 24: return "24 小时"
        case 168: return "7 天"
        case 720: return "30 天"
        default: return "\(hours) 小时"
        }
    }

    var body: some View {
        NavigationStack {
            WebAlignedList {
                if let shareURL = createdShareURL {
                    Section {
                        Text(shareURL)
                            .font(.system(.footnote, design: .monospaced))
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                            .lineLimit(4)
                            .padding(.vertical, 4)
                    } header: {
                        Text("邀请链接（请仅发给可信任的人）")
                    } footer: {
                        Text("请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。")
                    }
                } else {
                    Section {
                        Picker("链接有效期", selection: $expiryHours) {
                            ForEach(DeviceSharingPolicy.expiryHourOptions, id: \.self) { hours in
                                Text(expiryLabel(for: hours)).tag(hours)
                            }
                        }
                        .disabled(creating)
                    } header: {
                        Text("链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。")
                            .textCase(nil)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } footer: {
                        Text("请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。")
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bottomActionBar
            }
            .navigationTitle("生成分享链接")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar(disabled: creating) {
                    dismiss()
                }
            }
        }
        .appSheetPresentation(.compact)
        .interactiveDismissDisabled(creating)
    }

    private var bottomActionBar: some View {
        VStack(spacing: 10) {
            if let shareURL = createdShareURL {
                HStack(spacing: 10) {
                    AppGlassButton(
                        copiedRecently ? "已复制" : "复制链接",
                        systemImage: copiedRecently ? "checkmark" : "doc.on.doc",
                        style: .regular
                    ) {
                        onCopy(shareURL)
                        copiedRecently = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedRecently = false
                        }
                    }

                    if let url = URL(string: shareURL) {
                        ShareLink(item: url) {
                            HStack(spacing: 10) {
                                AppSymbol("square.and.arrow.up")
                                Text("分享")
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.glassProminent)
                        .tint(AppTheme.primaryControlBackground(colorScheme))
                        .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                        .buttonBorderShape(.capsule)
                        .controlSize(.large)
                    }
                }

                AppGlassButton("再生成一个", systemImage: "link", style: .regular) {
                    copiedRecently = false
                    createdShareURL = nil
                }
            } else {
                AppGlassButton(
                    creating ? "正在生成…" : "生成链接",
                    systemImage: "link",
                    style: .prominent,
                    isLoading: creating
                ) {
                    Task { await onCreate() }
                }
            }
        }
        .frame(maxWidth: 520)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 18)
        .padding(.top, 16)
        .padding(.bottom, 16)
        .background {
            LinearGradient(
                colors: [
                    AppTheme.appBackground(colorScheme).opacity(0),
                    AppTheme.appBackground(colorScheme).opacity(0.92),
                    AppTheme.appBackground(colorScheme),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        }
    }
}
