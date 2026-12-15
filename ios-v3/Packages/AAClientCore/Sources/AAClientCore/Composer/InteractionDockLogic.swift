// Pure, headless-testable interaction partitioning, tool-context extraction, and multi-step form state
// for iOS v3's Liquid Glass `InteractionDock`. Mirrors Web v3 `approval-dock.tsx` & `lib/aap/interactions.ts`
// semantics while structuring actions for mobile Plan A thumb-arc ergonomics.

import Foundation
import MeshCall

// MARK: - Permission Action Semantics (1:1 with `web-v3/lib/aap/interactions.ts`)

public enum InteractionPermissionInference {
    public static func inferKind(id: String, tone: String?) -> String {
        let lower = id.lowercased()
        let isAlways = lower.contains("always")
        let isAllow = lower.contains("allow") || lower.contains("approve")
        let isDecline = lower.contains("deny") || lower.contains("decline") || lower.contains("reject") || lower.contains("cancel")

        if isAlways && isAllow { return "allow_always" }
        if isAlways && isDecline { return "reject_always" }
        if tone == "danger" || isDecline { return "reject_once" }
        return "allow_once"
    }

    public static func isDecline(id: String, tone: String?) -> Bool {
        inferKind(id: id, tone: tone).hasPrefix("reject")
    }
}

// MARK: - Text Input Wire Payload (AAP v0.1 `spec/v0.1/protocol.md`)

public enum InteractionTextInputPayload {
    /// Encodes a `text_input` answer per AAP v0.1 (`spec/v0.1/protocol.md`):
    /// a bare JSON string rather than `{ "text": "..." }`, ensuring compatibility with
    /// legacy adapters (`aap-adapter-claude`, `aap-adapter-pi`) as well as newer adapters.
    public static func encode(_ raw: String) -> JSONValue? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return .string(trimmed)
    }
}

// MARK: - Adapter Action Label Localization

public enum InteractionActionLocalizer {
    private static let exactChineseLabels: [String: String] = [
        "allow": "允许",
        "allow once": "允许本次",
        "allow this turn": "本轮允许",
        "allow for this session": "本次会话始终允许",
        "always allow": "始终允许",
        "deny": "拒绝",
        "decline": "拒绝",
        "reject": "拒绝",
        "reject once": "拒绝",
        "always reject": "始终拒绝",
        "always deny": "始终拒绝",
        "cancel": "取消",
        "skip": "跳过",
        "continue": "继续",
        "approve": "批准",
        "approve, auto-accept edits": "批准并自动应用修改",
        "approve, ask before edits": "批准（修改前仍询问）",
        "deny with feedback": "拒绝并说明原因",
        "keep planning": "继续完善计划",
        "send": "发送",
        "submit": "提交",
    ]

    private static let exactChinesePlaceholders: [String: String] = [
        "what should change?": "希望怎么调整计划？",
        "optional focus instructions...": "补充说明（选填）…",
        "optional focus instructions…": "补充说明（选填）…",
    ]

    public static func localizedLabel(_ raw: String, preferChinese: Bool = true) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard preferChinese, !trimmed.isEmpty else { return raw }
        let lower = trimmed.lowercased()
        if let mapped = exactChineseLabels[lower] {
            return mapped
        }
        if lower.hasPrefix("always allow in "), trimmed.count > "Always allow in ".count {
            let scope = trimmed.dropFirst("Always allow in ".count).trimmingCharacters(in: .whitespaces)
            if !scope.isEmpty {
                return "始终允许在 \(scope) 内执行"
            }
        }
        if lower.hasPrefix("always allow "), trimmed.count > "Always allow ".count {
            let rule = trimmed.dropFirst("Always allow ".count).trimmingCharacters(in: .whitespaces)
            if !rule.isEmpty {
                return "始终允许 \(rule)"
            }
        }
        if lower.hasPrefix("allow and switch to "), trimmed.count > "Allow and switch to ".count {
            let mode = trimmed.dropFirst("Allow and switch to ".count).trimmingCharacters(in: .whitespaces)
            if !mode.isEmpty {
                return "允许并切换到 \(mode)"
            }
        }
        return raw
    }

    public static func localizedPlaceholder(
        _ placeholder: String?,
        fallbackLabel: String,
        preferChinese: Bool = true
    ) -> String {
        let raw = (placeholder?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? placeholder!
            : fallbackLabel
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard preferChinese, !trimmed.isEmpty else { return raw }
        let lower = trimmed.lowercased()
        if let mapped = exactChinesePlaceholders[lower] {
            return mapped
        }
        if lower.hasPrefix("tell "), lower.hasSuffix(" what to do instead") {
            let start = trimmed.index(trimmed.startIndex, offsetBy: "Tell ".count)
            let end = trimmed.index(trimmed.endIndex, offsetBy: -" what to do instead".count)
            if start < end {
                let agent = trimmed[start..<end].trimmingCharacters(in: .whitespaces)
                if !agent.isEmpty {
                    return "告诉 \(agent) 怎么调整…"
                }
            }
            return "告诉 Agent 怎么调整…"
        }
        return localizedLabel(raw, preferChinese: preferChinese)
    }

    public static func localizedSubmitLabel(
        _ submitLabel: String?,
        fallback: String,
        preferChinese: Bool = true
    ) -> String {
        guard let raw = submitLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return fallback
        }
        return localizedLabel(raw, preferChinese: preferChinese)
    }
}

