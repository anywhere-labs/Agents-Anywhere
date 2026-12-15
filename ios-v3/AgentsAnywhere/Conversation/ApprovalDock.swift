// Mobile-first iOS 26 Liquid Glass `ApprovalDock` (Plan A layered thumb-arc ergonomics).
// - Blocking interactions (`interaction.blocking == true`) morph directly in place of `ChatComposer`
//   inside the shared `GlassEffectContainer`, freeing screen height and preventing stale input.
// - Non-blocking interactions float cleanly as a compact Liquid Glass card above `ChatComposer`.
// - Supports all 4 AAP v0.1 action kinds (`button`, `text_input`, `form`, `open_url`), `$ command`
//   preview with 1-tap copy & keyboard-safe single-line compaction, `plan_approval` 1-tap jump to
//   native Plan sheet, stepped multi-question forms with segmented progress bars & independent
//   Next/Submit button identities, and on-demand full-screen Sheet expansion.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

private enum ApprovalActionLocale {
    static var preferChinese: Bool {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return false }
            if preferred.hasPrefix("zh") { return true }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") != true
    }
}

struct ApprovalDock: View {
    let interaction: AAPInteraction
    let toolContext: InteractionToolContext
    let agentLabel: String
    let totalCount: Int
    var isBlocking: Bool = true
    var enabled: Bool = true
    var glassNamespace: Namespace.ID? = nil
    let onInteract: (_ interactionID: String, _ actionID: String, _ input: JSONValue?) -> Void
    let onOpenURL: (_ url: URL) -> Void
    var onOpenSlot: ((_ slotID: String) -> Void)? = nil

    var body: some View {
        ApprovalDockCard(
            interaction: interaction,
            toolContext: toolContext,
            agentLabel: agentLabel,
            totalCount: totalCount,
            isBlocking: isBlocking,
            enabled: enabled,
            glassNamespace: glassNamespace,
            onInteract: onInteract,
            onOpenURL: onOpenURL,
            onOpenSlot: onOpenSlot
        )
        .id(interaction.id)
    }
}

private struct ApprovalDockCard: View {
    let interaction: AAPInteraction
    let toolContext: InteractionToolContext
    let agentLabel: String
    let totalCount: Int
    let isBlocking: Bool
    let enabled: Bool
    let glassNamespace: Namespace.ID?
    let onInteract: (_ interactionID: String, _ actionID: String, _ input: JSONValue?) -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onOpenSlot: ((_ slotID: String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var textInputs: [String: String] = [:]
    @State private var formState: InteractionFormState
    @State private var answeringActionID: String?
    @State private var confirmingButtonID: String?
    @State private var confirmPromptMessage: String?
    @State private var validationWarning: String?
    @State private var copiedCommand = false
    @State private var activeDockSheet: DockSheet?
    @FocusState private var focusedTextInputID: String?

    private enum DockSheet: String, Identifiable {
        case fullContent
        case fullForm
        var id: String { rawValue }
    }

    init(
        interaction: AAPInteraction,
        toolContext: InteractionToolContext,
        agentLabel: String,
        totalCount: Int,
        isBlocking: Bool,
        enabled: Bool,
        glassNamespace: Namespace.ID?,
        onInteract: @escaping (_ interactionID: String, _ actionID: String, _ input: JSONValue?) -> Void,
        onOpenURL: @escaping (_ url: URL) -> Void,
        onOpenSlot: ((_ slotID: String) -> Void)?
    ) {
        self.interaction = interaction
        self.toolContext = toolContext
        self.agentLabel = agentLabel
        self.totalCount = totalCount
        self.isBlocking = isBlocking
        self.enabled = enabled
        self.glassNamespace = glassNamespace
        self.onInteract = onInteract
        self.onOpenURL = onOpenURL
        self.onOpenSlot = onOpenSlot
        let fields = interaction.actions.first(where: { $0.kind == "form" })?.fields ?? []
        _formState = State(initialValue: InteractionFormState(fields: fields))
        var seedTexts: [String: String] = [:]
        for act in interaction.actions where act.kind == "text_input" {
            if let initVal = act.initialValue, !initVal.isEmpty {
                seedTexts[act.id] = initVal
            }
        }
        _textInputs = State(initialValue: seedTexts)
    }

    private var partition: InteractionPlanAPartition {
        InteractionPlanAPartition.partition(interaction.actions)
    }

    private var isSubmitting: Bool {
        answeringActionID != nil
    }

    private var isInteractiveEnabled: Bool {
        enabled && !isSubmitting
    }

    private var isKeyboardCompactMode: Bool {
        focusedTextInputID != nil && partition.formAction == nil
    }

    private var cornerRadius: CGFloat {
        // Strict iOS 26 concentricity: 32pt outer glass card = 22pt bottom Capsule button (44pt height) + 10pt tray padding,
        // and 32pt - 14pt horizontal body inset = 18pt inner cards (matching `AccountSettingsSheet`).
        isBlocking ? 32 : 26
    }

    private var softSurfaceFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.075) : Color.black.opacity(0.045)
    }

    private var codeSurfaceFill: Color {
        colorScheme == .dark ? Color.black.opacity(0.38) : Color.black.opacity(0.045)
    }

