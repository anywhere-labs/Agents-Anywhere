// iOS 26 Dynamic Island & Lock Screen Live Activity widget for Agents Anywhere v3.
// Reuses `NotificationAgentMarks`, `SVGPathParser`, and `NotificationDeviceColor` directly
// from `AAClientCore` so Agent vector marks and 8-color device dots match the sidebar 1:1.
// Supports both 1-session (legacy single-session parity) and 2–3-session multi-row layouts
// with per-row `Link` deep-linking while strictly preserving the existing visual system.

import AAClientCore
import ActivityKit
import SwiftUI
import WidgetKit

struct SessionLiveActivityWidget: Widget {
    private static let lockScreenCardColor = Color(red: 0.09, green: 0.09, blue: 0.11)

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SessionActivityAttributes.self) { context in
            let fallback = context.attributes.staticContext
            let visibleSessions = context.state.resolvedSessions(fallback: fallback)
            let primary = visibleSessions[0]
            let overflowCount = context.state.overflowSessionCount(fallback: fallback)
            let alertFocus = context.state.alertFocus

            Group {
                if visibleSessions.count <= 1 {
                    LockScreenActivityView(item: primary)
                } else {
                    LockScreenMultiSessionView(
                        sessions: visibleSessions,
                        overflowCount: overflowCount,
                        alertFocus: alertFocus,
                        dotCutoutColor: Self.lockScreenCardColor
                    )
                }
            }
            .widgetURL(context.state.effectiveTapURL(fallback: fallback))
            .activityBackgroundTint(Self.lockScreenCardColor.opacity(0.92))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let fallback = context.attributes.staticContext
            let visibleSessions = context.state.resolvedSessions(fallback: fallback)
            let primary = visibleSessions[0]
            let overflowCount = context.state.overflowSessionCount(fallback: fallback)
            let alertFocus = context.state.alertFocus
            let keylinePhase = context.state.effectiveKeylinePhase(fallback: fallback)

            return DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    if visibleSessions.count <= 1 {
                        ExpandedBottomContent(item: primary)
                            .padding(.horizontal, 12)
                            .padding(.top, 2)
                            .padding(.bottom, 8)
                    } else {
                        ExpandedMultiSessionList(
                            sessions: visibleSessions,
                            overflowCount: overflowCount,
                            alertFocus: alertFocus
                        )
                        .padding(.horizontal, 14)
                        .padding(.top, 2)
                        .padding(.bottom, overflowCount > 0 ? 6 : 8)
                    }
                }
            } compactLeading: {
                LiveActivityBadgeView(
                    agentID: primary.encrypted ? nil : primary.agentID,
                    deviceID: primary.deviceID,
                    deviceColor: primary.deviceColor,
                    encrypted: primary.encrypted,
                    size: 22,
                    showTileBackground: false,
                    dotCutoutColor: .black
                )
            } compactTrailing: {
                CompactTrailingView(item: primary, alertFocus: alertFocus)
            } minimal: {
                MinimalIslandView(item: primary, alertFocus: alertFocus)
            }
            .widgetURL(context.state.effectiveTapURL(fallback: fallback))
            .keylineTint(keylineTint(for: keylinePhase))
        }
    }

    private func keylineTint(for phase: LiveActivityPhase) -> Color {
        switch phase {
        case .waitingApproval:
            return Color(red: 0.98, green: 0.75, blue: 0.15)
        case .waitingQuestion:
            return Color(red: 0.38, green: 0.72, blue: 0.99)
        case .completed:
            return Color(red: 0.29, green: 0.87, blue: 0.50)
        case .error:
            return Color(red: 0.97, green: 0.44, blue: 0.44)
        case .running:
            return Color.white.opacity(0.28)
        }
    }
}

// MARK: - Lock Screen / StandBy Live Activity Card

private struct LockScreenActivityView: View {
    let item: LiveActivitySessionItem

    private var displayTitle: String {
        if item.encrypted {
            return "已加密"
        }
        return item.title.isEmpty ? "正在处理对话" : item.title
    }

