import AAClientCore
import Observation
import SwiftUI
import UIKit

/// Keep this controller and the underlying `UITextView` alive while the Liquid Glass
/// container changes layout. Never derive submission from SwiftUI `.onSubmit`.
@MainActor
@Observable
final class ComposerEditorController {
    @ObservationIgnored weak var textView: ComposerTextView?
    @ObservationIgnored weak var draft: ComposerDraft?
    @ObservationIgnored private var activeAtTriggerRange: NSRange?
    @ObservationIgnored private var savedInsertionRange: NSRange?
    @ObservationIgnored var lastSyncedExternalRevision: UInt64 = .max
    @ObservationIgnored weak var lastSyncedDraft: ComposerDraft?
    @ObservationIgnored private var lastObservedTextLength: Int = -1

    func focus() {
        if let textView, textView.window != nil {
            if !textView.isFirstResponder {
                _ = textView.becomeFirstResponder()
            }
            synchronize()
        } else {
            draft?.isFocused = true
        }
    }

    /// Programmatically replaces the editor's plain text without `synchronize()` clobbering it back to stale `UITextView`,
    /// places the caret at the end, and optionally focuses after any dismissing `UIMenu` finishes.
    func setText(_ newText: String, focus shouldFocus: Bool = true) {
        let nextSegments: [ComposerSegment] = newText.isEmpty ? [] : [.text(newText)]
        setSegments(nextSegments, focus: shouldFocus)
    }

    /// Programmatically replaces the editor's structured segments (text + inline mention pills).
    func setSegments(_ newSegments: [ComposerSegment], focus shouldFocus: Bool = true) {
        let normalized = ComposerMentions.normalizeSegments(newSegments)
        draft?.setSegments(normalized)
        draft?.activeAtTrigger = nil
        activeAtTriggerRange = nil
        savedInsertionRange = nil

        if let textView {
            let font = textView.font ?? .preferredFont(forTextStyle: .body)
            let attr = MentionAttributedStringCodec.buildAttributedString(
                from: normalized,
                font: font,
                traitCollection: textView.traitCollection
            )
            textView.attributedText = attr
            textView.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
            let end = attr.length
            textView.selectedRange = NSRange(location: end, length: 0)
            textView.invalidateHeightCache()
            textView.invalidateIntrinsicContentSize()
            lastObservedTextLength = end
            if let draft {
                lastSyncedDraft = draft
                lastSyncedExternalRevision = draft.externalSyncRevision
            }
        }

        if shouldFocus {
            draft?.isFocused = true
            DispatchQueue.main.async { [weak self] in
                self?.attemptFocusAfterMenuDismiss(remainingRetries: 4, moveCaretToEnd: true)
            }
        } else {
            synchronize()
        }
    }

    /// Inserts `@` at the current caret (or end) to trigger the mention picker from the `+` menu.
    /// Automatically prepends a space when directly after an ASCII email local character so `detectAtTrigger` fires cleanly.
    func insertAtTrigger() {
        guard let draft, draft.isValid else { return }

        if let textView {
            // If an `@` trigger is already active right before the caret, keep it open and focus.
            if textView.markedTextRange == nil,
               let existing = MentionAttributedStringCodec.detectActiveTrigger(
                in: textView.attributedText,
                selectedRange: textView.selectedRange
               ) {
                activeAtTriggerRange = existing.documentRange
                if draft.activeAtTrigger != existing.match {
                    draft.activeAtTrigger = existing.match
                }
                draft.isFocused = true
                DispatchQueue.main.async { [weak self] in
                    self?.attemptFocusAfterMenuDismiss(remainingRetries: 4, moveCaretToEnd: false)
                }
                return
            }

            let font = textView.font ?? .preferredFont(forTextStyle: .body)
            let attrs = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
            let mutable = NSMutableAttributedString(attributedString: textView.attributedText)
            let rawRange = textView.selectedRange
            let clampedLocation = max(0, min(rawRange.location, mutable.length))
            let clampedLength = max(0, min(rawRange.length, mutable.length - clampedLocation))
            let targetRange = NSRange(location: clampedLocation, length: clampedLength)

            var prefix = ""
            if clampedLocation > 0 {
                let prevIdx = clampedLocation - 1
                let hasAttachment = mutable.attribute(.attachment, at: prevIdx, effectiveRange: nil) != nil
                if !hasAttachment {
                    let prevUnit = (mutable.string as NSString).character(at: prevIdx)
                    if ComposerMentions.isASCIIEmailLocalUnit(prevUnit) {
                        prefix = " "
                    }
                }
            }

            let insertion = NSAttributedString(string: "\(prefix)@", attributes: attrs)
            mutable.replaceCharacters(in: targetRange, with: insertion)
            let newCaret = clampedLocation + insertion.length

            textView.attributedText = mutable
            textView.typingAttributes = attrs
            textView.selectedRange = NSRange(location: newCaret, length: 0)
            textView.invalidateHeightCache()
            textView.invalidateIntrinsicContentSize()
            synchronize()

            draft.isFocused = true
            DispatchQueue.main.async { [weak self] in
                self?.attemptFocusAfterMenuDismiss(remainingRetries: 4, moveCaretToEnd: false)
            }
            return
        }

        // Fallback if textView isn't mounted yet.
        var next = draft.segments
        if case .text(let last) = next.last,
           let lastUnit = last.utf16.last,
           ComposerMentions.isASCIIEmailLocalUnit(lastUnit) {
            next.append(.text(" @"))
        } else {
            next.append(.text("@"))
        }
        setSegments(next, focus: true)
    }