// MARK: - Plan A Mobile Thumb-Arc Partition

public struct InteractionPlanAPartition: Sendable, Equatable {
    public let formAction: AAPInteractionAction?
    public let formSecondaryButtons: [AAPInteractionAction]
    public let openURLActions: [AAPInteractionAction]
    public let textInputActions: [AAPInteractionAction]
    /// Upper soft translucent secondary buttons (e.g. `allow_always`, `reject_always`, extra actions).
    public let secondaryButtons: [AAPInteractionAction]
    /// Bottom-left thumb button (decline / cancel / secondary option when 2 buttons exist).
    public let bottomLeadingButton: AAPInteractionAction?
    /// Bottom-right primary affirmative CTA under the thumb.
    public let bottomTrailingPrimary: AAPInteractionAction?

    public static func partition(_ actions: [AAPInteractionAction]) -> InteractionPlanAPartition {
        if let form = actions.first(where: { $0.kind == "form" }) {
            let sideButtons = actions.filter { $0.kind == "button" }
            return InteractionPlanAPartition(
                formAction: form,
                formSecondaryButtons: sideButtons,
                openURLActions: [],
                textInputActions: [],
                secondaryButtons: [],
                bottomLeadingButton: nil,
                bottomTrailingPrimary: nil
            )
        }

        let openURLs = actions.filter { $0.kind == "open_url" }
        let textInputs = actions.filter { $0.kind == "text_input" }
        let buttons = actions.filter { $0.kind == "button" }

        // If `open_url` is present, buttons sit cleanly below the primary open-URL button.
        if !openURLs.isEmpty {
            let decline = buttons.first { InteractionPermissionInference.isDecline(id: $0.id, tone: $0.tone) }
            let others = buttons.filter { $0.id != decline?.id }
            return InteractionPlanAPartition(
                formAction: nil,
                formSecondaryButtons: [],
                openURLActions: openURLs,
                textInputActions: textInputs,
                secondaryButtons: others,
                bottomLeadingButton: decline,
                bottomTrailingPrimary: nil
            )
        }

        guard !buttons.isEmpty else {
            return InteractionPlanAPartition(
                formAction: nil,
                formSecondaryButtons: [],
                openURLActions: [],
                textInputActions: textInputs,
                secondaryButtons: [],
                bottomLeadingButton: nil,
                bottomTrailingPrimary: nil
            )
        }

        // Identify primary affirmative (accent/primary/success first, else non-always allow, else first non-decline).
        let primaryAffirmative: AAPInteractionAction? =
            buttons.first(where: { $0.tone == "accent" || $0.tone == "primary" || $0.tone == "success" })
            ?? buttons.first(where: { InteractionPermissionInference.inferKind(id: $0.id, tone: $0.tone) == "allow_once" })
            ?? buttons.first(where: { !InteractionPermissionInference.isDecline(id: $0.id, tone: $0.tone) })

        // Identify primary decline (reject_once / danger / cancel).
        let primaryDecline: AAPInteractionAction? =
            buttons.first(where: {
                $0.id != primaryAffirmative?.id
                    && InteractionPermissionInference.inferKind(id: $0.id, tone: $0.tone) == "reject_once"
            })
            ?? buttons.first(where: {
                $0.id != primaryAffirmative?.id
                    && InteractionPermissionInference.isDecline(id: $0.id, tone: $0.tone)
            })

        var bottomLeading = primaryDecline
        var bottomTrailing = primaryAffirmative

        // If there are exactly 2 buttons and neither matched decline (or only declines exist), still pair them side-by-side.
        if buttons.count == 2 {
            if bottomTrailing == nil {
                bottomTrailing = buttons[0]
                bottomLeading = buttons[1]
            } else if bottomLeading == nil {
                bottomLeading = buttons.first(where: { $0.id != bottomTrailing?.id })
            }
        } else if buttons.count == 1 {
            if bottomTrailing == nil && bottomLeading != nil {
                // Single button still takes full prominent slot cleanly.
                bottomTrailing = bottomLeading
                bottomLeading = nil
            }
        }

        let pinnedIDs = Set([bottomLeading?.id, bottomTrailing?.id].compactMap { $0 })
        let secondary = buttons.filter { !pinnedIDs.contains($0.id) }

        return InteractionPlanAPartition(
            formAction: nil,
            formSecondaryButtons: [],
            openURLActions: [],
            textInputActions: textInputs,
            secondaryButtons: secondary,
            bottomLeadingButton: bottomLeading,
            bottomTrailingPrimary: bottomTrailing
        )
    }
}

