// Floating iOS 26 Liquid Glass row sitting directly above `ChatComposer` / `ApprovalDock`:
// combines the expandable Todo checklist capsule (`待办 done/total ⌃`) and the Scroll-to-Bottom
// (`↓ 到底部`) capsule inside one shared `GlassEffectContainer`, with a floating Liquid Glass
// checklist card when expanded (1:1 parity with `web-v3/components/conversation/todo-pill.tsx`).

import AAClientCore
import SwiftUI
import UIKit

struct ConversationFloatingPillRow: View {
    let showsTodo: Bool
    let progress: AAPChecklistProgress?
    let entries: [AAPChecklistEntry]?
    let isLoadingTodo: Bool
    let todoError: String?
    let showsScrollToBottom: Bool
    @Binding var isTodoExpanded: Bool
    let onRetryTodo: () -> Void
    let onScrollToBottom: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Namespace private var pillGlass

    private var effectiveExpanded: Bool {
        showsTodo && isTodoExpanded && progress != nil
    }

    private var softFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.05)
    }

    private var hairlineColor: Color {
        colorScheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.07)
    }

    var body: some View {
        VStack(spacing: 8) {
            if effectiveExpanded, let progress {
                expandedChecklistCard(progress: progress)
                    .padding(.horizontal, ChatControlMetrics.expandedHorizontalInset)
                    .chromeRegion("todo_card")
                    .transition(
                        .asymmetric(
                            insertion: .scale(scale: 0.94, anchor: .bottom).combined(with: .opacity),
                            removal: .scale(scale: 0.96, anchor: .bottom).combined(with: .opacity)
                        )
                    )
            }

            if showsTodo || showsScrollToBottom {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        if showsTodo, let progress {
                            todoTriggerPill(progress: progress)
                                .glassEffectID("floating.todo", in: pillGlass)
                                .transition(.scale(scale: 0.85).combined(with: .opacity))
                        }

                        if showsScrollToBottom {
                            scrollToBottomPill
                                .glassEffectID("floating.end", in: pillGlass)
                                .transition(.scale(scale: 0.85).combined(with: .opacity))
                        }
                    }
                }
                .chromeRegion("pill")
                .padding(.bottom, 6)
            }
        }
        .animation(reduceMotion ? nil : .interactiveSpring(response: 0.30, dampingFraction: 0.86), value: effectiveExpanded)
        .animation(reduceMotion ? nil : .smooth(duration: 0.22), value: showsTodo)
        .animation(reduceMotion ? nil : .smooth(duration: 0.20), value: showsScrollToBottom)
    }

    // MARK: - Todo Trigger Capsule

    private func todoTriggerPill(progress: AAPChecklistProgress) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            isTodoExpanded.toggle()
        } label: {
            HStack(spacing: 6) {
                Group {
                    if progress.hasFailed {
                        AppSymbol("exclamationmark.circle", size: 14)
                            .foregroundStyle(.red)
                    } else if progress.hasInProgress {
                        WebSpinner(size: 14)
                    } else {
                        AppSymbol("list.clipboard", size: 14)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                }
                .frame(width: 15, height: 15)

                Text(progress.total > 0 ? "待办 \(progress.done)/\(progress.total)" : "待办事项")
                    .font(.footnote.weight(.medium).monospacedDigit())
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                AppSymbol("chevron.up", size: 12)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .rotationEffect(.degrees(effectiveExpanded ? 180 : 0))
            }
            .padding(.horizontal, 13)
            .frame(height: 36)
            .glassEffect(.regular.interactive(), in: .capsule)
            .frame(minHeight: 44)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(progress.total > 0 ? "待办事项，已完成 \(progress.done) 项，共 \(progress.total) 项" : "待办事项")
        .accessibilityHint(effectiveExpanded ? "轻点收起清单" : "轻点展开清单")
    }

    // MARK: - Scroll-to-Bottom Capsule / Compact Circle

    private var scrollToBottomPill: some View {
        let isCompactCircle = showsTodo && progress != nil
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onScrollToBottom()
        } label: {
            HStack(spacing: isCompactCircle ? 0 : 6) {
                AppSymbol("arrow.down", size: isCompactCircle ? 15 : 14)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                if !isCompactCircle {
                    Text("到底部")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)
                        .fixedSize()
                        .transition(.opacity.combined(with: .scale(scale: 0.85, anchor: .leading)))
                }
            }
            .padding(.horizontal, isCompactCircle ? 0 : 14)
            .frame(width: isCompactCircle ? 36 : nil, height: 36)
            .glassEffect(.regular.interactive(), in: .capsule)
            .frame(minHeight: 44)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("滚动到底部")
    }

    // MARK: - Expanded Liquid Glass Checklist Card

    private func expandedChecklistCard(progress: AAPChecklistProgress) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(spacing: 8) {
                AppSymbol("list.clipboard", size: 15)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))

                Text("待办事项")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                if progress.total > 0 {
                    Text("\(progress.done)/\(progress.total)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(softFill, in: Capsule())
                }

                Spacer(minLength: 8)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    isTodoExpanded = false
                } label: {
                    AppSymbol("xmark", size: 13)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .frame(width: 28, height: 28)
                        .background(softFill, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("收起待办事项")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            // Progress hairline
            if progress.total > 0 {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Rectangle()
                            .fill(hairlineColor)
                        Rectangle()
                            .fill(
                                progress.hasFailed
                                    ? Color.red
                                    : (progress.done >= progress.total ? Color.green : AppTheme.primaryText(colorScheme).opacity(0.72))
                            )
                            .frame(width: proxy.size.width * progress.fraction)
                            .animation(reduceMotion ? nil : .smooth(duration: 0.28), value: progress.fraction)
                    }
                }
                .frame(height: 2)
            } else {
                Rectangle()
                    .fill(hairlineColor)
                    .frame(height: 0.5)
            }

            // Checklist Body
            if let entries, !entries.isEmpty {
                let totalChars = entries.reduce(0) { $0 + $1.text.count }
                let needsScroll = entries.count > 6 || totalChars > 220
                let listContent = VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        checklistRow(entry)
                        if index < entries.count - 1 {
                            Rectangle()
                                .fill(hairlineColor)
                                .frame(height: 0.5)
                                .padding(.leading, 38)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)

                if needsScroll {
                    ScrollView {
                        listContent
                    }
                    .scrollIndicators(.automatic)
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(height: verticalSizeClass == .compact ? 140 : 244)
                } else {
                    listContent
                }
            } else if let todoError, !isLoadingTodo {
                HStack(spacing: 10) {
                    AppSymbol("exclamationmark.circle", size: 15)
                        .foregroundStyle(.red)
                    Text(todoError.isEmpty ? "无法加载待办事项" : todoError)
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(2)
                    Spacer(minLength: 6)
                    Button("重试") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onRetryTodo()
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(softFill, in: Capsule())
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                HStack(spacing: 8) {
                    WebSpinner(size: 15)
                    Text("正在加载待办事项…")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
        }
        .frame(maxWidth: 420, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
    }

    private func checklistRow(_ entry: AAPChecklistEntry) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Group {
                switch entry.status {
                case "completed":
                    AppSymbol("checkmark.circle", size: 15)
                        .foregroundStyle(.green)
                case "in_progress":
                    WebSpinner(size: 14)
                case "failed":
                    AppSymbol("exclamationmark.circle", size: 15)
                        .foregroundStyle(.red)
                case "skipped":
                    AppSymbol("minus.circle", size: 15)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme).opacity(0.75))
                default:
                    AppSymbol("circle", size: 15)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme).opacity(0.65))
                }
            }
            .frame(width: 16, height: 18)
            .padding(.top, 1)

            Text(entry.text)
                .font(.footnote.weight(entry.status == "in_progress" ? .semibold : .regular))
                .foregroundStyle(rowTextColor(for: entry.status))
                .strikethrough(entry.status == "completed" || entry.status == "skipped", color: AppTheme.secondaryText(colorScheme).opacity(0.45))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 9)
    }

    private func rowTextColor(for status: String) -> Color {
        switch status {
        case "completed":
            return AppTheme.secondaryText(colorScheme)
        case "in_progress":
            return AppTheme.primaryText(colorScheme)
        case "failed":
            return .red
        case "skipped":
            return AppTheme.secondaryText(colorScheme).opacity(0.8)
        default:
            return AppTheme.primaryText(colorScheme).opacity(0.86)
        }
    }
}
