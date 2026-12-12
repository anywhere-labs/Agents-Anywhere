// iOS 26 Dynamic Island & Lock Screen Live Activity widget for Agents Anywhere v3.
// Reuses `NotificationAgentMarks`, `SVGPathParser`, and `NotificationDeviceColor` directly
// from `AAClientCore` so Agent vector marks and 8-color device dots match the sidebar 1:1.

import AAClientCore
import ActivityKit
import SwiftUI
import WidgetKit

struct SessionLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SessionActivityAttributes.self) { context in
            LockScreenActivityView(
                attributes: context.attributes,
                state: context.state
            )
            .widgetURL(context.attributes.deepLinkURL)
            .activityBackgroundTint(Color(red: 0.09, green: 0.09, blue: 0.11).opacity(0.92))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let isEncrypted = context.attributes.encrypted || context.state.encrypted
            let phase = context.state.phase

            return DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    ExpandedBottomContent(
                        attributes: context.attributes,
                        state: context.state,
                        encrypted: isEncrypted,
                        startedAtEpoch: effectiveStartEpoch(attributes: context.attributes, state: context.state)
                    )
                    .padding(.horizontal, 12)
                    .padding(.top, 2)
                    .padding(.bottom, 8)
                }
            } compactLeading: {
                LiveActivityBadgeView(
                    agentID: isEncrypted ? nil : context.attributes.agentID,
                    deviceID: context.attributes.deviceID,
                    deviceColor: context.attributes.deviceColor,
                    encrypted: isEncrypted,
                    size: 22,
                    showTileBackground: false,
                    dotCutoutColor: .black
                )
            } compactTrailing: {
                CompactTrailingView(
                    state: context.state,
                    startedAtEpoch: effectiveStartEpoch(attributes: context.attributes, state: context.state),
                    encrypted: isEncrypted
                )
            } minimal: {
                MinimalIslandView(
                    attributes: context.attributes,
                    state: context.state,
                    encrypted: isEncrypted
                )
            }
            .widgetURL(context.attributes.deepLinkURL)
            .keylineTint(keylineTint(for: phase, encrypted: isEncrypted))
        }
    }

    private func effectiveStartEpoch(
        attributes: SessionActivityAttributes,
        state: SessionActivityState
    ) -> Double {
        if state.startedAtEpoch > 0 { return state.startedAtEpoch }
        return attributes.startedAtEpoch
    }

    private func keylineTint(for phase: LiveActivityPhase, encrypted: Bool) -> Color {
        switch phase {
        case .waitingApproval:
            return Color(red: 0.98, green: 0.75, blue: 0.15)
        case .completed:
            return Color(red: 0.29, green: 0.87, blue: 0.50)
        case .error:
            return Color(red: 0.97, green: 0.44, blue: 0.44)
        case .running:
            return encrypted
                ? Color(red: 0.56, green: 0.52, blue: 0.91)
                : Color.white.opacity(0.28)
        }
    }
}

// MARK: - Lock Screen / StandBy Live Activity Card

private struct LockScreenActivityView: View {
    let attributes: SessionActivityAttributes
    let state: SessionActivityState

    private var isEncrypted: Bool {
        attributes.encrypted || state.encrypted
    }

    private var effectiveStartEpoch: Double {
        state.startedAtEpoch > 0 ? state.startedAtEpoch : attributes.startedAtEpoch
    }

    private var subtitleText: String {
        if isEncrypted {
            return "端到端加密 · 不在锁屏显示内容"
        }
        let parts = [attributes.agentName, attributes.deviceName]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .center, spacing: 11) {
                LiveActivityBadgeView(
                    agentID: isEncrypted ? nil : attributes.agentID,
                    deviceID: attributes.deviceID,
                    deviceColor: attributes.deviceColor,
                    encrypted: isEncrypted,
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

                    if !subtitleText.isEmpty {
                        HStack(spacing: 4) {
                            if isEncrypted {
                                Image(systemName: "lock.fill")
                                    .font(.system(size: 10, weight: .semibold))
                            }
                            Text(subtitleText)
                                .font(.caption)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        .foregroundStyle(.white.opacity(0.62))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                ExpandedStatusPill(
                    state: state,
                    encrypted: isEncrypted,
                    startedAtEpoch: effectiveStartEpoch
                )
            }

            if state.phase == .waitingApproval {
                HStack(spacing: 6) {
                    Text(state.detail ?? (isEncrypted ? "有待处理的确认请求，轻点打开查看" : "Agent 等待你的确认 · 轻点前往审批"))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(isEncrypted ? Color.white.opacity(0.85) : Color(red: 0.99, green: 0.83, blue: 0.30))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(isEncrypted ? Color.white.opacity(0.55) : Color(red: 0.99, green: 0.83, blue: 0.30))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    (isEncrypted ? Color.white.opacity(0.08) : Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.16)),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            } else if state.hasTodoProgress {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressBarTrack(
                        fraction: state.todoFraction,
                        fillColor: .white
                    )
                    Text(state.detail ?? "正在执行任务…")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.78))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            } else if let detail = state.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(
                        state.phase == .error
                            ? Color(red: 0.99, green: 0.65, blue: 0.65)
                            : .white.opacity(0.72)
                    )
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    private var displayTitle: String {
        if isEncrypted {
            return "加密设备 · \(attributes.deviceName)"
        }
        return state.title.isEmpty ? "正在处理对话" : state.title
    }
}

// MARK: - Dynamic Island Subviews

private struct ExpandedBottomContent: View {
    let attributes: SessionActivityAttributes
    let state: SessionActivityState
    let encrypted: Bool
    let startedAtEpoch: Double