// MARK: - Tool Context Extractor (from Raw AAP v0.1 Snapshot / Live Events)

public struct InteractionToolContext: Sendable, Equatable {
    public static let empty = InteractionToolContext()

    public let toolKind: String
    public let toolTitle: String?
    public let command: String?
    public let cwd: String?
    public let argumentsPreview: String?

    public init(
        toolKind: String = "other",
        toolTitle: String? = nil,
        command: String? = nil,
        cwd: String? = nil,
        argumentsPreview: String? = nil
    ) {
        self.toolKind = toolKind
        self.toolTitle = toolTitle
        self.command = command
        self.cwd = cwd
        self.argumentsPreview = argumentsPreview
    }

    public static func extract(toolItem: JSONValue?, interactionTitle: String) -> InteractionToolContext {
        guard let toolItem else { return InteractionToolContext() }
        let rawKind = (toolItem["kind"]?.stringValue ?? "other").lowercased()
        let toolTitle = toolItem["title"]?.stringValue
        let input = toolItem["input"]

        let isExec = rawKind == "execute" || rawKind == "bash" || rawKind == "shell" || rawKind == "command"
        let command = isExec ? extractCommand(from: input) : extractCommandIfExplicit(from: input)
        let cwd = extractCwd(from: input).map(abbreviateHomePath)
        let hasDiffs = (toolItem["diffs"]?.arrayValue?.isEmpty == false)

        var argsPreview: String? = nil
        if command == nil, !hasDiffs, let input {
            argsPreview = formatArgumentsPreview(input, skipIfSameAs: interactionTitle)
        }

        return InteractionToolContext(
            toolKind: isExec ? "execute" : rawKind,
            toolTitle: toolTitle,
            command: command,
            cwd: cwd,
            argumentsPreview: argsPreview
        )
    }

    /// Scans an AAP v0.1 `snapshot` JSON object (`turns[*].items[*]`) and returns a map of `item.id → toolItem`.
    public static func indexToolItems(fromSnapshot snapshot: JSONValue) -> [String: JSONValue] {
        var result: [String: JSONValue] = [:]
        guard let turns = snapshot["turns"]?.arrayValue else { return result }
        for turn in turns {
            guard let items = turn["items"]?.arrayValue else { continue }
            for item in items where item["type"]?.stringValue == "tool" {
                if let id = item["id"]?.stringValue, !id.isEmpty {
                    result[id] = item
                }
            }
        }
        return result
    }