    private var hairlineDividerColor: Color {
        colorScheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.07)
    }

    private var behindPeekCount: Int {
        min(max(0, totalCount - 1), 2)
    }

    var body: some View {
        ZStack(alignment: .top) {
            // Subtle stacked depth peek cards when multiple interactions are queued.
            if behindPeekCount > 0 {
                ForEach((1...behindPeekCount).reversed(), id: \.self) { depth in
                    RoundedRectangle(cornerRadius: max(22, cornerRadius - CGFloat(depth * 2)), style: .continuous)
                        .fill(
                            colorScheme == .dark
                                ? Color.white.opacity(depth == 1 ? 0.08 : 0.045)
                                : Color.black.opacity(depth == 1 ? 0.06 : 0.03)
                        )
                        .frame(height: 28)
                        .padding(.horizontal, CGFloat(depth * 9))
                        .offset(y: CGFloat(-depth * 6))
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }

            mainGlassCard
        }
        .padding(.top, CGFloat(behindPeekCount * 6))
        .padding(.horizontal, ChatControlMetrics.expandedHorizontalInset)
        .padding(.bottom, isBlocking ? 10 : 0)
        .animation(reduceMotion ? nil : .interactiveSpring(response: 0.28, dampingFraction: 0.88), value: isKeyboardCompactMode)
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: formState.currentStep)
        .animation(reduceMotion ? nil : .smooth(duration: 0.18), value: confirmingButtonID)
        .sheet(item: $activeDockSheet) { sheet in
            switch sheet {
            case .fullContent:
                InteractionFullContentSheet(
                    title: headerTitle,
                    interaction: interaction,
                    toolContext: toolContext
                )
                .tint(.primary)
            case .fullForm:
                if let formAction = partition.formAction {
                    InteractionFullFormSheet(
                        title: headerTitle,
                        summary: interaction.summary,
                        formAction: formAction,
                        formState: $formState,
                        secondaryButtons: partition.formSecondaryButtons,
                        enabled: isInteractiveEnabled,
                        validationWarning: $validationWarning,
                        onTriggerSecondary: { triggerButton($0) },
                        onSubmitForm: { submitForm(formAction, fromStep: formState.currentStep) }
                    )
                    .tint(.primary)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }

    // MARK: - Main Liquid Glass Card

    private var mainGlassCard: some View {
        let card = VStack(alignment: .leading, spacing: 0) {
            headerBar

            if let formAction = partition.formAction {
                formBodySection(formAction)
            } else {
                standardBodySection
                standardActionsSection
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))

        return Group {
            if isBlocking, let ns = glassNamespace {
                card.glassEffectID("bottom.dock", in: ns)
            } else {
                card
            }
        }
    }

    // MARK: - Header Bar

    private var headerIconName: String {
        switch interaction.role {
        case "question":
            return "checkmark.circle.badge.questionmark"
        case "plan_approval":
            return "list.clipboard"
        case "auth":
            return "key"
        default:
            if toolContext.command != nil {
                return "terminal"
            }
            if toolContext.toolKind == "edit" {
                return "doc.badge.gearshape"
            }
            return isBlocking ? "exclamationmark.shield" : "bell"
        }
    }

    private var headerIconTint: Color {
        switch interaction.role {
        case "question", "plan_approval":
            return AppTheme.secondaryText(colorScheme)
        case "auth":
            return Color(red: 0.224, green: 0.529, blue: 0.898) // Web blue
        default:
            return Color.orange
        }
    }

    private var headerTitle: String {
        switch interaction.role {
        case "question":
            return "\(agentLabel) 想向你确认"
        case "plan_approval":
            return "审阅实现计划"
        case "auth":
            return interaction.title.isEmpty ? "需要完成外部授权" : interaction.title
        default:
            if toolContext.command != nil {
                return "执行终端命令"
            }
            if !interaction.title.isEmpty {
                return interaction.title
            }
            return "\(agentLabel) 请求确认"
        }
    }

    private var hasExpandableLongContent: Bool {
        if let cmd = toolContext.command, cmd.count > 110 || cmd.contains("\n") {
            return true
        }
        if let args = toolContext.argumentsPreview, args.count > 120 {
            return true
        }
        if let summary = interaction.summary, summary.count > 140 {
            return true
        }
        return false
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            AppSymbol(headerIconName, size: 16)
                .foregroundStyle(headerIconTint)

            Text(headerTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(AppTheme.primaryText(colorScheme))
                .lineLimit(1)

            if let badge = interaction.badge, !badge.label.isEmpty, !isKeyboardCompactMode {
                badgePill(badge)
            }

            Spacer(minLength: 6)

            if isKeyboardCompactMode {
                Button {
                    focusedTextInputID = nil
                } label: {
                    AppSymbol("xmark", size: 13)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .frame(width: 28, height: 28)
                        .background(softSurfaceFill, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("收起输入")
            } else {
                headerTrailingControls
            }
        }
        .padding(.horizontal, 15)
        .padding(.top, isBlocking ? 13 : 11)
        .padding(.bottom, partition.formAction != nil && formState.isMultiStep ? 8 : 10)
    }

    @ViewBuilder
    private var headerTrailingControls: some View {
        HStack(spacing: 6) {
            if interaction.role == "plan_approval", let slotID = interaction.slotID, let onOpenSlot {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onOpenSlot(slotID)
                } label: {
                    HStack(spacing: 4) {
                        Text("查看完整计划")
                            .font(.caption.weight(.semibold))
                        AppSymbol("arrow.up.right.square", size: 12)
                    }
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(softSurfaceFill, in: Capsule())
                }
                .buttonStyle(.plain)
            }

            if let _ = partition.formAction {
                if formState.isMultiStep {
                    Text("\(formState.currentStep + 1) / \(formState.fields.count)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3.5)
                        .background(softSurfaceFill, in: Capsule())
                }
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    activeDockSheet = .fullForm
                } label: {
                    AppSymbol("arrow.up.right", size: 13)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .frame(width: 28, height: 28)
                        .background(softSurfaceFill, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("全屏展开问答")
            } else {
                if totalCount > 1 {
                    Text("1 / \(totalCount)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3.5)
                        .background(softSurfaceFill, in: Capsule())
                }
                if hasExpandableLongContent && interaction.role != "plan_approval" {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        activeDockSheet = .fullContent
                    } label: {
                        AppSymbol("arrow.up.right", size: 13)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .frame(width: 28, height: 28)
                            .background(softSurfaceFill, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("查看完整详情")
                }
            }
        }
    }

    private func badgePill(_ badge: AAPInteractionBadge) -> some View {
        let fg: Color = {
            switch badge.tone {
            case "danger": return .red
            case "warning": return .orange
            default: return AppTheme.secondaryText(colorScheme)
            }
        }()
        let bg: Color = {
            switch badge.tone {
            case "danger": return Color.red.opacity(colorScheme == .dark ? 0.18 : 0.12)
            case "warning": return Color.orange.opacity(colorScheme == .dark ? 0.18 : 0.12)
            default: return softSurfaceFill
            }
        }()
        return Text(badge.label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(bg, in: Capsule())
    }

    // MARK: - Standard Interaction Body (Permission / Plan / OAuth / Notice)

    @ViewBuilder
    private var standardBodySection: some View {
        if let command = toolContext.command {
            VStack(alignment: .leading, spacing: 8) {
                commandPreviewBox(command)
                if !isKeyboardCompactMode {
                    cwdAndMetricsRow
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 11)
        } else if interaction.role == "plan_approval" {
            planApprovalPreviewBody
                .padding(.horizontal, 14)
                .padding(.bottom, 11)
        } else if !partition.openURLActions.isEmpty {
            openURLPreviewBody
                .padding(.horizontal, 14)
                .padding(.bottom, 11)
        } else if hasStandardDetailContent {
            genericDetailBody
                .padding(.horizontal, 14)
                .padding(.bottom, 11)
        }
    }

    private var hasStandardDetailContent: Bool {
        let hasSummary = interaction.summary?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasDistinctTitle = !interaction.title.isEmpty && interaction.title != headerTitle
        let hasArgs = toolContext.argumentsPreview != nil
        let hasMetrics = interaction.metrics?.isEmpty == false
        return hasSummary || hasDistinctTitle || hasArgs || hasMetrics
    }

    private func commandPreviewBox(_ command: String) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if isKeyboardCompactMode {
                    HStack(spacing: 4) {
                        Text("$")
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        Text(command.replacingOccurrences(of: "\n", with: " "))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .font(.system(.caption, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                } else {
                    let lineCount = command.components(separatedBy: .newlines).count
                    let needsScroll = command.count > 160 || lineCount > 4
                    let commandContent = HStack(alignment: .top, spacing: 5) {
                        Text("$")
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        Text(command)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .font(.system(.caption, design: .monospaced))
                    .padding(.leading, 12)
                    .padding(.trailing, 38)
                    .padding(.vertical, 11)

                    if needsScroll {
                        ScrollView {
                            commandContent
                        }
                        .scrollIndicators(.automatic)
                        .frame(height: 96)
                    } else {
                        commandContent
                    }
                }
            }
            .background(codeSurfaceFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .onTapGesture {
                if !isKeyboardCompactMode && hasExpandableLongContent {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    activeDockSheet = .fullContent
                }
            }

            if !isKeyboardCompactMode {
                Button {
                    UIPasteboard.general.string = command
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copiedCommand = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        copiedCommand = false
                    }
                } label: {
                    AppSymbol(copiedCommand ? "checkmark" : "doc.on.doc", size: 13)
                        .foregroundStyle(copiedCommand ? Color.green : AppTheme.secondaryText(colorScheme))
                        .frame(width: 26, height: 26)
                        .background(softSurfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .padding(7)
                .accessibilityLabel("复制命令")
            }
        }
    }

    @ViewBuilder
    private var cwdAndMetricsRow: some View {
        let hasCwd = toolContext.cwd?.isEmpty == false
        let metrics = interaction.metrics ?? []
        if hasCwd || !metrics.isEmpty {
            HStack(spacing: 8) {
                if let cwd = toolContext.cwd, !cwd.isEmpty {
                    Text(cwd)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 4)
                ForEach(Array(metrics.prefix(3).enumerated()), id: \.offset) { _, metric in
                    HStack(spacing: 3) {
                        Text(metric.label)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        Text(metric.value)
                            .fontWeight(.medium)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                    }
                    .font(.caption2.monospacedDigit())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(softSurfaceFill, in: Capsule())
                }
            }
        }
    }

    private var planApprovalPreviewBody: some View {
        VStack(alignment: .leading, spacing: 5) {
            if !interaction.title.isEmpty {
                Text(interaction.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(isKeyboardCompactMode ? 1 : 2)
            }
            if !isKeyboardCompactMode, let summary = interaction.summary, !summary.isEmpty {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(4)
                    .lineSpacing(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .mask(
                        LinearGradient(
                            stops: [
                                .init(color: .black, location: 0),
                                .init(color: .black, location: 0.72),
                                .init(color: .clear, location: 1),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(codeSurfaceFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .onTapGesture {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let slotID = interaction.slotID, let onOpenSlot {
                onOpenSlot(slotID)
            } else {
                activeDockSheet = .fullContent
            }
        }
    }

    private var openURLPreviewBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let summary = interaction.summary, !summary.isEmpty {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(3)
            }
            if let raw = partition.openURLActions.first?.url {
                HStack(spacing: 8) {
                    AppSymbol("lock", size: 13)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    Text(InteractionURLFormatter.displayLabel(for: raw))
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(codeSurfaceFill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
        }
    }

    private var genericDetailBody: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !interaction.title.isEmpty && interaction.title != headerTitle {
                Text(interaction.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(isKeyboardCompactMode ? 1 : 2)
            }
            if !isKeyboardCompactMode, let summary = interaction.summary, !summary.isEmpty {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(3)
            }
            if !isKeyboardCompactMode, let args = toolContext.argumentsPreview {
                let needsScroll = args.count > 160 || args.components(separatedBy: .newlines).count > 4
                let argsContent = Text(args)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)

                Group {
                    if needsScroll {
                        ScrollView {
                            argsContent
                        }
                        .scrollIndicators(.automatic)
                        .frame(height: 88)
                    } else {
                        argsContent
                    }
                }
                .background(codeSurfaceFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .onTapGesture {
                    if hasExpandableLongContent {
                        activeDockSheet = .fullContent
                    }
                }
            }
            if !isKeyboardCompactMode {
                cwdAndMetricsRow
            }
        }
    }

    // MARK: - Plan A Thumb-Arc Actions Section

    private var standardActionsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let prompt = confirmPromptMessage, confirmingButtonID != nil {
                Text(prompt)
                    .font(.caption)
                    .foregroundStyle(Color.orange)
                    .padding(.horizontal, 4)
            }

            if !partition.openURLActions.isEmpty {
                openURLActionsContent
            } else {
                // Upper secondary options (e.g. `allow_always`) — hidden while keyboard is focused on feedback.
                if !isKeyboardCompactMode {
                    ForEach(partition.secondaryButtons) { act in
                        secondaryRowButton(act)
                    }
                }

                // Inline feedback bar(s) (`text_input`) — compact pill that expands cleanly with keyboard.
                ForEach(partition.textInputActions) { act in
                    if !isKeyboardCompactMode || focusedTextInputID == act.id {
                        inlineFeedbackRow(act)
                    }
                }

                // Bottom thumb-arc primary pair (`[拒绝]` `[允许本次]`) — ≥ 44pt capsules.
                if !isKeyboardCompactMode {
                    bottomThumbButtonRow
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 10)
        .padding(.bottom, 10)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(hairlineDividerColor)
                .frame(height: 0.5)
        }
        .disabled(!isInteractiveEnabled)
    }

    @ViewBuilder
    private var openURLActionsContent: some View {
        ForEach(partition.openURLActions) { act in
            if let raw = act.url, let url = URL(string: raw) {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    // Opens in-app Safari WITHOUT prematurely dismissing the interaction so user can return and confirm.
                    onOpenURL(url)
                } label: {
                    HStack(spacing: 6) {
                        Text(act.label.isEmpty ? "打开授权页面" : act.label)
                            .font(.subheadline.weight(.semibold))
                        AppSymbol("arrow.up.right.square", size: 14)
                    }
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
                    .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)

                HStack(spacing: 8) {
                    if let decline = partition.bottomLeadingButton {
                        thumbCapsuleButton(decline, style: .secondary)
                    }
                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        submitAction(act.id, input: .object([:]))
                    } label: {
                        Text(act.confirmLabel?.isEmpty == false ? act.confirmLabel! : "我已完成授权")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(softSurfaceFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func localizedActionLabel(_ action: AAPInteractionAction) -> String {
        InteractionActionLocalizer.localizedLabel(action.label, preferChinese: ApprovalActionLocale.preferChinese)
    }

    private func secondaryRowButton(_ action: AAPInteractionAction) -> some View {
        let isConfirming = confirmingButtonID == action.id
        let isDanger = InteractionPermissionInference.isDecline(id: action.id, tone: action.tone)
        let displayLabel = localizedActionLabel(action)
        return Button {
            triggerButton(action)
        } label: {
            HStack(spacing: 8) {
                Text(isConfirming ? "再次轻点确认：\(displayLabel)" : displayLabel)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(
                        isDanger
                            ? Color.red
                            : (isConfirming ? Color.orange : AppTheme.primaryText(colorScheme))
                    )
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if answeringActionID == action.id {
                    WebSpinner(size: 14)
                } else {
                    AppSymbol(isConfirming ? "checkmark" : "chevron.right", size: 13)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 40)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(softSurfaceFill, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private func inlineFeedbackRow(_ action: AAPInteractionAction) -> some View {
        let binding = Binding<String>(
            get: { textInputs[action.id] ?? "" },
            set: { textInputs[action.id] = $0 }
        )
        let encodedInput = InteractionTextInputPayload.encode(binding.wrappedValue)
        let hasText = encodedInput != nil
        let placeholder = InteractionActionLocalizer.localizedPlaceholder(
            action.placeholder,
            fallbackLabel: action.label,
            preferChinese: ApprovalActionLocale.preferChinese
        )
        let submitAccessibilityLabel = InteractionActionLocalizer.localizedSubmitLabel(
            action.submitLabel,
            fallback: "发送反馈",
            preferChinese: ApprovalActionLocale.preferChinese
        )

        return HStack(spacing: 8) {
            TextField(
                placeholder,
                text: binding,
                axis: action.multiline == true ? .vertical : .horizontal
            )
            .font(.subheadline)
            .lineLimit(action.multiline == true ? 1...3 : 1...1)
            .focused($focusedTextInputID, equals: action.id)
            .submitLabel(.send)
            .onSubmit {
                if let payload = InteractionTextInputPayload.encode(binding.wrappedValue) {
                    focusedTextInputID = nil
                    submitAction(action.id, input: payload)
                }
            }
            .padding(.leading, 13)
            .padding(.vertical, 9)

            Button {
                guard let payload = InteractionTextInputPayload.encode(binding.wrappedValue) else {
                    focusedTextInputID = action.id
                    return
                }
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                focusedTextInputID = nil
                submitAction(action.id, input: payload)
            } label: {
                Group {
                    if answeringActionID == action.id {
                        WebSpinner(size: 14, color: AppTheme.primaryControlForeground(colorScheme))
                    } else {
                        AppSymbol("arrow.up", size: 14)
                            .foregroundStyle(
                                hasText
                                    ? AppTheme.primaryControlForeground(colorScheme)
                                    : AppTheme.secondaryText(colorScheme)
                            )
                    }
                }
                .frame(width: 28, height: 28)
                .background(
                    hasText ? AppTheme.primaryControlBackground(colorScheme) : softSurfaceFill,
                    in: Circle()
                )
            }
            .buttonStyle(.plain)
            .disabled(!hasText && focusedTextInputID == action.id)
            .padding(.trailing, 5)
            .accessibilityLabel(submitAccessibilityLabel)
        }
        .frame(minHeight: 38)
        .background(softSurfaceFill, in: RoundedRectangle(cornerRadius: 19, style: .continuous))
    }

    @ViewBuilder
    private var bottomThumbButtonRow: some View {
        let leading = partition.bottomLeadingButton
        let trailing = partition.bottomTrailingPrimary
        if leading != nil || trailing != nil {
            HStack(spacing: 8) {
                if let leading {
                    let isDanger = InteractionPermissionInference.isDecline(id: leading.id, tone: leading.tone)
                    thumbCapsuleButton(leading, style: isDanger ? .dangerSoft : .secondary)
                }
                if let trailing {
                    let isDanger = trailing.tone == "danger"
                    thumbCapsuleButton(trailing, style: isDanger ? .dangerSoft : .primary)
                }
            }
        }
    }

    private enum ThumbButtonStyle {
        case primary
        case secondary
        case dangerSoft
    }

    private func thumbCapsuleButton(_ action: AAPInteractionAction, style: ThumbButtonStyle) -> some View {
        let isConfirming = confirmingButtonID == action.id
        let height: CGFloat = isBlocking ? 44 : 38
        let bg: Color = {
            switch style {
            case .primary:
                return AppTheme.primaryControlBackground(colorScheme)
            case .secondary:
                return softSurfaceFill
            case .dangerSoft:
                return Color.red.opacity(colorScheme == .dark ? 0.16 : 0.10)
            }
        }()
        let fg: Color = {
            switch style {
            case .primary:
                return AppTheme.primaryControlForeground(colorScheme)
            case .secondary:
                return AppTheme.primaryText(colorScheme)
            case .dangerSoft:
                return colorScheme == .dark ? Color(red: 0.99, green: 0.65, blue: 0.65) : Color.red
            }
        }()

        return Button {
            triggerButton(action)
        } label: {
            HStack(spacing: 6) {
                if answeringActionID == action.id {
                    WebSpinner(size: 14, color: fg)
                }
                Text(isConfirming ? "再次轻点确认" : localizedActionLabel(action))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(fg)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity)
            .frame(height: height)
            .background(bg, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Stepped Structured Form (`form`)

    private func formBodySection(_ formAction: AAPInteractionAction) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if formState.isMultiStep {
                segmentedProgressBars
                    .padding(.horizontal, 15)
                    .padding(.bottom, 10)
            }

            if let summary = interaction.summary, !summary.isEmpty, !formState.isMultiStep {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .padding(.horizontal, 15)
                    .padding(.bottom, 8)
            }

            MaxHeightScrollView(maxHeight: 268) {
                VStack(alignment: .leading, spacing: 10) {
                    if let activeField = formState.activeField {
                        InteractionFormFieldView(
                            field: activeField,
                            formState: $formState,
                            colorScheme: colorScheme
                        )
                        .id("field.\(activeField.id).\(formState.currentStep)")
                    }
                    if let warn = validationWarning {
                        Text(warn)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 12)
            }
            .simultaneousGesture(
                DragGesture(minimumDistance: 28, coordinateSpace: .local)
                    .onEnded { value in
                        guard formState.isMultiStep else { return }
                        guard abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                        let current = formState.currentStep
                        if value.translation.width < -36 {
                            if formState.advanceStep(from: current) {
                                validationWarning = nil
                                UISelectionFeedbackGenerator().selectionChanged()
                            }
                        } else if value.translation.width > 36 {
                            if formState.previousStep(from: current) {
                                validationWarning = nil
                                UISelectionFeedbackGenerator().selectionChanged()
                            }
                        }
                    }
            )

            // Footer with strictly independent Next vs Submit button identities & handlers.
            formFooterBar(formAction)
        }
        .disabled(!isInteractiveEnabled)
    }

    private var segmentedProgressBars: some View {
        HStack(spacing: 5) {
            ForEach(Array(formState.fields.enumerated()), id: \.element.id) { idx, field in
                let isCurrent = idx == formState.currentStep
                let isAnswered = formState.isFieldAnswered(field)
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    validationWarning = nil
                    formState.jumpToStep(idx)
                } label: {
                    Capsule()
                        .fill(
                            isCurrent
                                ? AppTheme.primaryText(colorScheme)
                                : (isAnswered
                                    ? AppTheme.primaryText(colorScheme).opacity(0.45)
                                    : AppTheme.primaryText(colorScheme).opacity(0.14))
                        )
                        .frame(height: 3.5)
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("第 \(idx + 1) 题：\(field.label)")
            }
        }
    }

    private func formFooterBar(_ formAction: AAPInteractionAction) -> some View {
        let stepSnapshot = formState.currentStep
        return HStack(spacing: 8) {
            if formState.isMultiStep && !formState.isFirstStep {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    validationWarning = nil
                    formState.previousStep(from: stepSnapshot)
                } label: {
                    HStack(spacing: 4) {
                        AppSymbol("chevron.left", size: 13)
                        Text("上一步")
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .padding(.horizontal, 16)
                    .frame(height: 44)
                    .background(softSurfaceFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .id("interaction.form.prev.\(stepSnapshot)")
            } else {
                ForEach(partition.formSecondaryButtons) { act in
                    let isDanger = InteractionPermissionInference.isDecline(id: act.id, tone: act.tone)
                    Button {
                        triggerButton(act)
                    } label: {
                        Text(localizedActionLabel(act))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(isDanger ? Color.red : AppTheme.secondaryText(colorScheme))
                            .padding(.horizontal, 14)
                            .frame(height: 44)
                    }
                    .buttonStyle(.plain)
                }
            }

            Spacer(minLength: 6)

            if formState.isMultiStep && !formState.isLastStep {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    validationWarning = nil
                    formState.advanceStep(from: stepSnapshot)
                } label: {
                    HStack(spacing: 4) {
                        Text("下一步")
                            .font(.subheadline.weight(.semibold))
                        AppSymbol("chevron.right", size: 13)
                    }
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                    .padding(.horizontal, 18)
                    .frame(height: 44)
                    .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
                .id("interaction.form.next.\(stepSnapshot)")
            } else {
                Button {
                    submitForm(formAction, fromStep: stepSnapshot)
                } label: {
                    HStack(spacing: 6) {
                        if answeringActionID == formAction.id {
                            WebSpinner(size: 14, color: AppTheme.primaryControlForeground(colorScheme))
                        }
                        Text(InteractionActionLocalizer.localizedSubmitLabel(formAction.submitLabel, fallback: "提交回答", preferChinese: ApprovalActionLocale.preferChinese))
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                    .padding(.horizontal, 20)
                    .frame(height: 44)
                    .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
                .id("interaction.form.submit.\(stepSnapshot)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 10)
        .padding(.bottom, 10)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(hairlineDividerColor)
                .frame(height: 0.5)
        }
    }

    // MARK: - Actions

    private func triggerButton(_ action: AAPInteractionAction) {
        guard isInteractiveEnabled else { return }
        if let confirmMsg = action.confirm, !confirmMsg.isEmpty, confirmingButtonID != action.id {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            confirmingButtonID = action.id
            confirmPromptMessage = confirmMsg
            return
        }
        confirmingButtonID = nil
        confirmPromptMessage = nil
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        submitAction(action.id, input: nil)
    }

    private func submitForm(_ action: AAPInteractionAction, fromStep step: Int) {
        guard isInteractiveEnabled else { return }
        switch formState.validateAndBuildPayload(from: step) {
        case .notOnLastStep:
            return
        case .missingRequired(_, let label):
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            validationWarning = "请先完成必填项：\(label)"
        case .submitted(let payload):
            validationWarning = nil
            activeDockSheet = nil
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            submitAction(action.id, input: .object(payload))
        }
    }

    private func submitAction(_ actionID: String, input: JSONValue?) {
        answeringActionID = actionID
        onInteract(interaction.id, actionID, input)
        // Safety reset if the network call fails and the interaction stays on screen.
        DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
            if answeringActionID == actionID {
                answeringActionID = nil
            }
        }
    }
}

// MARK: - Shared Form Field Renderer (Used in Both Bottom Dock and On-Demand Full Sheet)

private struct InteractionFormFieldView: View {
    let field: AAPFormField
    @Binding var formState: InteractionFormState
    let colorScheme: ColorScheme
    @FocusState private var isCustomTextFocused: Bool

    private var unselectedFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.055) : Color.black.opacity(0.038)
    }

    private var selectedFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.13) : Color.black.opacity(0.085)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 3) {
                    Text(field.label)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                    if field.required == true {
                        Text("*")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.red)
                    }
                }
                if let desc = field.description, !desc.isEmpty {
                    Text(desc)
                        .font(.caption)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                }
            }

            switch field.input.type {
            case "single_select":
                singleSelectOptions
            case "multi_select":
                multiSelectOptions
            default:
                textFieldInput
            }
        }
    }

    private var singleSelectOptions: some View {
        let options = field.input.options ?? []
        let selected = formState.singleValues[field.id] ?? ""
        let customSelected = selected == InteractionFormState.customSentinel
        let customBinding = Binding<String>(
            get: { formState.customInputs[field.id] ?? "" },
            set: { newVal in
                formState.singleValues[field.id] = InteractionFormState.customSentinel
                formState.customInputs[field.id] = newVal
            }
        )

        return VStack(spacing: 7) {
            ForEach(options, id: \.value) { opt in
                let isSelected = selected == opt.value
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    formState.singleValues[field.id] = opt.value
                } label: {
                    HStack(alignment: .top, spacing: 11) {
                        ZStack {
                            Circle()
                                .fill(isSelected ? AppTheme.primaryControlBackground(colorScheme) : Color.clear)
                                .overlay {
                                    if !isSelected {
                                        Circle()
                                            .strokeBorder(AppTheme.secondaryText(colorScheme).opacity(0.45), lineWidth: 1.5)
                                    }
                                }
                                .frame(width: 20, height: 20)
                            if isSelected {
                                AppSymbol("checkmark", size: 12)
                                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            }
                        }
                        .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(opt.label)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .multilineTextAlignment(.leading)
                            if let desc = opt.description, !desc.isEmpty {
                                Text(desc)
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 48, alignment: .leading)
                    .background(isSelected ? selectedFill : unselectedFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                .buttonStyle(.plain)
            }

            if field.input.allowCustom == true {
                HStack(spacing: 11) {
                    ZStack {
                        Circle()
                            .fill(customSelected ? AppTheme.primaryControlBackground(colorScheme) : Color.clear)
                            .overlay {
                                if !customSelected {
                                    Circle()
                                        .strokeBorder(AppTheme.secondaryText(colorScheme).opacity(0.45), lineWidth: 1.5)
                                }
                            }
                            .frame(width: 20, height: 20)
                        AppSymbol(customSelected ? "checkmark" : "plus", size: 12)
                            .foregroundStyle(
                                customSelected
                                    ? AppTheme.primaryControlForeground(colorScheme)
                                    : AppTheme.secondaryText(colorScheme)
                            )
                    }
                    TextField("其他（输入自定义想法…）", text: customBinding)
                        .font(.body)
                        .focused($isCustomTextFocused)
                        .onChange(of: isCustomTextFocused) { _, focused in
                            if focused {
                                formState.singleValues[field.id] = InteractionFormState.customSentinel
                            }
                        }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(minHeight: 48)
                .background(customSelected ? selectedFill : unselectedFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    private var multiSelectOptions: some View {
        let options = field.input.options ?? []
        let picked = formState.multiValues[field.id] ?? []
        let customBinding = Binding<String>(
            get: { formState.customInputs[field.id] ?? "" },
            set: { formState.customInputs[field.id] = $0 }
        )
        let hasCustom = !(formState.customInputs[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        return VStack(spacing: 7) {
            ForEach(options, id: \.value) { opt in
                let isChecked = picked.contains(opt.value)
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    var next = picked
                    if isChecked { next.remove(opt.value) } else { next.insert(opt.value) }
                    formState.multiValues[field.id] = next
                } label: {
                    HStack(alignment: .top, spacing: 11) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isChecked ? AppTheme.primaryControlBackground(colorScheme) : Color.clear)
                                .overlay {
                                    if !isChecked {
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .strokeBorder(AppTheme.secondaryText(colorScheme).opacity(0.45), lineWidth: 1.5)
                                    }
                                }
                                .frame(width: 20, height: 20)
                            if isChecked {
                                AppSymbol("checkmark", size: 12)
                                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            }
                        }
                        .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(opt.label)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .multilineTextAlignment(.leading)
                            if let desc = opt.description, !desc.isEmpty {
                                Text(desc)
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 48, alignment: .leading)
                    .background(isChecked ? selectedFill : unselectedFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                .buttonStyle(.plain)
            }

            if field.input.allowCustom == true {
                HStack(spacing: 11) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(hasCustom ? AppTheme.primaryControlBackground(colorScheme) : Color.clear)
                            .overlay {
                                if !hasCustom {
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(AppTheme.secondaryText(colorScheme).opacity(0.45), lineWidth: 1.5)
                                }
                            }
                            .frame(width: 20, height: 20)
                        AppSymbol(hasCustom ? "checkmark" : "plus", size: 12)
                            .foregroundStyle(
                                hasCustom
                                    ? AppTheme.primaryControlForeground(colorScheme)
                                    : AppTheme.secondaryText(colorScheme)
                            )
                    }
                    TextField("补充其他选项…", text: customBinding)
                        .font(.body)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(minHeight: 48)
                .background(hasCustom ? selectedFill : unselectedFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    @ViewBuilder
    private var textFieldInput: some View {
        let binding = Binding<String>(
            get: { formState.textValues[field.id] ?? "" },
            set: { formState.textValues[field.id] = $0 }
        )
        Group {
            if field.input.secret == true {
                SecureField(field.input.placeholder ?? field.label, text: binding)
            } else {
                TextField(field.input.placeholder ?? field.label, text: binding, axis: .vertical)
                    .lineLimit(1...4)
            }
        }
        .font(.body)
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
        .frame(minHeight: 46)
        .background(unselectedFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

// MARK: - On-Demand Full-Screen Preview Sheet (Long Command / Arguments / Plan Text)

private struct InteractionFullContentSheet: View {
    let title: String
    let interaction: AAPInteraction
    let toolContext: InteractionToolContext
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var copied = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !interaction.title.isEmpty && interaction.title != title {
                        Text(interaction.title)
                            .font(.headline)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                    }
                    if let cmd = toolContext.command {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("执行命令")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                Spacer()
                                Button {
                                    UIPasteboard.general.string = cmd
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    copied = true
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                                } label: {
                                    Label(copied ? "已复制" : "复制", appSymbol: copied ? "checkmark" : "doc.on.doc")
                                        .font(.caption.weight(.medium))
                                }
                                .buttonStyle(.plain)
                            }
                            Text("$ \(cmd)")
                                .font(.system(.footnote, design: .monospaced))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                                .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        }
                    }
                    if let cwd = toolContext.cwd, !cwd.isEmpty {
                        Label(cwd, appSymbol: "folder")
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                    if let summary = interaction.summary, !summary.isEmpty {
                        Text(summary)
                            .font(.body)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .textSelection(.enabled)
                    }
                    if let args = toolContext.argumentsPreview {
                        Text(args)
                            .font(.system(.footnote, design: .monospaced))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    }
                }
                .padding(18)
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { SheetCloseToolbar { dismiss() } }
        }
        .appSheetPresentation(.compact)
    }
}

// MARK: - On-Demand Full-Screen Form Sheet (Shares Live `InteractionFormState` Binding)

private struct InteractionFullFormSheet: View {
    let title: String
    let summary: String?
    let formAction: AAPInteractionAction
    @Binding var formState: InteractionFormState
    let secondaryButtons: [AAPInteractionAction]
    let enabled: Bool
    @Binding var validationWarning: String?
    let onTriggerSecondary: (AAPInteractionAction) -> Void
    let onSubmitForm: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if formState.isMultiStep {
                    HStack(spacing: 5) {
                        ForEach(Array(formState.fields.enumerated()), id: \.element.id) { idx, field in
                            let isCurrent = idx == formState.currentStep
                            let isAnswered = formState.isFieldAnswered(field)
                            Button {
                                UISelectionFeedbackGenerator().selectionChanged()
                                validationWarning = nil
                                formState.jumpToStep(idx)
                            } label: {
                                Capsule()
                                    .fill(
                                        isCurrent
                                            ? AppTheme.primaryText(colorScheme)
                                            : (isAnswered
                                                ? AppTheme.primaryText(colorScheme).opacity(0.45)
                                                : AppTheme.primaryText(colorScheme).opacity(0.14))
                                    )
                                    .frame(height: 4)
                                    .padding(.vertical, 6)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.top, 8)
                    .padding(.bottom, 6)
                }

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let summary, !summary.isEmpty {
                            Text(summary)
                                .font(.footnote)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        if let activeField = formState.activeField {
                            InteractionFormFieldView(
                                field: activeField,
                                formState: $formState,
                                colorScheme: colorScheme
                            )
                            .id("sheet.field.\(activeField.id).\(formState.currentStep)")
                        }
                        if let warn = validationWarning {
                            Text(warn)
                                .font(.footnote)
                                .foregroundStyle(.red)
                        }
                    }
                    .padding(18)
                }

                let stepSnapshot = formState.currentStep
                HStack(spacing: 10) {
                    if formState.isMultiStep && !formState.isFirstStep {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            validationWarning = nil
                            formState.previousStep(from: stepSnapshot)
                        } label: {
                            HStack(spacing: 4) {
                                AppSymbol("chevron.left", size: 14)
                                Text("上一步").font(.subheadline.weight(.semibold))
                            }
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .padding(.horizontal, 16)
                            .frame(height: 44)
                            .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .id("sheet.form.prev.\(stepSnapshot)")
                    } else {
                        ForEach(secondaryButtons) { act in
                            let isDanger = InteractionPermissionInference.isDecline(id: act.id, tone: act.tone)
                            Button(InteractionActionLocalizer.localizedLabel(act.label, preferChinese: ApprovalActionLocale.preferChinese)) {
                                dismiss()
                                onTriggerSecondary(act)
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(isDanger ? Color.red : AppTheme.secondaryText(colorScheme))
                            .disabled(!enabled)
                        }
                    }

                    Spacer()

                    if formState.isMultiStep && !formState.isLastStep {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            validationWarning = nil
                            formState.advanceStep(from: stepSnapshot)
                        } label: {
                            HStack(spacing: 4) {
                                Text("下一步").font(.subheadline.weight(.semibold))
                                AppSymbol("chevron.right", size: 14)
                            }
                            .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            .padding(.horizontal, 20)
                            .frame(height: 44)
                            .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .id("sheet.form.next.\(stepSnapshot)")
                    } else {
                        Button {
                            onSubmitForm()
                        } label: {
                            Text(InteractionActionLocalizer.localizedSubmitLabel(formAction.submitLabel, fallback: "提交回答", preferChinese: ApprovalActionLocale.preferChinese))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                                .padding(.horizontal, 22)
                                .frame(height: 44)
                                .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(!enabled)
                        .id("sheet.form.submit.\(stepSnapshot)")
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .background(AppTheme.appBackground(colorScheme))
            }
            .background(AppTheme.appBackground(colorScheme))
            .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: formState.currentStep)
            .navigationTitle(formState.isMultiStep ? "\(title) · \(formState.currentStep + 1)/\(formState.fields.count)" : title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { SheetCloseToolbar { dismiss() } }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.appBackground(colorScheme))
    }
}

// MARK: - Shrink-Wrapping Bounded Scroll Container

/// Shrinks tightly to its content's natural vertical height while <= `maxHeight`, and scrolls smoothly
/// with automatic indicators once content exceeds `maxHeight`. Avoids `ViewThatFits` centering quirks.
private struct MaxHeightScrollView<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: () -> Content
    @State private var contentHeight: CGFloat = 0

    var body: some View {
        ScrollView {
            content()
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { newHeight in
                    if newHeight > 0, abs(contentHeight - newHeight) > 0.5 {
                        contentHeight = newHeight
                    }
                }
        }
        .scrollIndicators(.automatic)
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: contentHeight > 0 ? min(contentHeight, maxHeight) : nil)
        .frame(maxHeight: maxHeight)
    }
}