    var body: some View {
        VStack(alignment: .leading, spacing: item.encrypted ? 0 : 11) {
            HStack(alignment: .center, spacing: 11) {
                LiveActivityBadgeView(
                    agentID: item.encrypted ? nil : item.agentID,
                    deviceID: item.deviceID,
                    deviceColor: item.deviceColor,
                    encrypted: item.encrypted,
                    size: 30,
                    showTileBackground: false,
                    dotCutoutColor: Color(red: 0.09, green: 0.09, blue: 0.11)
                )

                VStack(alignment: .leading, spacing: 2) {
                    Text(displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if !item.subtitleText.isEmpty {
                        Text(item.subtitleText)
                            .font(.caption)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .foregroundStyle(.white.opacity(0.62))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                ExpandedStatusPill(item: item)
            }

            if !item.encrypted {
                if item.phase == .waitingApproval {
                    HStack(spacing: 6) {
                        Text(item.detail ?? "Agent 等待你的确认 · 轻点前往审批")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color(red: 0.99, green: 0.83, blue: 0.30))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color(red: 0.99, green: 0.83, blue: 0.30))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.16),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                } else if item.phase == .waitingQuestion {
                    HStack(spacing: 6) {
                        Text(item.detail ?? "Agent 有个问题 · 轻点查看并回复")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color(red: 0.56, green: 0.82, blue: 1.0))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color(red: 0.56, green: 0.82, blue: 1.0))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        Color(red: 0.22, green: 0.58, blue: 0.98).opacity(0.16),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                } else if item.hasTodoProgress {
                    VStack(alignment: .leading, spacing: 6) {
                        ProgressBarTrack(
                            fraction: item.todoFraction,
                            fillColor: .white
                        )
                        Text(item.detail ?? "正在执行任务…")
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.78))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                } else if let detail = nonRedundantDetail(for: item) {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(
                            item.phase == .error
                                ? Color(red: 0.99, green: 0.65, blue: 0.65)
                                : .white.opacity(0.72)
                        )
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }
}

private struct LockScreenMultiSessionView: View {
    let sessions: [LiveActivitySessionItem]
    let overflowCount: Int
    let alertFocus: LiveActivityAlertFocus?
    let dotCutoutColor: Color

    private var rowVerticalPadding: CGFloat {
        if sessions.count >= 3 {
            return overflowCount > 0 ? 5.5 : 6.5
        }
        return 7.5
    }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(sessions.enumerated()), id: \.element.id) { index, item in
                let isFocusedAlert = (alertFocus?.sessionKey == item.id)
                let showPinnedBadge = (index == 0 && alertFocus != nil)

                MultiSessionRow(
                    item: item,
                    dotCutoutColor: dotCutoutColor,
                    titleFont: .subheadline.weight(.semibold),
                    subtitleFont: .caption,
                    subtitleOpacity: 0.62,
                    rowVerticalPadding: rowVerticalPadding,
                    compactPill: false,
                    isPinnedSlot: showPinnedBadge,
                    isAlertFocused: isFocusedAlert,
                    alertFocusDetail: isFocusedAlert ? alertFocus?.detail : nil
                )

                if index < sessions.count - 1 {
                    Rectangle()
                        .fill(Color.white.opacity(0.08))
                        .frame(height: 0.5)
                }
            }

            if overflowCount > 0 {
                Text("另有 \(overflowCount) 个对话运行中")
                    .font(.caption2)
                    .foregroundStyle(.white.opacity(0.45))
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.top, 3)
                    .padding(.bottom, 1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
    }
}

// MARK: - Dynamic Island Subviews

private struct ExpandedBottomContent: View {
    let item: LiveActivitySessionItem

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            LiveActivityBadgeView(
                agentID: item.encrypted ? nil : item.agentID,
                deviceID: item.deviceID,
                deviceColor: item.deviceColor,
                encrypted: item.encrypted,
                size: 36,
                showTileBackground: false,
                dotCutoutColor: .black
            )

