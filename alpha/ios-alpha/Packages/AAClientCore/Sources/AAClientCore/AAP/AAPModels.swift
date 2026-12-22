// First-party Anywhere Agent Protocol (AAP v0.1) Swift models.
// Aligned with `anywhere-agent-protocol/packages/aap-ts/src/schema.ts`.
// Native iOS only decodes lightweight metadata needed for Sidebar, Composer and ApprovalDock;
// full timeline turns/items travel as untouched `JSONValue` frames straight into web-v3's `timeline-adapter`.

import Foundation
import MeshCall

public struct AAPDomainError: Codable, Sendable, Hashable {
    public var code: String
    public var message: String
    public var retryable: Bool

    public init(code: String, message: String, retryable: Bool) {
        self.code = code
        self.message = message
        self.retryable = retryable
    }
}

public struct AAPCapabilityState: Codable, Sendable, Hashable {
    public var supported: Bool
    public var available: Bool
    public var reason: String?

    public var isAvailable: Bool { supported && available }

    public init(supported: Bool, available: Bool? = nil, reason: String? = nil) {
        self.supported = supported
        self.available = supported ? (available ?? supported) : false
        self.reason = reason
    }
}

public struct AAPAgentRef: Codable, Sendable, Hashable {
    public var id: String
    public var title: String?
    public var version: String?

    public init(id: String, title: String? = nil, version: String? = nil) {
        self.id = id
        self.title = title
        self.version = version
    }
}

public struct AAPAgentAuthInfo: Codable, Sendable, Hashable {
    public var status: String
    public var accountLabel: String?
    public var methods: [JSONValue]

    public init(status: String = "unknown", accountLabel: String? = nil, methods: [JSONValue] = []) {
        self.status = status
        self.accountLabel = accountLabel
        self.methods = methods
    }

    enum CodingKeys: String, CodingKey {
        case status
        case accountLabel = "account_label"
        case methods
    }
}

public struct AAPAgentDescriptor: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var version: String?
    public var protocolVersion: String
    public var status: String
    public var errorMessage: String?
    public var auth: AAPAgentAuthInfo
    public var capabilities: [String: AAPCapabilityState]
    public var ext: [String: JSONValue]?

    public init(
        id: String,
        title: String,
        version: String? = nil,
        protocolVersion: String = "0.1",
        status: String = "ready",
        errorMessage: String? = nil,
        auth: AAPAgentAuthInfo = AAPAgentAuthInfo(),
        capabilities: [String: AAPCapabilityState] = [:],
        ext: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.title = title
        self.version = version
        self.protocolVersion = protocolVersion
        self.status = status
        self.errorMessage = errorMessage
        self.auth = auth
        self.capabilities = capabilities
        self.ext = ext
    }

    enum CodingKeys: String, CodingKey {
        case id, title, version, status, auth, capabilities, ext
        case protocolVersion = "protocol_version"
        case errorMessage = "error_message"
    }
}

public struct AAPSelectionOption: Codable, Sendable, Hashable {
    public var value: String
    public var label: String
    public var shortLabel: String?
    public var description: String?
    public var group: String?
    public var tone: String?
    public var badges: [String]?

    enum CodingKeys: String, CodingKey {
        case value, label, description, group, tone, badges
        case shortLabel = "short_label"
    }
}

public struct AAPSelection: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String // "single" | "multi" | "toggle"
    public var role: String
    public var label: String
    public var placement: String? // "primary" | "overflow"
    public var tone: String?
    public var disabled: Bool?
    public var disabledReason: String?
    public var value: JSONValue?
    public var values: [String]?
    public var options: [AAPSelectionOption]?
    public var ext: [String: JSONValue]?

    enum CodingKeys: String, CodingKey {
        case id, kind, role, label, placement, tone, disabled, value, values, options, ext
        case disabledReason = "disabled_reason"
    }

    public var stringValue: String? { value?.stringValue }
    public var boolValue: Bool? { value?.boolValue }
}

public struct AAPCommand: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var title: String?
    public var description: String?
    public var source: String?
    public var execution: String // "turn" | "action"
    public var disabled: Bool?
    public var disabledReason: String?

    enum CodingKeys: String, CodingKey {
        case id, name, title, description, source, execution, disabled
        case disabledReason = "disabled_reason"
    }
}