    public static func abbreviateHomePath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        if trimmed.hasPrefix("/Users/") || trimmed.hasPrefix("/home/") {
            let comps = trimmed.split(separator: "/", omittingEmptySubsequences: true)
            if comps.count >= 2 {
                let tail = comps.dropFirst(2).joined(separator: "/")
                return tail.isEmpty ? "~" : "~/\(tail)"
            }
        }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        if let range = normalized.range(of: #"^[A-Za-z]:/Users/[^/]+"#, options: .regularExpression) {
            let suffix = String(normalized[range.upperBound...])
            return suffix.isEmpty ? "~" : "~\(suffix)"
        }
        return trimmed
    }

    private static func extractCommand(from input: JSONValue?) -> String? {
        guard let input else { return nil }
        if let s = input.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            return s
        }
        if let obj = input.objectValue {
            for key in ["command", "cmd", "script", "shell_command", "CommandLine"] {
                if let s = obj[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
                    return s
                }
                if let arr = obj[key]?.arrayValue {
                    let parts = arr.compactMap(\.stringValue)
                    if !parts.isEmpty { return parts.joined(separator: " ") }
                }
            }
        }
        return nil
    }

    private static func extractCommandIfExplicit(from input: JSONValue?) -> String? {
        guard let obj = input?.objectValue else { return nil }
        for key in ["command", "cmd", "CommandLine"] {
            if let s = obj[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
                return s
            }
        }
        return nil
    }

    private static func extractCwd(from input: JSONValue?) -> String? {
        guard let obj = input?.objectValue else { return nil }
        for key in ["cwd", "workdir", "working_directory", "Cwd", "directory"] {
            if let s = obj[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
                return s
            }
        }
        return nil
    }

    private static func formatArgumentsPreview(_ input: JSONValue, skipIfSameAs title: String) -> String? {
        if let s = input.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            return s == title ? nil : String(s.prefix(4_000))
        }
        guard let obj = input.objectValue, !obj.isEmpty else { return nil }
        if let data = try? input.jsonData(),
           let parsed = try? JSONSerialization.jsonObject(with: data),
           let pretty = try? JSONSerialization.data(withJSONObject: parsed, options: [.prettyPrinted, .sortedKeys]),
           let str = String(data: pretty, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !str.isEmpty,
           str != "{}" {
            return String(str.prefix(4_000))
        }
        return nil
    }
}

// MARK: - Trusted URL Display Formatter

public enum InteractionURLFormatter {
    public static func displayLabel(for rawURL: String) -> String {
        guard let url = URL(string: rawURL), let host = url.host, !host.isEmpty else {
            return rawURL
        }
        let path = url.path
        if path.isEmpty || path == "/" {
            return host
        }
        let combined = "\(host)\(path)"
        return combined.count > 44 ? String(combined.prefix(43)) + "…" : combined
    }
}

// MARK: - Bulletproof Multi-Step Form State Reducer

public struct InteractionFormState: Sendable, Equatable {
    public static let customSentinel = "__custom__"

    public let fields: [AAPFormField]
    public private(set) var currentStep: Int = 0
    public var singleValues: [String: String] = [:]
    public var multiValues: [String: Set<String>] = [:]
    public var textValues: [String: String] = [:]
    public var customInputs: [String: String] = [:]

    public init(fields: [AAPFormField]) {
        self.fields = fields
        for field in fields {
            switch field.input.type {
            case "single_select":
                if let first = field.input.options?.first {
                    singleValues[field.id] = first.value
                }
            case "multi_select":
                multiValues[field.id] = []
            default:
                if let def = field.input.defaultValue, !def.isEmpty {
                    textValues[field.id] = def
                }
            }
        }
    }

    public var isMultiStep: Bool { fields.count > 1 }
    public var isFirstStep: Bool { currentStep <= 0 }
    public var isLastStep: Bool { fields.isEmpty || currentStep >= fields.count - 1 }

    public var activeField: AAPFormField? {
        guard !fields.isEmpty else { return nil }
        return fields[max(0, min(currentStep, fields.count - 1))]
    }