            VStack(alignment: .leading, spacing: item.encrypted ? 0 : 7) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .center, spacing: 8) {
                        Text(item.encrypted ? "已加密" : (item.title.isEmpty ? "正在处理对话" : item.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        ExpandedStatusPill(item: item)
                            .fixedSize()
                    }

                    if !item.subtitleText.isEmpty {
                        Text(item.subtitleText)
                            .font(.caption)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .foregroundStyle(.white.opacity(0.58))
                    }
                }

                if !item.encrypted {
                    if item.phase == .waitingApproval {
                        HStack(spacing: 6) {
                            Text(item.detail ?? "请求确认 · 轻点前往审批")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color(red: 0.99, green: 0.83, blue: 0.30))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Color(red: 0.99, green: 0.83, blue: 0.30))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.18),
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                    } else if item.phase == .waitingQuestion {
                        HStack(spacing: 6) {
                            Text(item.detail ?? "Agent 有个问题 · 轻点查看并回复")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color(red: 0.56, green: 0.82, blue: 1.0))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Color(red: 0.56, green: 0.82, blue: 1.0))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            Color(red: 0.22, green: 0.58, blue: 0.98).opacity(0.18),
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                    } else if item.hasTodoProgress {
                        Text(item.detail ?? "正在执行任务…")
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.78))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else if let detail = nonRedundantDetail(for: item) {
                        Text(detail)
                            .font(.caption)
                            .foregroundStyle(
                                item.phase == .error
                                    ? Color(red: 0.99, green: 0.65, blue: 0.65)
                                    : .white.opacity(0.72)
                            )
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct ExpandedMultiSessionList: View {
    let sessions: [LiveActivitySessionItem]
    let overflowCount: Int
    let alertFocus: LiveActivityAlertFocus?

    private var rowVerticalPadding: CGFloat {
        if sessions.count >= 3 {
            return overflowCount > 0 ? 3.5 : 4.5
        }
        return 6
    }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(sessions.enumerated()), id: \.element.id) { index, item in
                let isFocusedAlert = (alertFocus?.sessionKey == item.id)
                let showPinnedBadge = (index == 0 && alertFocus != nil)

                MultiSessionRow(
                    item: item,
                    dotCutoutColor: .black,
                    titleFont: .footnote.weight(.semibold),
                    subtitleFont: .caption2,
                    subtitleOpacity: 0.58,
                    rowVerticalPadding: rowVerticalPadding,
                    compactPill: true,
                    isPinnedSlot: showPinnedBadge,
                    isAlertFocused: isFocusedAlert,
                    alertFocusDetail: isFocusedAlert ? alertFocus?.detail : nil
                )

                if index < sessions.count - 1 {
                    Rectangle()
                        .fill(Color.white.opacity(0.08))
                        .frame(height: 0.5)
                }
            }

            if overflowCount > 0 {
                Text("另有 \(overflowCount) 个对话运行中")
                    .font(.caption2)
                    .foregroundStyle(.white.opacity(0.45))
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.top, 2)
            }
        }
    }
}

private struct MultiSessionRow: View {
    let item: LiveActivitySessionItem
    let dotCutoutColor: Color
    let titleFont: Font
    let subtitleFont: Font
    let subtitleOpacity: Double
    let rowVerticalPadding: CGFloat
    let compactPill: Bool
    var isPinnedSlot: Bool = false
    var isAlertFocused: Bool = false
    var alertFocusDetail: String? = nil

    private var displayTitle: String {
        if item.encrypted {
            return "已加密"
        }
        return item.title.isEmpty ? "正在处理对话" : item.title
    }

    private var alertAccentColor: Color {
        item.phase == .waitingQuestion
            ? Color(red: 0.38, green: 0.72, blue: 0.99)
            : Color(red: 0.98, green: 0.75, blue: 0.15)
    }

    var body: some View {
        if let destination = item.deepLinkURL {
            Link(destination: destination) {
                rowContent
            }
        } else {
            rowContent
        }
    }

    private var rowContent: some View {
        HStack(alignment: .center, spacing: 10) {
            LiveActivityBadgeView(
                agentID: item.encrypted ? nil : item.agentID,
                deviceID: item.deviceID,
                deviceColor: item.deviceColor,
                encrypted: item.encrypted,
                size: 28,
                showTileBackground: false,
                dotCutoutColor: dotCutoutColor
            )

            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 4) {
                    if isPinnedSlot {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.62))
                    }
                    Text(displayTitle)
                        .font(titleFont)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                if isAlertFocused, !item.encrypted, let detail = alertFocusDetail, !detail.isEmpty {
                    Text(detail)
                        .font(subtitleFont.weight(.medium))
                        .foregroundStyle(alertAccentColor)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else if !item.subtitleText.isEmpty {
                    Text(item.subtitleText)
                        .font(subtitleFont)
                        .foregroundStyle(.white.opacity(subtitleOpacity))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            ExpandedStatusPill(item: item, compact: compactPill)
                .fixedSize()
        }
        .padding(.vertical, rowVerticalPadding)
        .padding(.horizontal, isAlertFocused ? 6 : 0)
        .background {
            if isAlertFocused {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(alertAccentColor.opacity(0.12))
            }
        }
        .contentShape(Rectangle())
    }
}