public struct AAPSessionAction: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var description: String?
    public var kind: String // "button" | "text_input"
    public var tone: String?
    public var confirm: String?
    public var placeholder: String?
    public var initialValue: String?
    public var disabled: Bool?
    public var disabledReason: String?

    enum CodingKeys: String, CodingKey {
        case id, label, description, kind, tone, confirm, placeholder, disabled
        case initialValue = "initial_value"
        case disabledReason = "disabled_reason"
    }
}

public struct AAPUsageSummary: Codable, Sendable, Hashable {
    public var contextUsedTokens: Int?
    public var contextLimitTokens: Int?
    public var inputTokens: Int?
    public var outputTokens: Int?
    public var costUSD: Double?

    enum CodingKeys: String, CodingKey {
        case contextUsedTokens = "context_used_tokens"
        case contextLimitTokens = "context_limit_tokens"
        case inputTokens = "input_tokens"
        case outputTokens = "output_tokens"
        case costUSD = "cost_usd"
    }
}

public struct AAPSession: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var agent: AAPAgentRef
    public var nativeSessionID: String?
    public var title: String
    public var summary: String?
    public var cwd: String?
    public var branch: String?
    public var status: String // "idle" | "running" | "waiting_interaction" | "error"
    public var turnCount: Int?
    public var pendingInteractionCount: Int?
    public var createdAt: String
    public var updatedAt: String
    public var capabilities: [String: AAPCapabilityState]
    public var selections: [AAPSelection]
    public var commands: [AAPCommand]
    public var actions: [AAPSessionAction]
    public var usage: AAPUsageSummary?
    public var ext: [String: JSONValue]?

    enum CodingKeys: String, CodingKey {
        case id, agent, title, summary, cwd, branch, status, capabilities, selections, commands, actions, usage, ext
        case nativeSessionID = "native_session_id"
        case turnCount = "turn_count"
        case pendingInteractionCount = "pending_interaction_count"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String,
        agent: AAPAgentRef,
        nativeSessionID: String? = nil,
        title: String,
        summary: String? = nil,
        cwd: String? = nil,
        branch: String? = nil,
        status: String,
        turnCount: Int? = nil,
        pendingInteractionCount: Int? = nil,
        createdAt: String,
        updatedAt: String,
        capabilities: [String: AAPCapabilityState] = [:],
        selections: [AAPSelection] = [],
        commands: [AAPCommand] = [],
        actions: [AAPSessionAction] = [],
        usage: AAPUsageSummary? = nil,
        ext: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.agent = agent
        self.nativeSessionID = nativeSessionID
        self.title = title
        self.summary = summary
        self.cwd = cwd
        self.branch = branch
        self.status = status
        self.turnCount = turnCount
        self.pendingInteractionCount = pendingInteractionCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.capabilities = capabilities
        self.selections = selections
        self.commands = commands
        self.actions = actions
        self.usage = usage
        self.ext = ext
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        agent = try c.decode(AAPAgentRef.self, forKey: .agent)
        nativeSessionID = try c.decodeIfPresent(String.self, forKey: .nativeSessionID)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        turnCount = try c.decodeIfPresent(Int.self, forKey: .turnCount)
        pendingInteractionCount = try c.decodeIfPresent(Int.self, forKey: .pendingInteractionCount)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        capabilities = try c.decodeIfPresent([String: AAPCapabilityState].self, forKey: .capabilities) ?? [:]
        selections = try c.decodeIfPresent([AAPSelection].self, forKey: .selections) ?? []
        commands = try c.decodeIfPresent([AAPCommand].self, forKey: .commands) ?? []
        actions = try c.decodeIfPresent([AAPSessionAction].self, forKey: .actions) ?? []
        usage = try c.decodeIfPresent(AAPUsageSummary.self, forKey: .usage)
        ext = try c.decodeIfPresent([String: JSONValue].self, forKey: .ext)
    }

    /// AA workbench overlays stored in Connector `state.db` and projected via `ext["aa/*"]`.
    public var isPinned: Bool { ext?["aa/pinned"]?.boolValue ?? false }
    public var sortKey: String? { ext?["aa/sort_key"]?.stringValue }
    public var isUnread: Bool { ext?["aa/unread"]?.boolValue ?? false }
    public var isArchived: Bool { ext?["aa/archived"]?.boolValue ?? false }
    public var isHidden: Bool { ext?["aa/hidden"]?.boolValue ?? false }
    public var projectRoot: String? {
        guard let raw = ext?["zcode/projectRoot"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        return raw
    }
    public var projectName: String? {
        guard let raw = ext?["zcode/projectName"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        return raw
    }

    /// Optional additive attribution / interrupt overlays projected by Connector v3 (>= beta.8).
    /// All stay `nil` when talking to older Connectors (<= beta.7).
    public var lastActorRole: String? {
        guard let raw = ext?["aa/last_actor_role"]?.stringValue else { return nil }
        return (raw == "owner" || raw == "collaborator") ? raw : nil
    }

    public var lastActorUserID: String? {
        guard let raw = ext?["aa/last_actor_user_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        return raw
    }

    public var lastInterruptedAt: String? {
        guard let raw = ext?["aa/last_interrupted_at"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        return raw
    }

    /// True when the session's recorded model provider is not configured in the agent (e.g. Codex).
    public var isProviderUnavailable: Bool {
        guard let sendCap = capabilities["send"] else { return false }
        return sendCap.supported && !sendCap.available && sendCap.reason == "model_provider_not_configured"
    }

    /// Optional Codex provider-lock metadata projected via `ext["codex/*"]` (nil on older Connectors or unlocked sessions).
    public var providerLock: AAPProviderLock? {
        let rawThread = ext?["codex/thread_model_provider"]?.stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let threadProvider = (rawThread?.isEmpty == false) ? rawThread : nil
        guard isProviderUnavailable || threadProvider != nil else { return nil }
        let rawActive = ext?["codex/active_model_provider"]?.stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let activeProvider = (rawActive?.isEmpty == false) ? rawActive : nil
        var seen = Set<String>()
        var options: [AAPProviderOption] = []
        for item in ext?["codex/available_model_providers"]?.arrayValue ?? [] {
            guard let obj = item.objectValue,
                  let rawID = obj["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawID.isEmpty,
                  seen.insert(rawID).inserted
            else { continue }
            let rawName = obj["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = (rawName?.isEmpty == false) ? rawName! : rawID
            options.append(AAPProviderOption(id: rawID, name: name))
        }
        return AAPProviderLock(
            threadProvider: threadProvider,
            activeProvider: activeProvider,
            availableProviders: options
        )
    }

    /// Optional additive checklist/todo progress overlays projected by future Connector releases
    /// (`ext["aa/todo_done"]`, `ext["aa/todo_total"]`, `ext["aa/todo_detail"]`). Safely `nil` on older Connectors.
    public var todoDone: Int? {
        ext?["aa/todo_done"]?.intValue.map { max(0, Int($0)) }
    }

    public var todoTotal: Int? {
        ext?["aa/todo_total"]?.intValue.map { max(0, Int($0)) }
    }

    public var todoDetail: String? {
        guard let raw = ext?["aa/todo_detail"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        return raw
    }

    /// Optional additive pending interaction summaries projected by Connector v3 via `ext["aa/pending_interactions"]`.
    /// Empty when talking to older Connectors that omit this field.
    public var pendingInteractions: [AAPPendingInteractionSummary] {
        guard let rawArray = ext?["aa/pending_interactions"]?.arrayValue, !rawArray.isEmpty else {
            return []
        }
        var seen = Set<String>()
        var result: [AAPPendingInteractionSummary] = []
        for entry in rawArray {
            guard let obj = entry.objectValue,
                  let rawID = obj["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawID.isEmpty,
                  seen.insert(rawID).inserted
            else { continue }
            let role = obj["role"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let blocking = obj["blocking"]?.boolValue ?? true
            let title = obj["title"]?.stringValue ?? ""
            let createdAt = obj["created_at"]?.stringValue ?? ""
            result.append(AAPPendingInteractionSummary(
                id: rawID,
                role: (role?.isEmpty == false) ? role! : "permission",
                blocking: blocking,
                title: title,
                createdAt: createdAt
            ))
        }
        return result
    }

    public func capabilityAvailable(_ key: String) -> Bool {
        capabilities[key]?.isAvailable ?? false
    }
}

/// Compact summary of one pending AAP interaction projected in `Session.ext["aa/pending_interactions"]`.
/// Matches `connector-v3/src/runtime/agents/session-interaction-watcher.ts` `PendingInteractionSummary` 1:1.
public struct AAPPendingInteractionSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var role: String
    public var blocking: Bool
    public var title: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, role, blocking, title
        case createdAt = "created_at"
    }

    public init(
        id: String,
        role: String = "permission",
        blocking: Bool = true,
        title: String = "",
        createdAt: String = ""
    ) {
        self.id = id
        self.role = role
        self.blocking = blocking
        self.title = title
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        let decodedRole = try c.decodeIfPresent(String.self, forKey: .role)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.role = (decodedRole?.isEmpty == false) ? decodedRole! : "permission"
        self.blocking = try c.decodeIfPresent(Bool.self, forKey: .blocking) ?? true
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }

    /// True when this interaction is a non-blocking agent question (`blocking == false && role == "question"`).
    public var isNonBlockingQuestion: Bool {
        !blocking && role.lowercased() == "question"
    }

    /// Classifies this interaction into the canonical notification kind (`approval` vs `question` vs `nil`).
    /// Matches `classifyInteractionEvent` in `connector-v3/src/runtime/agents/session-interaction-watcher.ts`.
    public var notificationKind: SessionNotificationKind? {
        if !blocking {
            return role.lowercased() == "question" ? .question : nil
        }
        return .approval
    }
}

public struct AAPProviderOption: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct AAPProviderLock: Sendable, Hashable {
    public let threadProvider: String?
    public let activeProvider: String?
    public let availableProviders: [AAPProviderOption]

    public init(
        threadProvider: String?,
        activeProvider: String?,
        availableProviders: [AAPProviderOption]
    ) {
        self.threadProvider = threadProvider
        self.activeProvider = activeProvider
        self.availableProviders = availableProviders
    }
}

/// Strictly path-based content parts (NO Base64 frames on the AAP wire).
public enum AAPContentPart: Codable, Sendable, Hashable {
    case text(String)
    case fileRef(path: String, label: String? = nil, startLine: Int? = nil, endLine: Int? = nil)
    case attachment(path: String, mediaType: String? = nil, name: String? = nil, sizeBytes: Int? = nil)
    case snippet(text: String, language: String? = nil, sourcePath: String? = nil)
    case unknown(JSONValue)

    private enum CodingKeys: String, CodingKey {
        case type, text, path, label, name, language
        case startLine = "start_line"
        case endLine = "end_line"
        case mediaType = "media_type"
        case sizeBytes = "size_bytes"
        case sourcePath = "source_path"
    }

    public init(from decoder: Decoder) throws {
        let raw = try JSONValue(from: decoder)
        guard let type = raw["type"]?.stringValue else {
            self = .unknown(raw)
            return
        }
        switch type {
        case "text":
            self = .text(raw["text"]?.stringValue ?? "")
        case "file_ref":
            self = .fileRef(
                path: raw["path"]?.stringValue ?? "",
                label: raw["label"]?.stringValue,
                startLine: raw["start_line"]?.intValue.map(Int.init),
                endLine: raw["end_line"]?.intValue.map(Int.init)
            )
        case "attachment":
            self = .attachment(
                path: raw["path"]?.stringValue ?? "",
                mediaType: raw["media_type"]?.stringValue,
                name: raw["name"]?.stringValue,
                sizeBytes: raw["size_bytes"]?.intValue.map(Int.init)
            )
        case "snippet":
            self = .snippet(
                text: raw["text"]?.stringValue ?? "",
                language: raw["language"]?.stringValue,
                sourcePath: raw["source_path"]?.stringValue
            )
        default:
            self = .unknown(raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try container.encode("text", forKey: .type)
            try container.encode(text, forKey: .text)
        case .fileRef(let path, let label, let startLine, let endLine):
            try container.encode("file_ref", forKey: .type)
            try container.encode(path, forKey: .path)
            try container.encodeIfPresent(label, forKey: .label)
            try container.encodeIfPresent(startLine, forKey: .startLine)
            try container.encodeIfPresent(endLine, forKey: .endLine)
        case .attachment(let path, let mediaType, let name, let sizeBytes):
            try container.encode("attachment", forKey: .type)
            try container.encode(path, forKey: .path)
            try container.encodeIfPresent(mediaType, forKey: .mediaType)
            try container.encodeIfPresent(name, forKey: .name)
            try container.encodeIfPresent(sizeBytes, forKey: .sizeBytes)
        case .snippet(let text, let language, let sourcePath):
            try container.encode("snippet", forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(language, forKey: .language)
            try container.encodeIfPresent(sourcePath, forKey: .sourcePath)
        case .unknown(let raw):
            try raw.encode(to: encoder)
        }
    }
}

public struct AAPCommandInvocation: Codable, Sendable, Hashable {
    public var id: String
    public var name: String
    public var args: String?

    public init(id: String, name: String, args: String? = nil) {
        self.id = id
        self.name = name
        self.args = args
    }
}

public struct AAPQueuedMessage: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var clientMsgID: String?
    public var parts: [AAPContentPart]
    public var command: AAPCommandInvocation?
    public var createdAt: String

    public init(
        id: String,
        clientMsgID: String? = nil,
        parts: [AAPContentPart],
        command: AAPCommandInvocation? = nil,
        createdAt: String
    ) {
        self.id = id
        self.clientMsgID = clientMsgID
        self.parts = parts
        self.command = command
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id, parts, command
        case clientMsgID = "client_msg_id"
        case createdAt = "created_at"
    }
}

public struct AAPSelectChoice: Codable, Sendable, Hashable {
    public var value: String
    public var label: String
    public var description: String?
}

public struct AAPFormFieldInput: Codable, Sendable, Hashable {
    public var type: String // "text" | "single_select" | "multi_select"
    public var placeholder: String?
    public var secret: Bool?
    public var defaultValue: String?
    public var options: [AAPSelectChoice]?
    public var allowCustom: Bool?

    enum CodingKeys: String, CodingKey {
        case type, placeholder, secret, options
        case defaultValue = "default_value"
        case allowCustom = "allow_custom"
    }
}

public struct AAPFormField: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var description: String?
    public var required: Bool?
    public var input: AAPFormFieldInput
}

public struct AAPInteractionAction: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String // "button" | "text_input" | "form" | "open_url"
    public var label: String
    public var tone: String?
    public var confirm: String?
    public var placeholder: String?
    public var initialValue: String?
    public var submitLabel: String?
    public var multiline: Bool?
    public var fields: [AAPFormField]?
    public var url: String?
    public var confirmLabel: String?

    enum CodingKeys: String, CodingKey {
        case id, kind, label, tone, confirm, placeholder, multiline, fields, url
        case initialValue = "initial_value"
        case submitLabel = "submit_label"
        case confirmLabel = "confirm_label"
    }
}

public struct AAPInteractionBadge: Codable, Sendable, Hashable {
    public var label: String
    public var tone: String?
}

public struct AAPInteractionMetric: Codable, Sendable, Hashable {
    public var label: String
    public var value: String
}

public struct AAPInteraction: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var role: String
    public var blocking: Bool
    public var title: String
    public var summary: String?
    public var badge: AAPInteractionBadge?
    public var metrics: [AAPInteractionMetric]?
    public var slotID: String?
    public var turnID: String?
    public var itemID: String?
    public var actions: [AAPInteractionAction]
    public var createdAt: String
    public var expiresAt: String?
    public var ext: [String: JSONValue]?

    enum CodingKeys: String, CodingKey {
        case id, role, blocking, title, summary, badge, metrics, actions, ext
        case slotID = "slot_id"
        case turnID = "turn_id"
        case itemID = "item_id"
        case createdAt = "created_at"
        case expiresAt = "expires_at"
    }
}

public struct AAPSlotSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String // "timeline" | "document" | "checklist" | "log"
    public var role: String
    public var title: String
    public var status: String
    public var summary: String?
    public var parentTurnID: String?
    public var parentItemID: String?
    public var updatedAt: String
    public var ext: [String: JSONValue]?

    public init(
        id: String,
        kind: String,
        role: String = "other",
        title: String = "",
        status: String = "running",
        summary: String? = nil,
        parentTurnID: String? = nil,
        parentItemID: String? = nil,
        updatedAt: String = "",
        ext: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.kind = kind
        self.role = role
        self.title = title
        self.status = status
        self.summary = summary
        self.parentTurnID = parentTurnID
        self.parentItemID = parentItemID
        self.updatedAt = updatedAt
        self.ext = ext
    }

    enum CodingKeys: String, CodingKey {
        case id, kind, role, title, status, summary, ext
        case parentTurnID = "parent_turn_id"
        case parentItemID = "parent_item_id"
        case updatedAt = "updated_at"
    }
}

public struct AAPChecklistEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var text: String
    public var status: String // "pending" | "in_progress" | "completed" | "failed" | "skipped"

    public init(id: String, text: String, status: String) {
        self.id = id
        self.text = text
        self.status = status
    }
}

public struct AAPLoadState: Codable, Sendable, Hashable {
    public var state: String // "loading" | "ready" | "failed"
    public var error: AAPDomainError?

    public init(state: String, error: AAPDomainError? = nil) {
        self.state = state
        self.error = error
    }
}

public struct AAPSendResult: Codable, Sendable, Hashable {
    public var outcome: String // "started" | "steered" | "queued"
    public var turnID: String?
    public var itemID: String?
    public var queueID: String?

    enum CodingKeys: String, CodingKey {
        case outcome
        case turnID = "turn_id"
        case itemID = "item_id"
        case queueID = "queue_id"
    }
}

public struct AAPInspectContextResponse: Codable, Sendable, Hashable {
    public var agent: AAPAgentRef
    public var cwd: String?
    public var capabilities: [String: AAPCapabilityState]
    public var selections: [AAPSelection]
    public var commands: [AAPCommand]
}

public struct AAPCreateSessionResponse: Codable, Sendable, Hashable {
    public var session: AAPSession
    public var sendResult: AAPSendResult?

    enum CodingKeys: String, CodingKey {
        case session
        case sendResult = "send_result"
    }
}

public struct AAPSessionsWatchEvent: Codable, Sendable, Hashable {
    public var type: String // "sessions_snapshot" | "session_upsert" | "session_deleted"
    public var sessions: [AAPSession]?
    public var session: AAPSession?
    public var sessionID: String?

    public init(
        type: String,
        sessions: [AAPSession]? = nil,
        session: AAPSession? = nil,
        sessionID: String? = nil
    ) {
        self.type = type
        self.sessions = sessions
        self.session = session
        self.sessionID = sessionID
    }

    enum CodingKeys: String, CodingKey {
        case type, sessions, session
        case sessionID = "session_id"
    }
}

/// Lightweight projection of a raw AAP `Snapshot` (omits decoding `turns` items so WebView gets raw JSON at zero cost).
public struct AAPSnapshotMetadata: Codable, Sendable, Hashable {
    public var session: AAPSession
    public var load: AAPLoadState
    public var epoch: String
    public var hasMore: Bool
    public var queued: [AAPQueuedMessage]
    public var interactions: [AAPInteraction]
    public var slots: [AAPSlotSummary]

    enum CodingKeys: String, CodingKey {
        case session, load, epoch, queued, interactions, slots
        case hasMore = "has_more"
    }
}

/// Wraps one `aap.v1.Sessions/watch` event: keeps the exact wire `raw` JSON to forward to WebView
/// while parsing lightweight control metadata needed by native Composer & ApprovalDock.
public struct AAPRawWatchEnvelope: Sendable, Hashable {
    public let type: String
    public let raw: JSONValue
    public let snapshotMetadata: AAPSnapshotMetadata?
    public let session: AAPSession?
    public let load: AAPLoadState?
    public let queued: [AAPQueuedMessage]?
    public let interactions: [AAPInteraction]?
    public let slotSummary: AAPSlotSummary?
    public let deletedSlotID: String?
    public let deletedSessionID: String?

    public init(raw: JSONValue) {
        self.raw = raw
        let eventType = raw["type"]?.stringValue ?? "unknown"
        self.type = eventType
        let decode: (JSONValue?) -> Data? = { value in
            guard let value else { return nil }
            return try? value.jsonData()
        }
        let decoder = JSONDecoder()

        switch eventType {
        case "snapshot":
            self.snapshotMetadata = decode(raw["snapshot"]).flatMap { try? decoder.decode(AAPSnapshotMetadata.self, from: $0) }
            self.session = self.snapshotMetadata?.session
            self.load = self.snapshotMetadata?.load
            self.queued = self.snapshotMetadata?.queued
            self.interactions = self.snapshotMetadata?.interactions
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "session_upsert":
            self.snapshotMetadata = nil
            self.session = decode(raw["session"]).flatMap { try? decoder.decode(AAPSession.self, from: $0) }
            self.load = nil
            self.queued = nil
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "load_upsert":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = decode(raw["load"]).flatMap { try? decoder.decode(AAPLoadState.self, from: $0) }
            self.queued = nil
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "queued_upsert":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = decode(raw["queued"]).flatMap { try? decoder.decode([AAPQueuedMessage].self, from: $0) }
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "interactions_upsert":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = nil
            self.interactions = decode(raw["interactions"]).flatMap { try? decoder.decode([AAPInteraction].self, from: $0) }
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "slot_summary_upsert":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = nil
            self.interactions = nil
            self.slotSummary = decode(raw["slot"]).flatMap { try? decoder.decode(AAPSlotSummary.self, from: $0) }
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        case "slot_deleted":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = nil
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = raw["slot_id"]?.stringValue
            self.deletedSessionID = nil
        case "session_deleted":
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = nil
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = raw["session_id"]?.stringValue
        default:
            self.snapshotMetadata = nil
            self.session = nil
            self.load = nil
            self.queued = nil
            self.interactions = nil
            self.slotSummary = nil
            self.deletedSlotID = nil
            self.deletedSessionID = nil
        }
    }
}
