// Plan B (`ChatGPT iOS 26` split single-row Liquid Glass capsule morphing smoothly into a 2-row Liquid Glass card):
// - Resting (unfocused & empty): standalone circular Liquid Glass `[+]` insert Menu + compact single-line Liquid Glass
//   capsule pill (`~48–50pt` height) inside one `GlassEffectContainer`, keeping foreground controls 100% razor-sharp
//   above the glass material.
// - Focused, non-empty, or with attachments (`draft.isExpanded`): smooth `.smooth(duration: 0.25)` Liquid Glass morph
//   into a unified full-width card revealing the bottom toolbar (`+` insert Menu, `Model · Thinking` pill, responsive
//   `Permission` icon/pill Menu, `ContextRing`, and Codex pure-circle `[■][↑]` action cluster), plus a floating `/`
//   slash-command glass popover above the card when typing `/`.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

struct ChatComposer: View {
    @Bindable var draft: ComposerDraft
    let editor: ComposerEditorController
    let isStreaming: Bool
    var isSending: Bool = false
    var isUploading: Bool = false
    var canSend: Bool = true
    var canQueue: Bool = true
    var canSteer: Bool = false
    var sendWhileRunning: SendWhileRunningMode = .queue
    var agentLabel: String = "Agent"
    var placeholder: String = "询问 Agents…"
    /// Optional progressively shorter placeholder candidates (widest first, shortest fallback last).
    /// When non-empty, `ViewThatFits(in: .horizontal)` selects the longest candidate that fits on one line.
    var placeholderCandidates: [String] = []
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics
    var collapsedHorizontalInset: CGFloat = ChatControlMetrics.collapsedHorizontalInset
    var expandedHorizontalInset: CGFloat = ChatControlMetrics.expandedHorizontalInset
    var topPadding: CGFloat = 8
    var bottomPadding: CGFloat = 10

    var selections: [AAPSelection] = []
    var canEditSelections: Bool = true
    var commands: [AAPCommand] = []
    var usage: AAPUsageSummary? = nil
    var isLoadingSelections: Bool = false
    var canReferenceDeviceFile: Bool = false
    var canCompact: Bool = false
    var mentionWorkspace: WorkspaceStore? = nil
    var mentionContext: MentionContextInfo = .init()

    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onTakePhoto: () -> Void
    let onPickPhotos: () -> Void
    let onPickFiles: () -> Void
    let onPickDeviceFile: () -> Void
    let onOpenModelSheet: () -> Void
    let onExecuteSlashCommand: (_ command: AAPCommand) -> Void
    let onPreviewAttachment: (_ attachment: DraftAttachment) -> Void
    var onCompactContext: (() -> Void)? = nil
    var onBrowseMentionFiles: ((_ device: ListDevicesResponseDeviceRecord, _ cwd: String) -> Void)? = nil
    var onDraftChanged: (() -> Void)? = nil
    /// Optional parent-owned `GlassEffectContainer` namespace (used in `ConversationChromeOverlay` so
    /// blocking `ApprovalDock` morphs directly out of `ChatComposer`'s Liquid Glass surface).
    var glassNamespace: Namespace.ID? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Namespace private var ownGlass
    @State private var slashMenuForced = false
    @State private var mentionDismissed = false

    private var activeGlass: Namespace.ID {
        glassNamespace ?? ownGlass
    }

    private var partition: ComposerSelectionPartition {
        ComposerSelectionPartition.partition(selections)
    }

    private var canSendWhileStreaming: Bool {
        canSend && (canQueue || canSteer)
    }

    // Mobile single-button streaming ergonomics:
    // - Idle: show Send (`↑`).
    // - Streaming with empty draft: show Stop (`■`).
    // - Streaming with text/attachments (when queue/steer is supported): replace Stop with Send (`↑`)
    //   so only one clean action circle occupies the bar (long-press still exposes `立即引导` / `排队` / `停止`).
    private var showSendButton: Bool {
        !isStreaming || ((draft.canAttemptSend || isSending || isUploading) && canSendWhileStreaming)
    }

    private var showStopButton: Bool {
        isStreaming && !showSendButton
    }

    private var showsDualStreamingActions: Bool {
        false
    }

    private var canExecuteSend: Bool {
        canSend && draft.canAttemptSend && !isSending && !isUploading
    }