private func nonRedundantDetail(for item: LiveActivitySessionItem) -> String? {
    guard let raw = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    if item.phase == .running && (raw == "正在运行" || raw == "正在运行…" || raw == "正在运行...") {
        return nil
    }
    return raw
}

private struct CompactTrailingView: View {
    let item: LiveActivitySessionItem
    var alertFocus: LiveActivityAlertFocus? = nil

    var body: some View {
        if let focus = alertFocus {
            switch focus.phase {
            case .waitingApproval:
                Image(systemName: "exclamationmark.shield.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
            case .waitingQuestion:
                Image(systemName: "questionmark.bubble.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color(red: 0.38, green: 0.72, blue: 0.99))
            default:
                primaryBody
            }
        } else {
            primaryBody
        }
    }

    @ViewBuilder
    private var primaryBody: some View {
        switch item.phase {
        case .waitingApproval:
            Image(systemName: "exclamationmark.shield.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))

        case .waitingQuestion:
            Image(systemName: "questionmark.bubble.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color(red: 0.38, green: 0.72, blue: 0.99))

        case .completed:
            Image(systemName: "checkmark")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(Color(red: 0.29, green: 0.87, blue: 0.50))

        case .error:
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color(red: 0.97, green: 0.44, blue: 0.44))

        case .running:
            if item.hasTodoProgress {
                // Compact Dynamic Island shows only the clean progress ring (no numbers);
                // ring + `done/total` numbers appear in the expanded top-right pill.
                MiniProgressRing(fraction: item.todoFraction)
                    .frame(width: 18, height: 18)
            } else {
                // Screen-Recording-style minimal running state: no timer and no trailing label —
                // the leading Agent icon alone signals an active session; expanding reveals "正在运行".
                EmptyView()
            }
        }
    }
}

private struct MinimalIslandView: View {
    let item: LiveActivitySessionItem
    var alertFocus: LiveActivityAlertFocus? = nil

    var body: some View {
        if let focus = alertFocus {
            switch focus.phase {
            case .waitingApproval:
                Image(systemName: "exclamationmark.shield.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
            case .waitingQuestion:
                Image(systemName: "questionmark.bubble.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color(red: 0.38, green: 0.72, blue: 0.99))
            default:
                primaryBody
            }
        } else {
            primaryBody
        }
    }

    @ViewBuilder
    private var primaryBody: some View {
        switch item.phase {
        case .waitingApproval:
            Image(systemName: "exclamationmark.shield.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
        case .waitingQuestion:
            Image(systemName: "questionmark.bubble.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color(red: 0.38, green: 0.72, blue: 0.99))
        case .completed:
            Image(systemName: "checkmark")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(Color(red: 0.29, green: 0.87, blue: 0.50))
        case .error:
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color(red: 0.97, green: 0.44, blue: 0.44))
        case .running:
            LiveActivityBadgeView(
                agentID: item.encrypted ? nil : item.agentID,
                deviceID: item.deviceID,
                deviceColor: item.deviceColor,
                encrypted: item.encrypted,
                size: 20,
                showTileBackground: false,
                dotCutoutColor: .black
            )
        }
    }
}

private struct ExpandedStatusPill: View {
    let item: LiveActivitySessionItem
    var compact: Bool = false

    private var horizontalPadding: CGFloat { compact ? 8 : 9 }
    private var verticalPadding: CGFloat { compact ? 3.5 : 4 }

    var body: some View {
        switch item.phase {
        case .waitingApproval:
            HStack(spacing: 5) {
                Circle()
                    .fill(Color(red: 0.98, green: 0.75, blue: 0.15))
                    .frame(width: 6, height: 6)
                Text("等待确认")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.20), in: Capsule())

        case .waitingQuestion:
            HStack(spacing: 5) {
                Circle()
                    .fill(Color(red: 0.38, green: 0.72, blue: 0.99))
                    .frame(width: 6, height: 6)
                Text("有提问")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.56, green: 0.82, blue: 1.0))
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color(red: 0.22, green: 0.58, blue: 0.98).opacity(0.20), in: Capsule())

        case .completed:
            HStack(spacing: 4) {
                Image(systemName: "checkmark")
                    .font(.system(size: 10, weight: .bold))
                Text("已完成")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.29, green: 0.87, blue: 0.50))
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color(red: 0.13, green: 0.77, blue: 0.37).opacity(0.20), in: Capsule())

        case .error:
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 10, weight: .semibold))
                Text("出错")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.97, green: 0.44, blue: 0.44))
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color(red: 0.94, green: 0.27, blue: 0.27).opacity(0.20), in: Capsule())

        case .running:
            Group {
                if item.hasTodoProgress {
                    HStack(spacing: 5) {
                        MiniProgressRing(fraction: item.todoFraction)
                            .frame(width: 13, height: 13)
                        Text("\(item.todoDone)/\(item.todoTotal)")
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                    }
                } else {
                    Text("正在运行")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                }
            }
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)
            .background(Color.white.opacity(0.13), in: Capsule())
        }
    }
}

