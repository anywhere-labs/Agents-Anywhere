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
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics
    var collapsedHorizontalInset: CGFloat = ChatControlMetrics.collapsedHorizontalInset
    var expandedHorizontalInset: CGFloat = ChatControlMetrics.expandedHorizontalInset
    var topPadding: CGFloat = 8
    var bottomPadding: CGFloat = 10

    var selections: [AAPSelection] = []
    var commands: [AAPCommand] = []
    var usage: AAPUsageSummary? = nil
    var isLoadingSelections: Bool = false
    var canReferenceDeviceFile: Bool = false
    var canCompact: Bool = false

    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onTakePhoto: () -> Void
    let onPickPhotos: () -> Void
    let onPickFiles: () -> Void
    let onPickDeviceFile: () -> Void
    let onOpenModelSheet: () -> Void
    let onSelectOption: (_ id: String, _ value: JSONValue) -> Void
    let onExecuteSlashCommand: (_ command: AAPCommand) -> Void
    let onPreviewAttachment: (_ attachment: DraftAttachment) -> Void
    var onCompactContext: (() -> Void)? = nil
    var onDraftTextChanged: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass

    private var partition: ComposerSelectionPartition {
        ComposerSelectionPartition.partition(selections)
    }

    private var canSendWhileStreaming: Bool {
        canSend && (canQueue || canSteer)
    }

    private var showsDualStreamingActions: Bool {
        isStreaming && draft.canAttemptSend && canSendWhileStreaming && !isSending && !isUploading
    }

    private var showsSingleStopAction: Bool {
        isStreaming && !showsDualStreamingActions && !isSending && !isUploading
    }

    private var primarySendEnabled: Bool {
        guard !isSending && !isUploading else { return false }
        if showsSingleStopAction { return true }
        return canSend && draft.canAttemptSend
    }

    private var activeSlashCommands: [AAPCommand] {
        guard draft.isExpanded,
              let query = SlashCommandMatcher.activeQuery(in: draft.text),
              !commands.isEmpty
        else { return [] }
        return SlashCommandMatcher.filter(commands, query: query)
    }

    private var contextFraction: Double? {
        guard let usage,
              let used = usage.contextUsedTokens,
              let limit = usage.contextLimitTokens,
              limit > 0
        else { return nil }
        return Double(used) / Double(limit)
    }

    var body: some View {
        VStack(spacing: 8) {
            if !activeSlashCommands.isEmpty {
                SlashCommandPopover(commands: activeSlashCommands) { cmd in
                    handleSlashPick(cmd)
                }
                .padding(.horizontal, expandedHorizontalInset)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            GlassEffectContainer(spacing: controls.splitGap) {
                HStack(alignment: .bottom, spacing: draft.isExpanded ? 0 : controls.splitGap) {
                    if !draft.isExpanded {
                        insertMenuButton(isStandalone: true)
                            .frame(width: controls.diameter, height: controls.diameter)
                            .glassEffect(.regular.interactive(), in: .circle)
                            .glassEffectID("composer.plus", in: glass)
                            .transition(.scale(scale: 0.72).combined(with: .opacity))
                    }

                    VStack(spacing: 0) {
                        if draft.isExpanded && !draft.attachments.isEmpty {
                            attachmentTray
                        }

                        ComposerLayout(
                            expanded: draft.isExpanded,
                            hasAttachments: !draft.attachments.isEmpty,
                            maximumEditorHeight: maximumEditorHeight,
                            controls: controls
                        ) {
                            // 0. Expanded bottom-left `+` menu button.
                            Group {
                                if draft.isExpanded {
                                    insertMenuButton(isStandalone: false)
                                } else {
                                    Color.clear
                                }
                            }

                            // 1. Persistent NativeComposerEditor (`UITextView` never unmounts across morph!).
                            ZStack(alignment: .topLeading) {
                                if draft.text.isEmpty {
                                    Text(placeholder)
                                        .font(.body)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        .allowsHitTesting(false)
                                }
                                NativeComposerEditor(
                                    draft: draft,
                                    controller: editor,
                                    maximumHeight: maximumEditorHeight,
                                    onCommandSend: { onSend("auto") },
                                    onTextChange: { newText, _ in
                                        onDraftTextChanged?(newText)
                                    }
                                )
                            }

                            // 2. Expanded bottom-row middle controls (Model pill, Permission menu, ContextRing).
                            Group {
                                if draft.isExpanded {
                                    expandedMiddleControls
                                } else {
                                    Color.clear
                                }
                            }
                            .clipped()

                            // 3. Trailing Codex pure-circle action cluster.
                            trailingActionCluster
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            editor.focus()
                        }
                    }
                    .glassEffect(
                        .regular.interactive(),
                        in: .rect(
                            cornerRadius: draft.isExpanded
                                ? controls.expandedCornerRadius
                                : controls.collapsedCornerRadius
                        )
                    )
                    .glassEffectID("composer.card", in: glass)
                }
            }
            .padding(
                .horizontal,
                draft.isExpanded ? expandedHorizontalInset : collapsedHorizontalInset
            )
        }
        .padding(.top, topPadding)
        .padding(.bottom, bottomPadding)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: draft.isExpanded)
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: activeSlashCommands.map(\.id))
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: showsDualStreamingActions)
    }

    // MARK: - Compact Native `+` Insert Menu (17pt Harmonious Lucide Glyphs)

    private func insertMenuButton(isStandalone: Bool) -> some View {
        Menu {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onTakePhoto()
                } label: {
                    MenuSymbolLabel("拍照", appSymbol: "camera")
                }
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

            if !commands.filter({ $0.disabled != true }).isEmpty {
                Divider()
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    draft.text = "/"
                    onDraftTextChanged?("/")
                    editor.focus()
                } label: {
                    MenuSymbolLabel("斜杠命令", appSymbol: "command")
                }
            }
        } label: {
            Group {
                if isStandalone {
                    AppSymbol("plus", size: 21)
                        .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.9))
                        .frame(width: controls.diameter, height: controls.diameter)
                } else {
                    AppSymbol("plus", size: 18)
                        .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.9))
                        .frame(width: controls.expandedPlusDiameter, height: controls.expandedPlusDiameter)
                        .background(AppTheme.secondaryFill(colorScheme), in: Circle())
                        .overlay(
                            Circle()
                                .strokeBorder(AppTheme.border(colorScheme).opacity(0.7), lineWidth: 0.5)
                        )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isSending || isUploading)
        .accessibilityLabel("插入附件或命令")
        .accessibilityIdentifier("chat.composer.plus")
    }

    // MARK: - Expanded Bottom-Row Middle Controls (Generous Model Pill + Always-Folded Permission Icon + ContextRing)

    private var expandedMiddleControls: some View {
        GeometryReader { proxy in
            let available = Double(proxy.size.width)
            let hasContextRing = contextFraction != nil && !showsDualStreamingActions
            let contextSlotWidth: Double = hasContextRing ? 34 : 0
            let hasModel = partition.hasModelSheetContent
            let hasMode = partition.mode != nil

            // Permission is always folded to an icon so the Model selector keeps generous
            // near-body typography (`.callout`) and truncates cleanly instead of collapsing early.
            let minReadableModelWidth: Double = 96
            let layout = ComposerChipLayoutSolver.resolve(
                availableWidth: max(0, available - contextSlotWidth - 8),
                hasModel: hasModel,
                modelFullWidth: minReadableModelWidth,
                hasMode: hasMode,
                modeFullWidth: 34,
                iconWidth: 34,
                alwaysCompactMode: true
            )

            HStack(spacing: 6) {
                if hasModel {
                    modelTriggerChip(compact: layout.compactModel)
                        .layoutPriority(1)
                } else if isLoadingSelections && selections.isEmpty {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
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

                if let mode = partition.mode {
                    permissionModeMenu(mode)
                }

                if hasContextRing, let fraction = contextFraction {
                    contextRingMenu(fraction: fraction)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    private func modelTriggerChip(compact: Bool) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenModelSheet()
        } label: {
            Group {
                if compact {
                    AppSymbol("sliders.horizontal", size: 17)
                        .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.9))
                        .frame(width: 34, height: 34)
                        .background(AppTheme.secondaryFill(colorScheme), in: Circle())
                        .overlay(
                            Circle()
                                .strokeBorder(AppTheme.border(colorScheme).opacity(0.7), lineWidth: 0.5)
                        )
                } else if let parts = partition.composerModelParts(agentLabel: agentLabel) {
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
                        AppSymbol("chevron.down", size: 13)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                    .padding(.leading, 13)
                    .padding(.trailing, 10)
                    .frame(height: 34)
                    .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                    .overlay(
                        Capsule()
                            .strokeBorder(AppTheme.border(colorScheme).opacity(0.7), lineWidth: 0.5)
                    )
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isSending)
        .accessibilityLabel(modelAccessibilityLabel)
        .accessibilityIdentifier("chat.composer.model")
    }

    private var modelAccessibilityLabel: String {
        guard let parts = partition.composerModelParts(agentLabel: agentLabel) else { return "模型" }
        if let t = parts.thought { return "模型：\(parts.model)，\(t)" }
        return "模型：\(parts.model)"
    }

    private func permissionModeMenu(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let level = ComposerModeLevel.resolve(value: current)
        let label = ComposerSelectionPartition.displayLabel(for: mode)
        let tintColor: Color = level.isElevatedWarning
            ? Color.orange
            : AppTheme.secondaryText(colorScheme)
        let options = mode.options ?? []

        return Menu {
            Section("\(agentLabel) 可以做什么") {
                ForEach(options, id: \.value) { opt in
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectOption(mode.id, .string(opt.value))
                    } label: {
                        HStack {
                            Text(opt.label)
                            if opt.value == current {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
        } label: {
            AppSymbol(level.symbolName, size: 17)
                .foregroundStyle(tintColor)
                .frame(width: 34, height: 34)
                .background(
                    level.isElevatedWarning ? Color.orange.opacity(0.14) : Color.clear,
                    in: Circle()
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(mode.disabled == true || options.isEmpty || isSending)
        .accessibilityLabel("\(mode.label)：\(label)")
        .accessibilityIdentifier("chat.composer.permission")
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
                .frame(width: 20, height: 20)
                .frame(width: 32, height: 34)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("上下文已用 \(pct)%")
    }

    // MARK: - Codex Pure-Circle Trailing Action Cluster

    private var trailingActionCluster: some View {
        HStack(spacing: 6) {
            if showsDualStreamingActions {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onStop()
                } label: {
                    AppSymbol("stop.fill", size: 12)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .frame(width: controls.actionCircleDiameter, height: controls.actionCircleDiameter)
                        .background(AppTheme.secondaryFill(colorScheme), in: Circle())
                        .overlay(
                            Circle()
                                .strokeBorder(AppTheme.borderStrong(colorScheme), lineWidth: 0.75)
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("停止生成")
                .accessibilityIdentifier("chat.composer.stop")
                .transition(.scale(scale: 0.75).combined(with: .opacity))
            }

            Button {
                if showsSingleStopAction {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onStop()
                } else {
                    onSend("auto")
                }
            } label: {
                Group {
                    if isSending || isUploading {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(AppTheme.primaryControlForeground(colorScheme))
                    } else {
                        AppSymbol(
                            showsSingleStopAction ? "stop.fill" : "arrow.up",
                            size: showsSingleStopAction ? 13 : 17
                        )
                        .contentTransition(.symbolEffect(.replace))
                        .foregroundStyle(
                            primarySendEnabled
                                ? AppTheme.primaryControlForeground(colorScheme)
                                : AppTheme.secondaryText(colorScheme).opacity(0.65)
                        )
                    }
                }
                .frame(width: controls.actionCircleDiameter, height: controls.actionCircleDiameter)
                .background(
                    primarySendEnabled
                        ? AppTheme.primaryControlBackground(colorScheme)
                        : AppTheme.secondaryFill(colorScheme),
                    in: Circle()
                )
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!primarySendEnabled)
            .contextMenu {
                if showsDualStreamingActions {
                    if canQueue {
                        Button {
                            onSend("queue")
                        } label: {
                            MenuSymbolLabel("排队发送", appSymbol: "clock")
                        }
                    }
                    if canSteer {
                        Button {
                            onSend("steer")
                        } label: {
                            MenuSymbolLabel("立即引导发送", appSymbol: "bolt")
                        }
                    }
                }
            }
            .accessibilityLabel(primaryActionAccessibilityLabel)
            .accessibilityIdentifier("chat.composer.send")
        }
    }

    private var primaryActionAccessibilityLabel: String {
        if showsSingleStopAction { return "停止生成" }
        if isStreaming {
            return (sendWhileRunning == .steer && canSteer) ? "立即引导发送" : "排队发送"
        }
        return "发送消息"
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
        if cmd.execution == "action" {
            draft.text = ""
            onDraftTextChanged?("")
            onExecuteSlashCommand(cmd)
        } else {
            let filled = "/\(cmd.name) "
            draft.text = filled
            onDraftTextChanged?(filled)
            editor.focus()
        }
    }
}