    /// Snapshots the active `@` trigger (or current caret) before focus leaves for a modal sheet such as file browsing.
    func saveInsertionSnapshot() {
        guard let textView else {
            savedInsertionRange = activeAtTriggerRange
            return
        }
        if let active = activeAtTriggerRange, active.location + active.length <= textView.attributedText.length {
            savedInsertionRange = active
            return
        }
        if textView.markedTextRange == nil,
           let detected = MentionAttributedStringCodec.detectActiveTrigger(
            in: textView.attributedText,
            selectedRange: textView.selectedRange
           ) {
            savedInsertionRange = detected.documentRange
            return
        }
        savedInsertionRange = textView.selectedRange
    }

    /// Replaces the active `@query` trigger (or saved snapshot / current selection / end) with an atomic mention pill
    /// and a trailing space when needed, keeping the keyboard active for continuous typing.
    func replaceActiveTrigger(with mention: ComposerMention) {
        guard let draft, draft.isValid else { return }

        guard let textView else {
            var next = draft.segments
            next.append(.mention(mention))
            next.append(.text(" "))
            setSegments(next, focus: true)
            return
        }

        let font = textView.font ?? .preferredFont(forTextStyle: .body)
        let attrs = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
        let mutable = NSMutableAttributedString(attributedString: textView.attributedText)
        let docLen = mutable.length

        // Resolve replacement range in priority order: live trigger -> saved snapshot -> current selection -> end.
        let targetRange: NSRange = {
            if let live = activeAtTriggerRange, live.location >= 0, live.location + live.length <= docLen {
                return live
            }
            if let saved = savedInsertionRange, saved.location >= 0, saved.location + saved.length <= docLen {
                return saved
            }
            let sel = textView.selectedRange
            if sel.location >= 0, sel.location + sel.length <= docLen {
                return sel
            }
            return NSRange(location: docLen, length: 0)
        }()

        // Determine whether the character immediately following `targetRange` is already whitespace.
        let afterIndex = targetRange.location + targetRange.length
        var nextIsWhitespace = false
        if afterIndex < docLen {
            let hasAttachment = mutable.attribute(.attachment, at: afterIndex, effectiveRange: nil) != nil
            if !hasAttachment {
                let nextUnit = (mutable.string as NSString).character(at: afterIndex)
                if let scalar = UnicodeScalar(nextUnit), CharacterSet.whitespacesAndNewlines.contains(scalar) {
                    nextIsWhitespace = true
                }
            }
        }

        let attachment = MentionPillAttachment(
            mention: mention,
            font: font,
            traitCollection: textView.traitCollection
        )
        let replacement = NSMutableAttributedString(attachment: attachment)
        replacement.addAttributes(attrs, range: NSRange(location: 0, length: replacement.length))
        if !nextIsWhitespace {
            replacement.append(NSAttributedString(string: " ", attributes: attrs))
        }

        mutable.replaceCharacters(in: targetRange, with: replacement)
        let newCaret = targetRange.location + replacement.length

        activeAtTriggerRange = nil
        savedInsertionRange = nil
        draft.activeAtTrigger = nil

        textView.attributedText = mutable
        textView.typingAttributes = attrs
        textView.selectedRange = NSRange(location: newCaret, length: 0)
        textView.invalidateHeightCache()
        textView.invalidateIntrinsicContentSize()
        synchronize(skipTriggerDetection: true)

        draft.isFocused = true
        if textView.window != nil && !textView.isFirstResponder {
            _ = textView.becomeFirstResponder()
        }
    }