// MARK: - Shared Vector Agent Badge + 8-Color Device Dot & Progress Primitives

private struct LiveActivityBadgeView: View {
    let agentID: String?
    let deviceID: String
    let deviceColor: String?
    let encrypted: Bool
    let size: CGFloat
    var showTileBackground: Bool = true
    var dotCutoutColor: Color = .black

    private var resolvedColor: Color {
        guard let c = NotificationDeviceColor.resolve(deviceID: deviceID, customColorID: deviceColor) else {
            return Color(red: 0.22, green: 0.53, blue: 0.90)
        }
        return Color(red: c.rgb.r, green: c.rgb.g, blue: c.rgb.b)
    }

    private var dotDiameter: CGFloat {
        if size >= 30 { return 10 }
        if size >= 28 { return 8.5 }
        return 7
    }

    private var dotCutoutWidth: CGFloat {
        if size >= 30 { return 1.8 }
        if size >= 28 { return 1.5 }
        return 1.3
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if showTileBackground {
                    RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                        .fill(Color.white.opacity(0.11))
                        .overlay {
                            glyphView
                                .frame(width: size * 0.60, height: size * 0.60)
                        }
                } else {
                    glyphView
                        .frame(width: size * 0.80, height: size * 0.80)
                }
            }
            .frame(width: size, height: size)

            Circle()
                .fill(resolvedColor)
                .frame(width: dotDiameter, height: dotDiameter)
                .overlay {
                    Circle()
                        .stroke(dotCutoutColor, lineWidth: dotCutoutWidth)
                }
                .offset(x: 0.5, y: 0.5)
        }
        .frame(width: size, height: size)
    }

    @ViewBuilder
    private var glyphView: some View {
        if !encrypted, let staticMark = NotificationAgentMarks.resolveStatic(for: agentID) {
            AgentVectorMarkView(mark: staticMark)
                .foregroundStyle(.white)
        } else if !encrypted, let dynamicMark = {
            LiveActivityDynamicMarkHydrator.shared.hydrateIfNeeded()
            return NotificationAgentMarks.resolve(for: agentID, deviceID: deviceID)
        }() {
            AgentVectorMarkView(mark: dynamicMark)
                .foregroundStyle(.white)
        } else {
            MinimalTerminalPromptShape()
                .stroke(
                    Color.white,
                    style: StrokeStyle(
                        lineWidth: max(1.6, size * (showTileBackground ? 0.085 : 0.105)),
                        lineCap: .round,
                        lineJoin: .round
                    )
                )
        }
    }
}

/// Minimal terminal prompt glyph (`>_`: one right-pointing chevron and one horizontal bar, zero outer box).
/// Coordinates leave breathing room in the bottom-right corner so the semantic device color dot never clips `_`.
private nonisolated struct MinimalTerminalPromptShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height)
        let ox = rect.minX + (rect.width - s) * 0.5
        let oy = rect.minY + (rect.height - s) * 0.5
        var path = Path()
        // Right-pointing chevron `>`
        path.move(to: CGPoint(x: ox + s * 0.08, y: oy + s * 0.20))
        path.addLine(to: CGPoint(x: ox + s * 0.40, y: oy + s * 0.46))
        path.addLine(to: CGPoint(x: ox + s * 0.08, y: oy + s * 0.72))
        // Horizontal bar `_`
        path.move(to: CGPoint(x: ox + s * 0.44, y: oy + s * 0.72))
        path.addLine(to: CGPoint(x: ox + s * 0.74, y: oy + s * 0.72))
        return path
    }
}

