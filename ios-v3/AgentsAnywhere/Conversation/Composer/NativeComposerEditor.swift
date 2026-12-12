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

    /// Programmatically replaces the editor's text without `synchronize()` clobbering it back to stale `UITextView.text`,
    /// places the caret at the end, and optionally focuses after any dismissing `UIMenu` finishes.
    func setText(_ newText: String, focus shouldFocus: Bool = true) {
        draft?.text = newText
        if let textView {
            textView.text = newText
            let end = (newText as NSString).length
            textView.selectedRange = NSRange(location: end, length: 0)
            textView.invalidateIntrinsicContentSize()
        }
        if shouldFocus {
            draft?.isFocused = true
            DispatchQueue.main.async { [weak self] in
                self?.attemptFocusAfterMenuDismiss(remainingRetries: 4)
            }
        } else {
            synchronize()
        }
    }

    private func attemptFocusAfterMenuDismiss(remainingRetries: Int) {
        guard let textView, textView.window != nil else {
            draft?.isFocused = true
            return
        }
        if textView.isFirstResponder || textView.becomeFirstResponder() {
            let end = (textView.text as NSString? ?? "").length
            textView.selectedRange = NSRange(location: end, length: 0)
            synchronize()
            return
        }
        guard remainingRetries > 0 else {
            synchronize()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
            self?.attemptFocusAfterMenuDismiss(remainingRetries: remainingRetries - 1)
        }
    }

    func finishEditing() {
        guard let textView else { return }
        textView.resignFirstResponder()
        synchronize()
    }

    /// Check native marked text before ending editing. `unmarkText()` only removes
    /// the mark; it cannot select the user's intended Chinese/Japanese IME candidate.
    func committedTextForSend() async -> String? {
        guard let textView else { return draft?.isComposing == false ? draft?.text : nil }
        guard textView.markedTextRange == nil else {
            synchronize()
            return nil
        }
        let originalDraft = draft
        textView.resignFirstResponder()
        await Task.yield()
        guard !Task.isCancelled, draft === originalDraft, textView.markedTextRange == nil else { return nil }
        synchronize()
        return textView.text ?? ""
    }

    func synchronize() {
        guard let textView, let draft, draft.isValid else { return }
        let currentText = textView.text ?? ""
        if draft.text != currentText { draft.text = currentText }
        let nextComposing = textView.markedTextRange != nil
        if draft.isComposing != nextComposing { draft.isComposing = nextComposing }
        let nextFocused = textView.isFirstResponder
        if draft.isFocused != nextFocused {
            draft.isFocused = nextFocused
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

    private var lastMeasuredText: String?
    private var lastMeasuredWidth: CGFloat = -1
    private var lastMeasuredHeight: CGFloat = -1
    private var lastMeasuredPointSize: CGFloat = -1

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

    func cachedMeasuredHeight(forWidth width: CGFloat) -> CGFloat {
        let currentText = text ?? ""
        let pointSize = font?.pointSize ?? 17
        if markedTextRange == nil,
           lastMeasuredText == currentText,
           lastMeasuredPointSize == pointSize,
           abs(lastMeasuredWidth - width) < 0.5,
           lastMeasuredHeight > 0 {
            return lastMeasuredHeight
        }
        let measured = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        if markedTextRange == nil {
            lastMeasuredText = currentText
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
    let text: String
    let isFocused: Bool
    let controller: ComposerEditorController
    let maximumHeight: CGFloat
    let onCommandSend: () -> Void
    var onTextChange: ((String, Bool) -> Void)? = nil

    init(
        draft: ComposerDraft,
        controller: ComposerEditorController,
        maximumHeight: CGFloat,
        onCommandSend: @escaping () -> Void,
        onTextChange: ((String, Bool) -> Void)? = nil
    ) {
        self.draft = draft
        self.text = draft.text
        self.isFocused = draft.isFocused
        self.controller = controller
        self.maximumHeight = maximumHeight
        self.onCommandSend = onCommandSend
        self.onTextChange = onTextChange
    }

    func makeUIView(context: Context) -> ComposerTextView {
        let view = ComposerTextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = .label
        view.tintColor = .label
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
        view.accessibilityHint = "回车换行，Command 加回车发送。"
        view.accessibilityIdentifier = "chat.composer.editor"
        controller.textView = view
        controller.draft = draft
        return view
    }

    func updateUIView(_ view: ComposerTextView, context: Context) {
        context.coordinator.parent = self
        controller.textView = view
        controller.draft = draft
        view.commandSend = onCommandSend
        if view.markedTextRange == nil, view.text != text {
            let selection = view.selectedRange
            view.text = text
            let end = (text as NSString).length
            view.selectedRange = NSRange(location: min(selection.location, end), length: 0)
            view.invalidateIntrinsicContentSize()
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
        if (uiView.text ?? "").isEmpty && uiView.markedTextRange == nil {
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

        func textViewDidChange(_ textView: UITextView) {
            parent.controller.synchronize()
            textView.invalidateIntrinsicContentSize()
            parent.onTextChange?(parent.draft.text, parent.draft.isComposing)
        }
        func textViewDidChangeSelection(_ textView: UITextView) {
            parent.controller.synchronize()
        }
        func textViewDidBeginEditing(_ textView: UITextView) {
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