    public func isFieldAnswered(_ field: AAPFormField) -> Bool {
        switch field.input.type {
        case "multi_select":
            let picked = multiValues[field.id] ?? []
            let custom = (customInputs[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return !picked.isEmpty || (field.input.allowCustom == true && !custom.isEmpty)
        case "single_select":
            let picked = singleValues[field.id] ?? ""
            if picked == Self.customSentinel {
                return !(customInputs[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            return !picked.isEmpty
        default:
            return !(textValues[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    public mutating func jumpToStep(_ index: Int) {
        guard !fields.isEmpty else { return }
        currentStep = max(0, min(index, fields.count - 1))
    }

    /// Explicitly advances only from `expectedStep` — NEVER submits and NEVER double-advances.
    @discardableResult
    public mutating func advanceStep(from expectedStep: Int) -> Bool {
        guard expectedStep == currentStep, currentStep < fields.count - 1 else { return false }
        currentStep += 1
        return true
    }

    @discardableResult
    public mutating func previousStep(from expectedStep: Int) -> Bool {
        guard expectedStep == currentStep, currentStep > 0 else { return false }
        currentStep -= 1
        return true
    }

    public enum SubmitOutcome: Sendable, Equatable {
        case submitted([String: JSONValue])
        case missingRequired(stepIndex: Int, fieldLabel: String)
        case notOnLastStep
    }

    /// Validates all required fields and builds the AAP form payload ONLY when explicitly invoked on the last step.
    public mutating func validateAndBuildPayload(from expectedStep: Int) -> SubmitOutcome {
        guard fields.isEmpty || (expectedStep == currentStep && expectedStep == fields.count - 1) else {
            return .notOnLastStep
        }
        var payload: [String: JSONValue] = [:]
        for (idx, field) in fields.enumerated() {
            let required = field.required == true
            switch field.input.type {
            case "multi_select":
                var list = Array(multiValues[field.id] ?? []).sorted()
                let extra = (customInputs[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if field.input.allowCustom == true && !extra.isEmpty {
                    list.append(extra)
                }
                if required && list.isEmpty {
                    currentStep = idx
                    return .missingRequired(stepIndex: idx, fieldLabel: field.label)
                }
                payload[field.id] = .array(list.map { .string($0) })

            case "single_select":
                let picked = singleValues[field.id] ?? ""
                let resolved = picked == Self.customSentinel
                    ? (customInputs[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    : picked
                if required && resolved.isEmpty {
                    currentStep = idx
                    return .missingRequired(stepIndex: idx, fieldLabel: field.label)
                }
                payload[field.id] = .string(resolved)

            default:
                let val = (textValues[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if required && val.isEmpty {
                    currentStep = idx
                    return .missingRequired(stepIndex: idx, fieldLabel: field.label)
                }
                payload[field.id] = .string(val)
            }
        }
        return .submitted(payload)
    }
}

// MARK: - Checklist / Todo Slot Progress Logic (1:1 parity with `web-v3/components/conversation/todo-pill.tsx`)

public struct AAPChecklistProgress: Sendable, Equatable {
    public let done: Int
    /// A missing count is distinct from a confirmed empty checklist.
    public let total: Int?
    public let hasInProgress: Bool
    public let hasFailed: Bool
    public let activeText: String?

    public init(
        done: Int,
        total: Int?,
        hasInProgress: Bool,
        hasFailed: Bool,
        activeText: String? = nil
    ) {
        self.done = done
        self.total = total
        self.hasInProgress = hasInProgress
        self.hasFailed = hasFailed
        self.activeText = activeText
    }

    public var fraction: Double {
        guard let total, total > 0 else { return 0 }
        return min(1.0, max(0.0, Double(done) / Double(total)))
    }
}

/// A collapsed checklist keeps its last details only until the session reports a newer list.
public struct AAPChecklistSnapshot: Sendable {
    private let slotID: String
    private let updatedAt: String
    private let items: [AAPChecklistEntry]

    public init?(_ raw: JSONValue, for slot: AAPSlotSummary) {
        let summary = (raw["snapshot"] ?? raw)["slot"]
        guard let parsed = AAPChecklistLogic.parseEntries(fromSlotSnapshot: raw) else { return nil }
        slotID = summary?["id"]?.stringValue ?? slot.id
        updatedAt = summary?["updated_at"]?.stringValue ?? slot.updatedAt
        items = parsed
    }

    public func entries(for slot: AAPSlotSummary?) -> [AAPChecklistEntry]? {
        guard let slot, slot.id == slotID, updatedAt >= slot.updatedAt else { return nil }
        return items
    }
}

public enum AAPChecklistLogic {
    /// Picks the primary checklist slot for a conversation: prefers `id == "todos"`,
    /// otherwise the most recently updated `kind == "checklist"` slot.
    public static func selectPrimarySlot(from slots: [AAPSlotSummary]) -> AAPSlotSummary? {
        let checklists = slots.filter { $0.kind == "checklist" }
        guard !checklists.isEmpty else { return nil }
        if let todos = checklists.first(where: { $0.id == "todos" }) {
            return todos
        }
        return checklists.sorted { $0.updatedAt > $1.updatedAt }.first
    }

    /// Parses `entries` from a raw `get_slot` snapshot or `slot_snapshot` watch event payload.
    public static func parseEntries(fromSlotSnapshot raw: JSONValue) -> [AAPChecklistEntry]? {
        let snapshot = raw["snapshot"] ?? raw
        guard snapshot["kind"]?.stringValue == "checklist",
              let arr = snapshot["entries"]?.arrayValue
        else {
            return nil
        }
        var out: [AAPChecklistEntry] = []
        out.reserveCapacity(arr.count)
        for (idx, item) in arr.enumerated() {
            guard let text = item["text"]?.stringValue else { continue }
            let id = item["id"]?.stringValue ?? "todo_\(idx)"
            let status = item["status"]?.stringValue ?? "pending"
            out.append(AAPChecklistEntry(id: id, text: text, status: status))
        }
        return out
    }

    /// Derives compact progress counters from live entries or zero-RPC slot `ext`/`summary` metadata.
    public static func readProgress(
        slot: AAPSlotSummary,
        entries: [AAPChecklistEntry]? = nil
    ) -> AAPChecklistProgress {
        if let entries {
            let done = entries.filter { $0.status == "completed" }.count
            let active = entries.first(where: { $0.status == "in_progress" })?.text
            let hasFailed = entries.contains { $0.status == "failed" }
            return AAPChecklistProgress(
                done: done,
                total: entries.count,
                hasInProgress: active != nil,
                hasFailed: hasFailed,
                activeText: active
            )
        }

        let ext = slot.ext ?? [:]
        let extDone = ext["aap/checklist_done"]?.intValue.map(Int.init)
        let extTotal = ext["aap/checklist_total"]?.intValue.map(Int.init)
        let extActive = ext["aap/checklist_active"]?.stringValue
        let extFailed = (ext["aap/checklist_failed"]?.boolValue == true) || (slot.status == "failed")

        if extTotal == 0 {
            return AAPChecklistProgress(done: 0, total: 0, hasInProgress: false, hasFailed: extFailed)
        }
        if let done = extDone, let total = extTotal, done >= 0, done <= total {
            return AAPChecklistProgress(
                done: done,
                total: total,
                hasInProgress: (extActive?.isEmpty == false) || (slot.status == "running" && done < total),
                hasFailed: extFailed,
                activeText: extActive
            )
        }

        if let summary = slot.summary?.trimmingCharacters(in: .whitespacesAndNewlines) {
            let parts = summary.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
            if parts.count == 2, let done = Int(parts[0]), let total = Int(parts[1]), done >= 0, done <= total {
                return AAPChecklistProgress(
                    done: done,
                    total: total,
                    hasInProgress: slot.status == "running" && done < total,
                    hasFailed: extFailed
                )
            }
        }

        return AAPChecklistProgress(
            done: 0,
            total: nil,
            hasInProgress: slot.status == "running",
            hasFailed: extFailed
        )
    }

    public static func isAllCompleted(
        progress: AAPChecklistProgress,
        entries: [AAPChecklistEntry]? = nil
    ) -> Bool {
        guard !progress.hasFailed, !progress.hasInProgress, let total = progress.total, total > 0 else { return false }
        if progress.done >= total { return true }
        if let entries, !entries.isEmpty {
            return entries.allSatisfy { $0.status == "completed" || $0.status == "skipped" }
        }
        return false
    }

    /// Keep a running checklist with missing counts expandable, but hide known empty lists.
    public static func shouldDisplayPill(
        sessionRunning: Bool,
        slot: AAPSlotSummary?,
        progress: AAPChecklistProgress?,
        entries: [AAPChecklistEntry]? = nil
    ) -> Bool {
        guard sessionRunning, let slot, let progress else { return false }
        if isAllCompleted(progress: progress, entries: entries) { return false }
        guard let total = progress.total else { return slot.status == "running" }
        return total > 0
    }
}