    private func attemptFocusAfterMenuDismiss(remainingRetries: Int, moveCaretToEnd: Bool) {
        guard let textView, textView.window != nil else {
            draft?.isFocused = true
            return
        }
        if textView.isFirstResponder || textView.becomeFirstResponder() {
            if moveCaretToEnd {
                let end = textView.attributedText.length
                textView.selectedRange = NSRange(location: end, length: 0)
            }
            synchronize()
            return
        }
        guard remainingRetries > 0 else {
            synchronize()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
            self?.attemptFocusAfterMenuDismiss(remainingRetries: remainingRetries - 1, moveCaretToEnd: moveCaretToEnd)
        }
    }

    func finishEditing() {
        guard let textView else { return }
        textView.resignFirstResponder()
        synchronize()
    }

    /// Synchronously clears the underlying `UITextView` right alongside `draft.clear()` so the composer
    /// collapses straight into its 1-row resting pill on frame 0 without a 1-frame flash of old text.
    func clearEditorTextImmediately() {
        guard let textView else { return }
        let font = textView.font ?? .preferredFont(forTextStyle: .body)
        textView.attributedText = NSAttributedString()
        textView.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
        textView.selectedRange = NSRange(location: 0, length: 0)
        textView.invalidateHeightCache()
        textView.invalidateIntrinsicContentSize()
        lastObservedTextLength = 0
        if let draft {
            lastSyncedDraft = draft
            lastSyncedExternalRevision = draft.externalSyncRevision
        }
    }

    /// Check native marked text before ending editing. `unmarkText()` only removes
    /// the mark; it cannot select the user's intended Chinese/Japanese IME candidate.
    func committedSegmentsForSend() async -> [ComposerSegment]? {
        guard let textView else {
            return draft?.isComposing == false ? (draft?.segments ?? []) : nil
        }
        guard textView.markedTextRange == nil else {
            synchronize()
            return nil
        }
        let originalDraft = draft
        textView.resignFirstResponder()
        await Task.yield()
        guard !Task.isCancelled, draft === originalDraft, textView.markedTextRange == nil else { return nil }
        synchronize()
        return MentionAttributedStringCodec.extractSegments(from: textView.attributedText)
    }

    func synchronize(skipTriggerDetection: Bool = false) {
        guard let textView, let draft, draft.isValid else { return }
        let extracted = MentionAttributedStringCodec.extractSegments(from: textView.attributedText)
        draft.setSegments(extracted)
        lastObservedTextLength = textView.attributedText.length
        lastSyncedDraft = draft
        lastSyncedExternalRevision = draft.externalSyncRevision

        let nextComposing = textView.markedTextRange != nil
        if draft.isComposing != nextComposing { draft.isComposing = nextComposing }

        updateActiveTrigger(in: textView, draft: draft, skipTriggerDetection: skipTriggerDetection, isComposing: nextComposing)

        let nextFocused = textView.isFirstResponder
        if draft.isFocused != nextFocused {
            draft.isFocused = nextFocused
        }
    }

    /// Lightweight caret-move sync: skips full segment extraction when text length is unchanged
    /// and skips trigger detection while IME marked text is active.
    func synchronizeSelection() {
        guard let textView, let draft, draft.isValid else { return }
        let nextComposing = textView.markedTextRange != nil
        if draft.isComposing != nextComposing { draft.isComposing = nextComposing }
        if nextComposing { return }

        if textView.attributedText.length != lastObservedTextLength {
            synchronize()
            return
        }
        updateActiveTrigger(in: textView, draft: draft, skipTriggerDetection: false, isComposing: false)
    }