private final class LiveActivityDynamicMarkHydrator: @unchecked Sendable {
    static let shared = LiveActivityDynamicMarkHydrator()

    private let lock = NSLock()
    private var lastModDate: Date?
    private var lastFileSize: Int?

    func hydrateIfNeeded() {
        let fm = FileManager.default
        let appGroupID = AppChannelConfig.current.appGroupIdentifier
        guard let groupURL = fm.containerURL(forSecurityApplicationGroupIdentifier: appGroupID) else {
            return
        }
        let fileURL = DynamicAgentMarkRegistry.storageRelativePathComponents.reduce(groupURL) { partial, part in
            partial.appendingPathComponent(part)
        }
        guard fm.fileExists(atPath: fileURL.path) else { return }
        let attrs = try? fm.attributesOfItem(atPath: fileURL.path)
        let modDate = attrs?[.modificationDate] as? Date
        let fileSize = (attrs?[.size] as? NSNumber)?.intValue
        if let fileSize, fileSize > DynamicAgentMarkRegistry.maxSnapshotBytes { return }

        let unchanged: Bool = lock.withLock {
            guard let prevDate = lastModDate, let prevSize = lastFileSize else { return false }
            return prevDate == modDate && prevSize == fileSize
        }
        if unchanged { return }

        guard let data = try? Data(contentsOf: fileURL),
              data.count <= DynamicAgentMarkRegistry.maxSnapshotBytes
        else {
            return
        }
        _ = DynamicAgentMarkRegistry.shared.importSnapshotData(data, overwriteMappings: true)
        lock.withLock {
            lastModDate = modDate
            lastFileSize = data.count
        }
    }
}

private nonisolated struct AgentVectorShape: Shape {
    let d: String
    let viewBox: CGRect

    func path(in rect: CGRect) -> Path {
        guard viewBox.width > 0, viewBox.height > 0 else { return Path() }
        let scale = min(rect.width / viewBox.width, rect.height / viewBox.height)
        let dx = (rect.width - viewBox.width * scale) * 0.5 - viewBox.minX * scale
        let dy = (rect.height - viewBox.height * scale) * 0.5 - viewBox.minY * scale
        var transform = CGAffineTransform(translationX: dx, y: dy)
        transform = transform.scaledBy(x: scale, y: scale)
        return Path(SVGPathParser.parse(d)).applying(transform)
    }
}

private struct AgentVectorMarkView: View {
    let mark: NotificationAgentMark

    var body: some View {
        ZStack {
            ForEach(Array(mark.shapes.enumerated()), id: \.offset) { _, shape in
                if let stroke = shape.stroke {
                    GeometryReader { geo in
                        let vb = mark.viewBox
                        let scale = (vb.width > 0 && vb.height > 0)
                            ? min(geo.size.width / vb.width, geo.size.height / vb.height)
                            : 1.0
                        AgentVectorShape(d: shape.d, viewBox: vb)
                            .stroke(
                                Color.white.opacity(shape.opacity),
                                style: StrokeStyle(
                                    lineWidth: max(0.9, stroke * scale),
                                    lineCap: .round,
                                    lineJoin: .round
                                )
                            )
                    }
                } else {
                    AgentVectorShape(d: shape.d, viewBox: mark.viewBox)
                        .fill(
                            Color.white.opacity(shape.opacity),
                            style: FillStyle(eoFill: shape.evenOdd)
                        )
                }
            }
        }
    }
}

private struct MiniProgressRing: View {
    let fraction: Double
    var lineWidth: CGFloat = 2.1

    var body: some View {
        // Inset by `lineWidth / 2` (+ hairline guard) so the rounded stroke never overflows
        // the Dynamic Island compact container bounds and gets flat-clipped on the edge.
        let inset = lineWidth * 0.5 + 0.4
        ZStack {
            Circle()
                .inset(by: inset)
                .stroke(Color.white.opacity(0.22), lineWidth: lineWidth)
            Circle()
                .inset(by: inset)
                .trim(from: 0, to: min(1.0, max(0.05, fraction)))
                .stroke(Color.white, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
    }
}

private struct ProgressBarTrack: View {
    let fraction: Double
    let fillColor: Color

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.white.opacity(0.14))
                Capsule()
                    .fill(fillColor)
                    .frame(width: max(6, geo.size.width * min(1.0, max(0.0, fraction))))
            }
        }
        .frame(height: 4)
    }
}