    private var subtitleText: String {
        if encrypted {
            return "端到端加密 · 不在锁屏显示对话详情"
        }
        let parts = [attributes.agentName, attributes.deviceName]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            LiveActivityBadgeView(
                agentID: encrypted ? nil : attributes.agentID,
                deviceID: attributes.deviceID,
                deviceColor: attributes.deviceColor,
                encrypted: encrypted,
                size: 36,
                showTileBackground: false,
                dotCutoutColor: .black
            )

            VStack(alignment: .leading, spacing: 7) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .center, spacing: 8) {
                        Text(encrypted ? "加密设备 · \(attributes.deviceName)" : (state.title.isEmpty ? "正在处理对话" : state.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        ExpandedStatusPill(
                            state: state,
                            encrypted: encrypted,
                            startedAtEpoch: startedAtEpoch
                        )
                        .fixedSize()
                    }

                    if !subtitleText.isEmpty {
                        HStack(spacing: 4) {
                            if encrypted {
                                Image(systemName: "lock.fill")
                                    .font(.system(size: 10, weight: .semibold))
                            }
                            Text(subtitleText)
                                .font(.caption)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        .foregroundStyle(.white.opacity(0.58))
                    }
                }

                if state.phase == .waitingApproval {
                    HStack(spacing: 6) {
                        Text(state.detail ?? (encrypted ? "有待处理的确认请求，轻点打开查看" : "请求确认 · 轻点前往审批"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(encrypted ? Color.white.opacity(0.88) : Color(red: 0.99, green: 0.83, blue: 0.30))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(encrypted ? Color.white.opacity(0.58) : Color(red: 0.99, green: 0.83, blue: 0.30))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        (encrypted ? Color.white.opacity(0.09) : Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.18)),
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                    )
                } else if state.hasTodoProgress {
                    Text(state.detail ?? "正在执行任务…")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.78))
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else if let detail = state.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(
                            state.phase == .error
                                ? Color(red: 0.99, green: 0.65, blue: 0.65)
                                : .white.opacity(0.72)
                        )
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else if state.phase == .running {
                    Text("正在运行…")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.72))
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct DynamicIslandWidthLimitReader<Content: View>: View {
    @ViewBuilder let content: (_ isLimitedInWidth: Bool) -> Content

    var body: some View {
        if #available(iOS 27.0, *) {
            DynamicIslandWidthLimitReader27(content: content)
        } else {
            content(false)
        }
    }
}

@available(iOS 27.0, *)
private struct DynamicIslandWidthLimitReader27<Content: View>: View {
    @Environment(\.isDynamicIslandLimitedInWidth) private var isLimitedInWidth
    @ViewBuilder let content: (_ isLimitedInWidth: Bool) -> Content

    var body: some View {
        content(isLimitedInWidth)
    }
}

private struct CompactTrailingView: View {
    let state: SessionActivityState
    let startedAtEpoch: Double
    let encrypted: Bool

    var body: some View {
        DynamicIslandWidthLimitReader { isLimitedInWidth in
            switch state.phase {
            case .waitingApproval:
                Group {
                    if isLimitedInWidth {
                        Image(systemName: "exclamationmark.shield.fill")
                            .font(.system(size: 14, weight: .semibold))
                    } else {
                        HStack(spacing: 3) {
                            Image(systemName: "exclamationmark.shield.fill")
                                .font(.system(size: 12, weight: .semibold))
                            Text("待确认")
                                .font(.caption2.weight(.semibold))
                        }
                    }
                }
                .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))

            case .completed:
                Group {
                    if isLimitedInWidth {
                        Image(systemName: "checkmark")
                            .font(.system(size: 13, weight: .bold))
                    } else {
                        HStack(spacing: 3) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 11, weight: .bold))
                            Text("完成")
                                .font(.caption2.weight(.semibold))
                        }
                    }
                }
                .foregroundStyle(Color(red: 0.29, green: 0.87, blue: 0.50))