    private func updateActiveTrigger(
        in textView: ComposerTextView,
        draft: ComposerDraft,
        skipTriggerDetection: Bool,
        isComposing: Bool
    ) {
        if skipTriggerDetection || isComposing {
            if skipTriggerDetection {
                activeAtTriggerRange = nil
                if draft.activeAtTrigger != nil { draft.activeAtTrigger = nil }
            }
            return
        }
        if let detected = MentionAttributedStringCodec.detectActiveTrigger(
            in: textView.attributedText,
            selectedRange: textView.selectedRange
        ) {
            activeAtTriggerRange = detected.documentRange
            if draft.activeAtTrigger != detected.match {
                draft.activeAtTrigger = detected.match
            }
        } else {
            activeAtTriggerRange = nil
            if draft.activeAtTrigger != nil {
                draft.activeAtTrigger = nil
            }
        }
    }
}

final class ComposerTextView: UITextView {
    var commandSend: (() -> Void)?

    private static var lastSingleLinePointSize: CGFloat = -1
    private static var lastSingleLineCategory: UIContentSizeCategory?
    private static var lastSingleLineInsetTop: CGFloat = -1
    private static var lastSingleLineInsetBottom: CGFloat = -1
    private static var lastSingleLinePadding: CGFloat = -1
    private static var lastSingleLineHeight: CGFloat = 24
    private static var cachedSingleLineHeightByFontKey: [String: CGFloat] = [:]