    private var activeSlashCommands: [AAPCommand] {
        guard draft.isExpanded, !draft.hasMentions, !commands.isEmpty else { return [] }
        if let query = SlashCommandMatcher.activeQuery(in: draft.text) {
            return SlashCommandMatcher.filter(commands, query: query)
        }
        if slashMenuForced {
            return SlashCommandMatcher.filter(commands, query: "")
        }
        return []
    }

    private var isMentionPickerOpen: Bool {
        canSend
            && mentionWorkspace != nil
            && activeSlashCommands.isEmpty
            && draft.activeAtTrigger != nil
            && !mentionDismissed
    }

    private var contextFraction: Double? {
        guard let usage,
              let used = usage.contextUsedTokens,
              let limit = usage.contextLimitTokens,
              limit > 0
        else { return nil }
        return Double(used) / Double(limit)
    }

    private var collapsedTrailingInset: CGFloat {
        max(6, (controls.diameter - controls.actionCircleDiameter) / 2)
    }

    private var unifiedSingleLineHeight: CGFloat {
        _ = dynamicTypeSize
        return ComposerTextView.singleLineBaselineHeight(for: .preferredFont(forTextStyle: .body))
    }

    private var collapsedTopPad: CGFloat {
        // Visually center body glyphs inside the 48pt capsule pill while keeping total height = exact `controls.diameter`.
        let remaining = max(16, controls.diameter - unifiedSingleLineHeight)
        return ceil(remaining / 2) + (remaining >= 22 ? 1 : 0)
    }

    private var collapsedBottomPad: CGFloat {
        let remaining = max(16, controls.diameter - unifiedSingleLineHeight)
        return max(8, remaining - collapsedTopPad)
    }

    private var collapsedTrailingReserved: CGFloat {
        var w = collapsedTrailingInset + controls.actionCircleDiameter + controls.collapsedTextTrailingGap
        if showsDualStreamingActions {
            w += controls.actionCircleDiameter + 6
        }
        if partition.mode != nil {
            w += 30 + 6
        }
        if contextFraction != nil {
            w += 30 + 2
        }
        return w
    }

    private var expandedTrailingReserved: CGFloat {
        let clusterW = showsDualStreamingActions
            ? (controls.actionCircleDiameter * 2 + 6)
            : controls.actionCircleDiameter
        return controls.expandedSideInset + clusterW + 6
    }