            case .error:
                Group {
                    if isLimitedInWidth {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 14, weight: .semibold))
                    } else {
                        HStack(spacing: 3) {
                            Image(systemName: "exclamationmark.circle.fill")
                                .font(.system(size: 11, weight: .semibold))
                            Text("出错")
                                .font(.caption2.weight(.semibold))
                        }
                    }
                }
                .foregroundStyle(Color(red: 0.97, green: 0.44, blue: 0.44))

            case .running:
                if state.hasTodoProgress {
                    // Compact Dynamic Island shows only the clean progress ring (no numbers);
                    // ring + `done/total` numbers appear in the expanded top-right pill.
                    MiniProgressRing(fraction: state.todoFraction)
                        .frame(width: 18, height: 18)
                        .padding(.trailing, isLimitedInWidth ? 0 : 2)
                } else if startedAtEpoch > 0 && !encrypted {
                    if isLimitedInWidth {
                        // On width-limited Dynamic Islands (iPhone Duo vertical pill, landscape iPhone),
                        // center the timer inside the narrow slot and allow scale-down instead of
                        // forcing a wide trailing-aligned frame that clips digits off the right edge.
                        Text(Date(timeIntervalSince1970: startedAtEpoch), style: .timer)
                            .font(.system(size: 11, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .lineLimit(1)
                            .minimumScaleFactor(0.55)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.horizontal, 1)
                    } else {
                        let overOneHour = max(0, state.updatedAtEpoch - startedAtEpoch) >= 3600
                        Text(Date(timeIntervalSince1970: startedAtEpoch), style: .timer)
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.trailing)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .frame(width: overOneHour ? 52 : 38, alignment: .trailing)
                    }
                } else if isLimitedInWidth {
                    Image(systemName: encrypted ? "lock.fill" : "ellipsis")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(encrypted ? Color(red: 0.77, green: 0.71, blue: 0.99) : .white.opacity(0.88))
                } else {
                    Text("运行中")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(encrypted ? Color(red: 0.77, green: 0.71, blue: 0.99) : .white.opacity(0.88))
                }
            }
        }
    }
}

private struct MinimalIslandView: View {
    let attributes: SessionActivityAttributes
    let state: SessionActivityState
    let encrypted: Bool

    var body: some View {
        switch state.phase {
        case .waitingApproval:
            Image(systemName: "exclamationmark.shield.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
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
                agentID: encrypted ? nil : attributes.agentID,
                deviceID: attributes.deviceID,
                deviceColor: attributes.deviceColor,
                encrypted: encrypted,
                size: 20,
                showTileBackground: false,
                dotCutoutColor: .black
            )
        }
    }
}

private struct ExpandedStatusPill: View {
    let state: SessionActivityState
    let encrypted: Bool
    let startedAtEpoch: Double

    var body: some View {
        switch state.phase {
        case .waitingApproval:
            HStack(spacing: 5) {
                Circle()
                    .fill(Color(red: 0.98, green: 0.75, blue: 0.15))
                    .frame(width: 6, height: 6)
                Text("等待确认")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.98, green: 0.75, blue: 0.15))
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.20), in: Capsule())

        case .completed:
            HStack(spacing: 4) {
                Image(systemName: "checkmark")
                    .font(.system(size: 10, weight: .bold))
                Text("已完成")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.29, green: 0.87, blue: 0.50))
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color(red: 0.13, green: 0.77, blue: 0.37).opacity(0.20), in: Capsule())

        case .error:
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 10, weight: .semibold))
                Text("出错")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Color(red: 0.97, green: 0.44, blue: 0.44))
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color(red: 0.94, green: 0.27, blue: 0.27).opacity(0.20), in: Capsule())

        case .running:
            Group {
                if state.hasTodoProgress {
                    HStack(spacing: 5) {
                        MiniProgressRing(fraction: state.todoFraction)
                            .frame(width: 13, height: 13)
                        Text("\(state.todoDone)/\(state.todoTotal)")
                            .font(.caption2.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                    }
                } else if startedAtEpoch > 0 && !encrypted {
                    let overOneHour = Date().timeIntervalSince1970 - startedAtEpoch >= 3600
                    Text(Date(timeIntervalSince1970: startedAtEpoch), style: .timer)
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(width: overOneHour ? 54 : 40, alignment: .center)
                } else {
                    Text("正在运行")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(encrypted ? Color(red: 0.77, green: 0.71, blue: 0.99) : .white)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(
                (encrypted ? Color(red: 0.56, green: 0.52, blue: 0.91).opacity(0.22) : Color.white.opacity(0.13)),
                in: Capsule()
            )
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
        size >= 30 ? 10 : 7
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
                        .stroke(dotCutoutColor, lineWidth: size >= 30 ? 1.8 : 1.3)
                }
                .offset(x: 0.5, y: 0.5)
        }
        .frame(width: size, height: size)
    }

    @ViewBuilder
    private var glyphView: some View {
        if !encrypted, let mark = NotificationAgentMarks.resolve(for: agentID) {
            AgentVectorMarkView(mark: mark)
                .foregroundStyle(.white)
        } else {
            Image(systemName: "terminal")
                .font(.system(size: size * (showTileBackground ? 0.44 : 0.62), weight: .semibold))
                .foregroundStyle(.white)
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