    private var lastMeasuredSignature: String?
    private var lastMeasuredWidth: CGFloat = -1
    private var lastMeasuredHeight: CGFloat = -1
    private var lastMeasuredPointSize: CGFloat = -1

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        registerTraitObservers()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerTraitObservers()
    }

    private func registerTraitObservers() {
        registerForTraitChanges(
            [UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]
        ) { (self: ComposerTextView, _) in
            self.refreshMentionAttachments()
        }
    }

    func invalidateHeightCache() {
        lastMeasuredSignature = nil
        lastMeasuredHeight = -1
    }

    /// Re-renders inline `MentionPillAttachment` bitmaps when Dark/Light mode or Dynamic Type changes.
    func refreshMentionAttachments() {
        let len = textStorage.length
        guard len > 0 else { return }
        let activeFont = font ?? .preferredFont(forTextStyle: .body)
        var changed = false
        textStorage.beginEditing()
        textStorage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: len), options: []) { value, range, _ in
            if let pill = value as? MentionPillAttachment {
                pill.refresh(font: activeFont, traitCollection: traitCollection)
                textStorage.edited(.editedAttributes, range: range, changeInLength: 0)
                changed = true
            }
        }
        textStorage.endEditing()
        typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: activeFont)
        if changed {
            invalidateHeightCache()
            setNeedsLayout()
            invalidateIntrinsicContentSize()
        }
    }

    /// Exact single-line height measured by TextKit 2 on a mixed Latin + CJK probe (`"Hg中"`)
    /// at the active Dynamic Type `.body` size. Guarantees zero height jump in the expanded
    /// composer between empty state (placeholder), 1 line of English, 1 line of Chinese, and IME input.
    static func singleLineBaselineHeight(
        for font: UIFont = .preferredFont(forTextStyle: .body),
        contentSizeCategory: UIContentSizeCategory? = nil,
        textContainerInset: UIEdgeInsets = .zero,
        lineFragmentPadding: CGFloat = 0
    ) -> CGFloat {
        if lastSingleLinePointSize == font.pointSize,
           lastSingleLineCategory == contentSizeCategory,
           lastSingleLineInsetTop == textContainerInset.top,
           lastSingleLineInsetBottom == textContainerInset.bottom,
           lastSingleLinePadding == lineFragmentPadding {
            return lastSingleLineHeight
        }
        let catKey = contentSizeCategory?.rawValue ?? "default"
        let key = "\(font.fontName)|\(font.pointSize)|\(catKey)|\(textContainerInset.top)|\(textContainerInset.bottom)|\(lineFragmentPadding)"
        if let cached = cachedSingleLineHeightByFontKey[key] {
            lastSingleLinePointSize = font.pointSize
            lastSingleLineCategory = contentSizeCategory
            lastSingleLineInsetTop = textContainerInset.top
            lastSingleLineInsetBottom = textContainerInset.bottom
            lastSingleLinePadding = lineFragmentPadding
            lastSingleLineHeight = cached
            return cached
        }
        let probe = UITextView()
        probe.font = font
        probe.textContainerInset = textContainerInset
        probe.textContainer.lineFragmentPadding = lineFragmentPadding
        probe.contentInset = .zero
        probe.isScrollEnabled = false
        probe.text = "Hg中"
        let measuredProbe = probe.sizeThatFits(CGSize(width: 1000, height: CGFloat.greatestFiniteMagnitude)).height
        var fallback = font.lineHeight
        if let cjk = UIFont(name: "PingFangSC-Regular", size: font.pointSize) {
            fallback = max(fallback, cjk.lineHeight)
        }
        let result = ceil(max(measuredProbe, fallback))
        cachedSingleLineHeightByFontKey[key] = result
        lastSingleLinePointSize = font.pointSize
        lastSingleLineCategory = contentSizeCategory
        lastSingleLineInsetTop = textContainerInset.top
        lastSingleLineInsetBottom = textContainerInset.bottom
        lastSingleLinePadding = lineFragmentPadding
        lastSingleLineHeight = result
        return result
    }

    private func contentSignature() -> String {
        let attr = attributedText ?? NSAttributedString()
        var pillSig = ""
        attr.enumerateAttribute(.attachment, in: NSRange(location: 0, length: attr.length), options: []) { value, range, _ in
            if let pill = value as? MentionPillAttachment {
                pillSig += "|\(range.location):\(pill.mention.key):\(Int(pill.bounds.width))"
            }
        }
        return "\(attr.string)\u{0}\(pillSig)"
    }

    func cachedMeasuredHeight(forWidth width: CGFloat) -> CGFloat {
        let sig = contentSignature()
        let pointSize = font?.pointSize ?? 17
        if markedTextRange == nil,
           lastMeasuredSignature == sig,
           lastMeasuredPointSize == pointSize,
           abs(lastMeasuredWidth - width) < 0.5,
           lastMeasuredHeight > 0 {
            return lastMeasuredHeight
        }
        let measured = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        if markedTextRange == nil {
            lastMeasuredSignature = sig
            lastMeasuredPointSize = pointSize
            lastMeasuredWidth = width
            lastMeasuredHeight = measured
        }
        return measured
    }

    var singleLineBaselineHeight: CGFloat {
        Self.singleLineBaselineHeight(
            for: font ?? .preferredFont(forTextStyle: .body),
            contentSizeCategory: traitCollection.preferredContentSizeCategory,
            textContainerInset: textContainerInset,
            lineFragmentPadding: textContainer.lineFragmentPadding
        )
    }

    override var keyCommands: [UIKeyCommand]? {
        let send = UIKeyCommand(
            title: "发送",
            action: #selector(sendWithCommandReturn),
            input: "\r",
            modifierFlags: .command
        )
        send.wantsPriorityOverSystemBehavior = true
        return (super.keyCommands ?? []) + [send]
    }

    @objc private func sendWithCommandReturn() {
        guard markedTextRange == nil else { return }
        commandSend?()
    }
}

struct NativeComposerEditor: UIViewRepresentable {
    @Bindable var draft: ComposerDraft
    let segments: [ComposerSegment]
    let isFocused: Bool
    let controller: ComposerEditorController
    let maximumHeight: CGFloat
    let onCommandSend: () -> Void
    var onDraftChange: (() -> Void)? = nil

    init(
        draft: ComposerDraft,
        controller: ComposerEditorController,
        maximumHeight: CGFloat,
        onCommandSend: @escaping () -> Void,
        onDraftChange: (() -> Void)? = nil
    ) {
        self.draft = draft
        self.segments = draft.segments
        self.isFocused = draft.isFocused
        self.controller = controller
        self.maximumHeight = maximumHeight
        self.onCommandSend = onCommandSend
        self.onDraftChange = onDraftChange
    }