    var body: some View {
        let expanded = draft.isExpanded
        return VStack(spacing: 8) {
            if !activeSlashCommands.isEmpty {
                SlashCommandPopover(commands: activeSlashCommands) { cmd in
                    handleSlashPick(cmd)
                }
                .padding(.horizontal, expandedHorizontalInset)
                .chromeRegion(ChromeRegion.composerPopover)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else if isMentionPickerOpen, let workspace = mentionWorkspace, let trigger = draft.activeAtTrigger {
                MentionPickerPopover(
                    workspace: workspace,
                    context: mentionContext,
                    query: trigger.query,
                    onPick: { mention in
                        editor.replaceActiveTrigger(with: mention)
                        mentionDismissed = false
                        onDraftChanged?()
                    },
                    onDismiss: {
                        mentionDismissed = true
                    },
                    onBrowseFiles: { device, cwd in
                        editor.saveInsertionSnapshot()
                        editor.finishEditing()
                        mentionDismissed = false
                        onBrowseMentionFiles?(device, cwd)
                    }
                )
                .padding(.horizontal, expandedHorizontalInset)
                .chromeRegion(ChromeRegion.composerPopover)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            Group {
                if glassNamespace != nil {
                    composerRow(expanded: expanded)
                } else {
                    GlassEffectContainer {
                        composerRow(expanded: expanded)
                    }
                }
            }
            .padding(
                .horizontal,
                expanded ? expandedHorizontalInset : collapsedHorizontalInset
            )
        }
        .padding(.top, topPadding)
        .padding(.bottom, bottomPadding)
        // Critically-damped spring matching iOS's native keyboard animation velocity curve so the
        // composer morph stays phase-locked with the rising/falling keyboard at 120Hz.
        .animation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 1.0), value: expanded)
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: activeSlashCommands.map(\.id))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: isMentionPickerOpen)
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: showsDualStreamingActions)
        .onChange(of: draft.text) { _, _ in
            if slashMenuForced { slashMenuForced = false }
        }
        .onChange(of: draft.activeAtTrigger) { _, _ in
            if mentionDismissed { mentionDismissed = false }
        }
        .onChange(of: draft.isExpanded) { _, expanded in
            if !expanded {
                if slashMenuForced { slashMenuForced = false }
                if mentionDismissed { mentionDismissed = false }
            }
        }
    }

    private func composerRow(expanded: Bool) -> some View {
        ZStack(alignment: .bottomLeading) {
            VStack(alignment: .leading, spacing: 0) {
                if expanded && !draft.attachments.isEmpty {
                    attachmentTray
                }

                // Row 1: Persistent NativeComposerEditor (`UITextView` never unmounts across morph!).
                // Pure standard SwiftUI padding + VStack layout with zero structural view insertion/removal
                // ensures true 120Hz frame-by-frame interpolation alongside the rising/falling iOS keyboard.
                ZStack(alignment: .topLeading) {
                    AdaptiveComposerPlaceholder(
                        candidates: placeholderCandidates.isEmpty ? [placeholder] : placeholderCandidates,
                        color: AppTheme.secondaryText(colorScheme),
                        lineHeight: unifiedSingleLineHeight
                    )
                    .opacity(draft.hasVisualContent ? 0 : 1)
                    .animation(nil, value: draft.hasVisualContent)
                    .allowsHitTesting(false)
                    .accessibilityHidden(draft.hasVisualContent)
                    NativeComposerEditor(
                        draft: draft,
                        controller: editor,
                        maximumHeight: maximumEditorHeight,
                        onCommandSend: { onSend("auto") },
                        onDraftChange: {
                            onDraftChanged?()
                        }
                    )
                }
                .padding(.leading, controls.textInset)
                .padding(.trailing, expanded ? controls.textInset : collapsedTrailingReserved)
                .padding(
                    .top,
                    expanded
                        ? (draft.attachments.isEmpty ? controls.textTopInset : controls.textTopInsetWithAttachments)
                        : collapsedTopPad
                )
                .padding(.bottom, expanded ? controls.textToActions : collapsedBottomPad)

                // Row 2: Expanded bottom toolbar (`+` slot + `[ (🛡️) Model ⌄ ]` + ContextRing).
                // Stays persistently mounted (zero Menu rebuild stall on keyboard open) and reveals
                // smoothly from height 0 → 44pt at 120Hz.
                HStack(spacing: 8) {
                    // Exact footprint reserved for the single persistent `+` Menu button overlaid above.
                    Color.clear
                        .frame(width: controls.expandedPlusDiameter, height: controls.toolbarRowHeight)
                        .allowsHitTesting(false)

                    expandedMiddleControls
                        .frame(height: controls.toolbarRowHeight)
                        .clipped()
                }
                .padding(.leading, controls.expandedSideInset)
                .padding(.trailing, expandedTrailingReserved)
                .padding(.bottom, controls.expandedBottomInset)
                .frame(
                    height: expanded ? (controls.toolbarRowHeight + controls.expandedBottomInset) : 0,
                    alignment: .bottom
                )
                .opacity(expanded ? 1 : 0)
                .clipped()
                .allowsHitTesting(expanded)
                .accessibilityHidden(!expanded)
            }
            .frame(maxWidth: .infinity, minHeight: controls.diameter, alignment: .leading)
            .overlay(alignment: .bottomTrailing) {
                trailingActionCluster
                    .frame(height: controls.actionCircleDiameter)
                    .padding(.trailing, expanded ? controls.expandedSideInset : collapsedTrailingInset)
                    .padding(.bottom, expanded ? controls.expandedBottomInset : collapsedTrailingInset)
            }
            .contentShape(Rectangle())
            .onTapGesture {
                editor.focus()
            }
            .glassEffect(
                .regular,
                in: .rect(cornerRadius: controls.collapsedCornerRadius)
            )
            .glassEffectID("bottom.dock", in: activeGlass)
            // Pure animatable leading inset leaves exact 48pt + 9pt room for the standalone `+` glass circle
            // when collapsed and glides smoothly to 0pt without destroying/inserting a placeholder view.
            .padding(.leading, expanded ? 0 : (controls.diameter + controls.splitGap))

            // Single persistent `+` Menu button:
            // - Collapsed: renders as its own interactive 48pt Liquid Glass circle (`.regular.interactive()`).
            // - Expanded: morphs to `.identity` (zero double-glass, stays in the front glass compositing pass
            //   crisp above the card) and glides 3pt into the bottom-left 34pt toolbar slot without ever vanishing.
            insertMenuButton(isStandalone: !expanded)
                .frame(
                    width: expanded ? controls.expandedPlusDiameter : controls.diameter,
                    height: expanded ? controls.toolbarRowHeight : controls.diameter
                )
                .glassEffect(expanded ? .identity : .regular.interactive(), in: .circle)
                .padding(.leading, expanded ? controls.expandedSideInset : 0)
                .padding(.bottom, expanded ? controls.expandedBottomInset : 0)
        }
    }

    // MARK: - Compact Native `+` Insert Menu (17pt Harmonious Lucide Glyphs)

    private var chipFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.075) : Color.black.opacity(0.045)
    }

    private var chipStroke: Color {
        colorScheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.10)
    }

    private func insertMenuButton(isStandalone: Bool) -> some View {
        Menu {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onTakePhoto()
            } label: {
                MenuSymbolLabel("拍照", appSymbol: "camera")
            }

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onPickPhotos()
            } label: {
                MenuSymbolLabel("照片图库", appSymbol: "photo.on.rectangle")
            }

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onPickFiles()
            } label: {
                MenuSymbolLabel("本地文件", appSymbol: "doc")
            }

            if canReferenceDeviceFile {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onPickDeviceFile()
                } label: {
                    MenuSymbolLabel("引用设备文件", appSymbol: "folder")
                }
            }

            if mentionWorkspace != nil {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    slashMenuForced = false
                    mentionDismissed = false
                    editor.insertAtTrigger()
                    onDraftChanged?()
                } label: {
                    Label("引用资源", systemImage: "at")
                }
            }

            if !draft.hasMentions && commands.contains(where: { $0.disabled != true }) {
                Divider()
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let existing = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if existing.isEmpty {
                        slashMenuForced = false
                        editor.setText("/", focus: true)
                        onDraftChanged?()
                    } else if existing.hasPrefix("/") {
                        slashMenuForced = false
                        editor.setText(draft.text, focus: true)
                    } else {
                        slashMenuForced = true
                        editor.setText(draft.text, focus: true)
                    }
                } label: {
                    MenuSymbolLabel("斜杠命令", appSymbol: "command")
                }
            }
        } label: {
            AppSymbol("plus", size: 21)
                .scaleEffect(isStandalone ? 1.0 : (18.0 / 21.0))
                .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(isStandalone ? 0.90 : 0.88))
                .frame(
                    width: isStandalone ? controls.diameter : controls.expandedPlusDiameter,
                    height: isStandalone ? controls.diameter : controls.expandedPlusDiameter
                )
                .background(
                    Circle().fill(chipFill.opacity(isStandalone ? 0 : 1))
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isSending || isUploading)
        .accessibilityLabel("插入附件或命令")
        .accessibilityIdentifier("chat.composer.plus")
    }

    // MARK: - Expanded Bottom-Row Middle Controls (Concentric [ (Permission) Model ⌄ ] + ContextRing)

    private var expandedMiddleControls: some View {
        let hasContextRing = contextFraction != nil && !showsDualStreamingActions
        let hasModel = partition.hasModelSheetContent
        let mode = partition.mode

        return HStack(spacing: 6) {
            if hasModel || mode != nil {
                combinedPermissionModelControl(mode: mode, hasModel: hasModel)
                    .layoutPriority(1)
            } else if isLoadingSelections && selections.isEmpty {
                HStack(spacing: 6) {
                    WebSpinner(size: 14)
                    Text(agentLabel)
                        .font(.subheadline)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                }
                .padding(.leading, 4)
            } else {
                Text(agentLabel)
                    .font(.subheadline)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(1)
                    .padding(.leading, 4)
            }

            Spacer(minLength: 4)

            if hasContextRing, let fraction = contextFraction {
                contextRingMenu(fraction: fraction)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    /// Unified shared-arc button combining the left Permission circle (`34pt`, `r = 17pt`, flush with zero gap)
    /// and the right Model capsule (`34pt`, `r = 17pt`). Tapping ANYWHERE on the control opens one unified
    /// `ModelAndThinkingSheet` containing Model, Thinking, Permission, Usage, and extra options — keeping
    /// touch targets large and motor-accessible.
    @ViewBuilder
    private func combinedPermissionModelControl(mode: AAPSelection?, hasModel: Bool) -> some View {
        if let mode, hasModel, let parts = partition.composerModelParts(agentLabel: agentLabel) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onOpenModelSheet()
            } label: {
                HStack(spacing: 0) {
                    permissionSharedArcCircleBadge(mode)

                    HStack(spacing: 5) {
                        Text(parts.model)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if let thought = parts.thought {
                            Text(thought)
                                .font(.callout)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        AppSymbol("chevron.down", size: 12)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                    .padding(.leading, 9)
                    .padding(.trailing, 12)
                    .frame(height: 34)
                }
                .frame(height: 34)
                .background(chipFill, in: Capsule())
                .clipShape(Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isSending || !canEditSelections)
            .accessibilityLabel(combinedAccessibilityLabel(mode: mode))
            .accessibilityIdentifier("chat.composer.model")
        } else if hasModel, let parts = partition.composerModelParts(agentLabel: agentLabel) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onOpenModelSheet()
            } label: {
                HStack(spacing: 5) {
                    Text(parts.model)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if let thought = parts.thought {
                        Text(thought)
                            .font(.callout)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    AppSymbol("chevron.down", size: 12)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                }
                .padding(.leading, 13)
                .padding(.trailing, 10)
                .frame(height: 34)
                .background(chipFill, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isSending || !canEditSelections)
            .accessibilityLabel(modelAccessibilityLabel)
            .accessibilityIdentifier("chat.composer.model")
        } else if let mode {
            permissionStandaloneButton(mode)
        }
    }

    private func permissionSharedArcCircleBadge(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let opt = ComposerSelectionPartition.currentOption(for: mode)
        let level = ComposerModeLevel.resolve(value: current, tone: opt?.tone ?? mode.tone)
        let isWarning = ComposerSelectionPartition.isModeWarning(mode)

        let circleFill: Color = {
            if isWarning {
                return Color.orange.opacity(colorScheme == .dark ? 0.18 : 0.11)
            }
            return colorScheme == .dark
                ? Color.white.opacity(0.085)
                : Color.white.opacity(0.88)
        }()
        let iconTint: Color = isWarning
            ? Color.orange
            : AppTheme.primaryText(colorScheme).opacity(0.82)

        return AppSymbol(level.symbolName, size: 16)
            .foregroundStyle(iconTint)
            .frame(width: 34, height: 34)
            .background(circleFill, in: Circle())
    }

    private func permissionStandaloneButton(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let opt = ComposerSelectionPartition.currentOption(for: mode)
        let level = ComposerModeLevel.resolve(value: current, tone: opt?.tone ?? mode.tone)
        let isWarning = ComposerSelectionPartition.isModeWarning(mode)
        let label = ComposerSelectionPartition.displayLabel(for: mode)
        let options = mode.options ?? []

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenModelSheet()
        } label: {
            AppSymbol(level.symbolName, size: 16)
                .foregroundStyle(isWarning ? Color.orange : AppTheme.primaryText(colorScheme).opacity(0.82))
                .frame(width: 34, height: 34)
                .background(
                    isWarning ? Color.orange.opacity(colorScheme == .dark ? 0.18 : 0.11) : chipFill,
                    in: Circle()
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(mode.disabled == true || options.isEmpty || isSending || !canEditSelections)
        .accessibilityLabel("\(agentLabel) 可以做什么：\(label)")
        .accessibilityIdentifier("chat.composer.permission")
    }

    private func combinedAccessibilityLabel(mode: AAPSelection) -> String {
        let perm = ComposerSelectionPartition.displayLabel(for: mode)
        return "\(modelAccessibilityLabel)，权限：\(perm)"
    }

    private var modelAccessibilityLabel: String {
        guard let parts = partition.composerModelParts(agentLabel: agentLabel) else { return "模型" }
        if let t = parts.thought { return "模型：\(parts.model)，\(t)" }
        return "模型：\(parts.model)"
    }

    private func collapsedPermissionIndicator(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let opt = ComposerSelectionPartition.currentOption(for: mode)
        let level = ComposerModeLevel.resolve(value: current, tone: opt?.tone ?? mode.tone)
        let isWarning = ComposerSelectionPartition.isModeWarning(mode)
        let label = ComposerSelectionPartition.displayLabel(for: mode)
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenModelSheet()
        } label: {
            AppSymbol(level.symbolName, size: 17)
                .foregroundStyle(
                    isWarning
                        ? Color.orange
                        : AppTheme.secondaryText(colorScheme)
                )
                .frame(width: 30, height: 34)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isSending || !canEditSelections)
        .accessibilityLabel("\(agentLabel) 选项，当前权限：\(label)")
    }

    private func contextRingMenu(fraction: Double) -> some View {
        let pct = Int((min(max(fraction, 0), 1) * 100).rounded())
        let usedK = (usage?.contextUsedTokens ?? 0) / 1000
        let limitK = (usage?.contextLimitTokens ?? 0) / 1000
        return Menu {
            Section("上下文用量") {
                Text("已用 \(pct)% · \(usedK)k / \(limitK)k tokens")
            }
            if canCompact, let onCompactContext {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onCompactContext()
                } label: {
                    MenuSymbolLabel("压缩上下文", appSymbol: "shrink")
                }
            }
        } label: {
            ContextRing(fraction: fraction)
                .frame(width: 16, height: 16)
                .frame(width: 30, height: 34)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("上下文已用 \(pct)%")
    }

    private func collapsedContextIndicator(fraction: Double) -> some View {
        let pct = Int((min(max(fraction, 0), 1) * 100).rounded())
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenModelSheet()
        } label: {
            ContextRing(fraction: fraction)
                .frame(width: 16, height: 16)
                .frame(width: 30, height: 34)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("上下文已用 \(pct)%")
    }

    // MARK: - Web-v3 1:1 Pure-Circle Trailing Action Cluster (`[■]`, `[↑]`, or `[■][↑]`)
    // In collapsed resting state, also surfaces compact Permission + ContextRing status triggers
    // cleanly ahead of the primary action circle so both stay glanceable & 1-tap accessible.
    // Kept persistently mounted (hidden via width/opacity when expanded) so focusing the keyboard
    // never pays a SwiftUI view-teardown or UIMenu rebuild stall on frame 0.

    private var collapsedBadgesWidth: CGFloat {
        let modeWidth: CGFloat = partition.mode != nil ? 30 : 0
        let ringWidth: CGFloat = contextFraction != nil ? 30 : 0
        let gap: CGFloat = (partition.mode != nil && contextFraction != nil) ? 2 : 0
        return modeWidth + ringWidth + gap
    }

    private var trailingActionCluster: some View {
        let expanded = draft.isExpanded
        let hasCollapsedBadges = collapsedBadgesWidth > 0
        return HStack(spacing: expanded ? 0 : 6) {
            if hasCollapsedBadges {
                HStack(spacing: 2) {
                    if let mode = partition.mode {
                        collapsedPermissionIndicator(mode)
                    }
                    if let fraction = contextFraction {
                        collapsedContextIndicator(fraction: fraction)
                    }
                }
                .frame(width: expanded ? 0 : collapsedBadgesWidth, alignment: .trailing)
                .opacity(expanded ? 0 : 1)
                .clipped()
                .allowsHitTesting(!expanded)
                .accessibilityHidden(expanded)
            }

            if showStopButton {
                let isSecondary = showSendButton
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onStop()
                } label: {
                    RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                        .fill(
                            isSecondary
                                ? AppTheme.primaryText(colorScheme)
                                : AppTheme.primaryControlForeground(colorScheme)
                        )
                        .frame(width: 11.5, height: 11.5)
                        .frame(width: controls.actionCircleDiameter, height: controls.actionCircleDiameter)
                        .background(
                            isSecondary
                                ? AppTheme.secondaryFill(colorScheme)
                                : AppTheme.primaryControlBackground(colorScheme),
                            in: Circle()
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("停止")
                .accessibilityIdentifier("chat.composer.stop")
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            }

            if showSendButton {
                Button {
                    onSend("auto")
                } label: {
                    Group {
                        if isSending || isUploading {
                            WebSpinner(size: 15, color: AppTheme.primaryControlForeground(colorScheme))
                        } else {
                            AppSymbol("arrow.up", size: 18)
                                .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                        }
                    }
                    .frame(width: controls.actionCircleDiameter, height: controls.actionCircleDiameter)
                    .background(AppTheme.primaryControlBackground(colorScheme), in: Circle())
                    .compositingGroup()
                    .opacity((canExecuteSend || isSending || isUploading) ? 1 : 0.38)
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canExecuteSend)
                .contextMenu {
                    if isStreaming {
                        if canQueue {
                            Button {
                                onSend("queue")
                            } label: {
                                MenuSymbolLabel("排队", appSymbol: "clock")
                            }
                        }
                        if canSteer {
                            Button {
                                onSend("steer")
                            } label: {
                                MenuSymbolLabel("立即引导", appSymbol: "bolt")
                            }
                        }
                        Divider()
                        Button(role: .destructive) {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            onStop()
                        } label: {
                            MenuSymbolLabel("停止运行", appSymbol: "stop.circle")
                        }
                    }
                }
                .accessibilityLabel(primaryActionAccessibilityLabel)
                .accessibilityIdentifier("chat.composer.send")
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            }
        }
    }

    private var primaryActionAccessibilityLabel: String {
        if isStreaming {
            return (sendWhileRunning == .steer && canSteer) ? "立即引导" : "排队"
        }
        return "发送"
    }

    // MARK: - Attachment Draft Strip (Tappable Preview + 10 MiB Badge)

    private var attachmentTray: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.attachments) { att in
                    HStack(spacing: 7) {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onPreviewAttachment(att)
                        } label: {
                            HStack(spacing: 7) {
                                if let thumbData = att.thumbnailData ?? (att.isImage ? att.localData : nil),
                                   let uiImg = UIImage(data: thumbData) {
                                    Image(uiImage: uiImg)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 26, height: 26)
                                        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                                } else {
                                    AppSymbol(
                                        att.isWorkspaceReference ? "folder" : AppFileSymbol.name(for: att.filename),
                                        size: 16
                                    )
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .frame(width: 24, height: 24)
                                    .background(AppTheme.mutedFill(colorScheme), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                }

                                VStack(alignment: .leading, spacing: 1) {
                                    Text(att.filename)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                        .lineLimit(1)
                                    HStack(spacing: 4) {
                                        if att.hasCompatibilityWarning {
                                            AppSymbol("exclamationmark.triangle", size: 10)
                                                .foregroundStyle(.orange)
                                        }
                                        if att.transfersViaCloudDrive {
                                            AppSymbol("cloud", size: 10)
                                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        }
                                        Text(att.formattedSize)
                                            .font(.caption2)
                                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                            .lineLimit(1)
                                    }
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("预览附件 \(att.filename)")

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            draft.attachments.removeAll { $0.id == att.id }
                        } label: {
                            AppSymbol("xmark", size: 12)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .frame(width: 22, height: 22)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("移除附件 \(att.filename)")
                    }
                    .padding(.leading, 7)
                    .padding(.trailing, 6)
                    .padding(.vertical, 6)
                    .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .strokeBorder(AppTheme.border(colorScheme).opacity(0.75), lineWidth: 0.5)
                    )
                }
            }
            .padding(.horizontal, 12)
        }
        .padding(.top, 11)
        .padding(.bottom, 2)
    }

    // MARK: - Slash Command Selection

    private func handleSlashPick(_ cmd: AAPCommand) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        slashMenuForced = false
        if cmd.execution == "action" {
            editor.setText("", focus: false)
            onDraftChanged?()
            onExecuteSlashCommand(cmd)
        } else {
            let filled = "/\(cmd.name) "
            editor.setText(filled, focus: true)
            onDraftChanged?()
        }
    }
}

/// Renders the longest placeholder candidate that fits on a single line within the composer's
/// current width (automatically stepping down when collapsed or on narrow screens / larger Dynamic Type).
private struct AdaptiveComposerPlaceholder: View {
    let candidates: [String]
    let color: Color
    let lineHeight: CGFloat

    var body: some View {
        let list = candidates.isEmpty ? [""] : candidates
        Group {
            if list.count == 1 {
                Text(list[0])
                    .font(.body)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } else {
                ViewThatFits(in: .horizontal) {
                    ForEach(Array(list.dropLast().enumerated()), id: \.offset) { _, candidate in
                        Text(candidate)
                            .font(.body)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    Text(list.last ?? "")
                        .font(.body)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .foregroundStyle(color)
        .frame(maxWidth: .infinity, minHeight: lineHeight, maxHeight: lineHeight, alignment: .topLeading)
    }
}