    func makeUIView(context: Context) -> ComposerTextView {
        let view = ComposerTextView()
        let font = UIFont.preferredFont(forTextStyle: .body)
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.font = font
        view.adjustsFontForContentSizeCategory = true
        view.textColor = .label
        view.tintColor = .label
        view.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
        view.returnKeyType = .default
        view.enablesReturnKeyAutomatically = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.contentInset = .zero
        view.isScrollEnabled = false
        view.showsVerticalScrollIndicator = true
        view.keyboardDismissMode = .none
        view.scrollsToTop = false
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityLabel = "消息"
        view.accessibilityHint = "回车换行，Command 加回车发送。输入 @ 可引用对话、项目、Agent、设备或文件。"
        view.accessibilityIdentifier = "chat.composer.editor"
        controller.textView = view
        controller.draft = draft
        if !segments.isEmpty {
            let attr = MentionAttributedStringCodec.buildAttributedString(
                from: segments,
                font: font,
                traitCollection: view.traitCollection
            )
            view.attributedText = attr
            view.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
        }
        controller.lastSyncedDraft = draft
        controller.lastSyncedExternalRevision = draft.externalSyncRevision
        return view
    }

    func updateUIView(_ view: ComposerTextView, context: Context) {
        context.coordinator.parent = self
        controller.textView = view
        controller.draft = draft
        view.commandSend = onCommandSend
        let needsExternalSync = (controller.lastSyncedDraft !== draft)
            || (controller.lastSyncedExternalRevision != draft.externalSyncRevision)
        if view.markedTextRange == nil, needsExternalSync {
            controller.lastSyncedDraft = draft
            controller.lastSyncedExternalRevision = draft.externalSyncRevision
            let current = MentionAttributedStringCodec.extractSegments(from: view.attributedText)
            if !ComposerMentions.segmentsEqual(current, segments) {
                let selection = view.selectedRange
                let font = view.font ?? .preferredFont(forTextStyle: .body)
                let attr = MentionAttributedStringCodec.buildAttributedString(
                    from: segments,
                    font: font,
                    traitCollection: view.traitCollection
                )
                view.attributedText = attr
                view.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
                let end = attr.length
                view.selectedRange = NSRange(location: min(selection.location, end), length: 0)
                view.invalidateHeightCache()
                view.invalidateIntrinsicContentSize()
            }
        }
        if isFocused, !view.isFirstResponder, view.window != nil {
            _ = view.becomeFirstResponder()
        } else if !isFocused, view.isFirstResponder {
            _ = view.resignFirstResponder()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ComposerTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let minimum = uiView.singleLineBaselineHeight
        // Fast path during collapsed ↔ expanded morph when empty: avoid TextKit 2 layout every frame.
        if (uiView.attributedText?.length ?? 0) == 0 && uiView.markedTextRange == nil {
            if uiView.isScrollEnabled { uiView.isScrollEnabled = false }
            return CGSize(width: width, height: minimum)
        }
        let measured = uiView.cachedMeasuredHeight(forWidth: width)
        let height = min(maximumHeight, max(minimum, ceil(measured)))
        let shouldScroll = measured > maximumHeight + 1
        if uiView.isScrollEnabled != shouldScroll { uiView.isScrollEnabled = shouldScroll }
        return CGSize(width: width, height: height)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: NativeComposerEditor
        init(_ parent: NativeComposerEditor) { self.parent = parent }

        private func resetTypingAttributesIfSafe(_ textView: UITextView) {
            guard textView.markedTextRange == nil else { return }
            let font = textView.font ?? .preferredFont(forTextStyle: .body)
            textView.typingAttributes = MentionAttributedStringCodec.defaultTypingAttributes(font: font)
        }

        func textViewDidChange(_ textView: UITextView) {
            resetTypingAttributesIfSafe(textView)
            parent.controller.synchronize()
            (textView as? ComposerTextView)?.invalidateHeightCache()
            textView.invalidateIntrinsicContentSize()
            parent.onDraftChange?()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            resetTypingAttributesIfSafe(textView)
            parent.controller.synchronizeSelection()
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            resetTypingAttributesIfSafe(textView)
            parent.controller.synchronize()
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            parent.controller.synchronize()
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            true
        }
    }
}
