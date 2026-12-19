// First-party Swift MeshCall clients (`AAPAgentsClient`, `AAPSessionsClient`) for `aap.v1.Agents`
// and `aap.v1.Sessions` over a device tunnel.
//
// Invariants:
// - Lossless bridge passthrough: timeline/snapshot/watch/slot methods expose `*Raw` (`JSONValue`)
//   payloads so raw AAP v0.1 frames cross `aa.native/3` to the WebView without dropping unknown
//   fields from newer Connectors.
// - `withOptions` returns a fresh value-type client without mutating shared instances.
//
// Gotchas:
// - Request structs use snake_case wire names matching `@anywhere-labs/aap`; new optional fields
//   should omit `nil` so older Connectors do not reject unexpected keys.

import Foundation
import MeshCall

public enum AAPServiceName {
    public static let agents = "aap.v1.Agents"
    public static let sessions = "aap.v1.Sessions"
}

private struct EmptyPayload: Codable, Sendable {}

/// Typed MeshCall client for `aap.v1.Agents`.
public struct AAPAgentsClient: Sendable {
    private let rpc: any MeshCallRPC

    public init(_ rpc: any MeshCallRPC) {
        self.rpc = rpc
    }

    public func withOptions(_ options: CallOptions) -> AAPAgentsClient {
        AAPAgentsClient(rpc.withCallOptions(options))
    }

    public func getAgents(options: CallOptions = CallOptions()) async throws -> [AAPAgentDescriptor] {
        struct Response: Decodable { let agents: [AAPAgentDescriptor] }
        let res = try await rpc.unary(
            AAPServiceName.agents,
            "get_agents",
            EmptyPayload(),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
        return res.agents
    }

    public func watchAgents(options: CallOptions = CallOptions()) async throws -> ServerStream<JSONValue> {
        try await rpc.serverStream(
            AAPServiceName.agents,
            "watch_agents",
            EmptyPayload(),
            of: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func inspectContext(
        agent: String? = nil,
        cwd: String? = nil,
        draftSelections: [String: JSONValue]? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> AAPInspectContextResponse {
        struct Request: Encodable {
            let agent: String?
            let cwd: String?
            let draft_selections: [String: JSONValue]?
        }
        return try await rpc.unary(
            AAPServiceName.agents,
            "inspect_context",
            Request(agent: agent, cwd: cwd, draft_selections: draftSelections),
            as: AAPInspectContextResponse.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }
}

/// Typed MeshCall client for `aap.v1.Sessions`.
public struct AAPSessionsClient: Sendable {
    private let rpc: any MeshCallRPC

    public init(_ rpc: any MeshCallRPC) {
        self.rpc = rpc
    }

    public func withOptions(_ options: CallOptions) -> AAPSessionsClient {
        AAPSessionsClient(rpc.withCallOptions(options))
    }

    public func getSessions(
        agent: String? = nil,
        cwd: String? = nil,
        cursor: String? = nil,
        limit: Int? = nil,
        summaryOnly: Bool? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> (sessions: [AAPSession], nextCursor: String?) {
        struct Request: Encodable {
            let agent: String?
            let cwd: String?
            let cursor: String?
            let limit: Int?
            let summary_only: Bool?
        }
        struct Response: Decodable {
            let sessions: [AAPSession]
            let next_cursor: String?
        }
        let res = try await rpc.unary(
            AAPServiceName.sessions,
            "get_sessions",
            Request(agent: agent, cwd: cwd, cursor: cursor, limit: limit, summary_only: summaryOnly),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
        return (res.sessions, res.next_cursor)
    }

    public func watchSessions(
        agent: String? = nil,
        cwd: String? = nil,
        summaryOnly: Bool? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> ServerStream<AAPSessionsWatchEvent> {
        struct Request: Encodable {
            let agent: String?
            let cwd: String?
            let summary_only: Bool?
        }
        return try await rpc.serverStream(
            AAPServiceName.sessions,
            "watch_sessions",
            Request(agent: agent, cwd: cwd, summary_only: summaryOnly),
            of: AAPSessionsWatchEvent.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func getSession(sessionID: String, options: CallOptions = CallOptions()) async throws -> AAPSession {
        struct Request: Encodable { let session_id: String }
        struct Response: Decodable { let session: AAPSession }
        let res = try await rpc.unary(
            AAPServiceName.sessions,
            "get_session",
            Request(session_id: sessionID),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
        return res.session
    }

    /// Creates a new session. Callers MUST generate `clientRequestID` (and `initialClientMsgID` when
    /// sending initial parts) BEFORE entering any retry closure so retries deduplicate cleanly.
    public func create(
        clientRequestID: String,
        agent: String? = nil,
        cwd: String? = nil,
        title: String? = nil,
        selections: [String: JSONValue]? = nil,
        initialSendParts: [AAPContentPart]? = nil,
        initialClientMsgID: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> AAPCreateSessionResponse {
        struct InitialSend: Encodable {
            let client_msg_id: String
            let parts: [AAPContentPart]
        }
        struct Request: Encodable {
            let client_request_id: String
            let agent: String?
            let cwd: String?
            let title: String?
            let selections: [String: JSONValue]?
            let initial_send: InitialSend?
        }
        let initialSend = initialSendParts.map {
            // Derive a deterministic fallback from `clientRequestID` rather than minting a new UUID
            // inside `create` so retries never bypass Connector deduplication.
            InitialSend(client_msg_id: initialClientMsgID ?? "\(clientRequestID):init", parts: $0)
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "create",
            Request(
                client_request_id: clientRequestID,
                agent: agent,
                cwd: cwd,
                title: title,
                selections: selections,
                initial_send: initialSend
            ),
            as: AAPCreateSessionResponse.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func rename(sessionID: String, title: String, options: CallOptions = CallOptions()) async throws -> AAPSession {
        struct Request: Encodable { let session_id: String; let title: String }
        struct Response: Decodable { let session: AAPSession }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "rename",
            Request(session_id: sessionID, title: title),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        ).session
    }

    public func delete(sessionID: String, options: CallOptions = CallOptions()) async throws {
        struct Request: Encodable { let session_id: String }
        struct Response: Decodable { let ok: Bool }
        _ = try await rpc.unary(
            AAPServiceName.sessions,
            "delete",
            Request(session_id: sessionID),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func fork(
        sessionID: String,
        uptoTurnID: String? = nil,
        title: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> AAPSession {
        struct Request: Encodable { let session_id: String; let upto_turn_id: String?; let title: String? }
        struct Response: Decodable { let session: AAPSession }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "fork",
            Request(session_id: sessionID, upto_turn_id: uptoTurnID, title: title),
            as: Response.self,
            options: options
        ).session
    }

    /// Raw snapshot JSON for direct forwarding to WebView + lightweight metadata extraction.
    public func getSnapshotRaw(
        sessionID: String,
        maxTurns: Int? = nil,
        includeCommands: Bool? = nil,
        slotKinds: [String]? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        struct Request: Encodable {
            let session_id: String
            let max_turns: Int?
            let include_commands: Bool?
            let slot_kinds: [String]?
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "get_snapshot",
            Request(session_id: sessionID, max_turns: maxTurns, include_commands: includeCommands, slot_kinds: slotKinds),
            as: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    /// Raw older timeline slice for `aap.load_older` forwarding.
    public func getTimelineRaw(
        sessionID: String,
        slotID: String? = nil,
        epoch: String? = nil,
        beforeTurnSeq: Int? = nil,
        maxTurns: Int = 20,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        struct Request: Encodable {
            let session_id: String
            let slot_id: String?
            let epoch: String?
            let before_turn_seq: Int?
            let max_turns: Int
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "get_timeline",
            Request(session_id: sessionID, slot_id: slotID, epoch: epoch, before_turn_seq: beforeTurnSeq, max_turns: maxTurns),
            as: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    /// Streams raw AAP `WatchEvent` JSON frames (use `AAPRawWatchEnvelope(raw:)` to read native metadata).
    public func watchRaw(
        sessionID: String,
        maxTurns: Int? = nil,
        includeCommands: Bool? = nil,
        slotKinds: [String]? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> ServerStream<JSONValue> {
        struct Request: Encodable {
            let session_id: String
            let max_turns: Int?
            let include_commands: Bool?
            let slot_kinds: [String]?
        }
        return try await rpc.serverStream(
            AAPServiceName.sessions,
            "watch",
            Request(session_id: sessionID, max_turns: maxTurns, include_commands: includeCommands, slot_kinds: slotKinds),
            of: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    /// Sends a user message. Callers MUST generate `clientMsgID` BEFORE entering any retry closure
    /// so retries reuse the exact same `client_msg_id` for Connector deduplication.
    public func send(
        sessionID: String,
        slotID: String? = nil,
        clientMsgID: String,
        parts: [AAPContentPart],
        command: AAPCommandInvocation? = nil,
        delivery: String = "auto",
        options: CallOptions = CallOptions()
    ) async throws -> AAPSendResult {
        struct Request: Encodable {
            let session_id: String
            let slot_id: String?
            let client_msg_id: String
            let parts: [AAPContentPart]
            let command: AAPCommandInvocation?
            let delivery: String
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "send",
            Request(
                session_id: sessionID,
                slot_id: slotID,
                client_msg_id: clientMsgID,
                parts: parts,
                command: command,
                delivery: delivery
            ),
            as: AAPSendResult.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func cancelQueued(sessionID: String, queueID: String, options: CallOptions = CallOptions()) async throws {
        struct Request: Encodable { let session_id: String; let queue_id: String }
        struct Response: Decodable { let ok: Bool }
        _ = try await rpc.unary(
            AAPServiceName.sessions,
            "cancel_queued",
            Request(session_id: sessionID, queue_id: queueID),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func promoteQueued(
        sessionID: String,
        queueID: String,
        mode: String,
        options: CallOptions = CallOptions()
    ) async throws -> AAPSendResult {
        struct Request: Encodable { let session_id: String; let queue_id: String; let mode: String }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "promote_queued",
            Request(session_id: sessionID, queue_id: queueID, mode: mode),
            as: AAPSendResult.self,
            options: options
        )
    }

    public func interrupt(sessionID: String, slotID: String? = nil, options: CallOptions = CallOptions()) async throws {
        struct Request: Encodable { let session_id: String; let slot_id: String? }
        struct Response: Decodable { let ok: Bool }
        _ = try await rpc.unary(
            AAPServiceName.sessions,
            "interrupt",
            Request(session_id: sessionID, slot_id: slotID),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func setSelections(
        sessionID: String,
        values: [String: JSONValue],
        options: CallOptions = CallOptions()
    ) async throws -> [AAPSelection] {
        struct Request: Encodable { let session_id: String; let values: [String: JSONValue] }
        struct Response: Decodable { let selections: [AAPSelection] }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "set_selections",
            Request(session_id: sessionID, values: values),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        ).selections
    }

    public func interact(
        sessionID: String,
        interactionID: String,
        actionID: String,
        input: JSONValue? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> Bool {
        struct Request: Encodable {
            let session_id: String
            let interaction_id: String
            let action_id: String
            let input: JSONValue?
        }
        struct Response: Decodable { let resolved: Bool }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "interact",
            Request(session_id: sessionID, interaction_id: interactionID, action_id: actionID, input: input),
            as: Response.self,
            options: options
        ).resolved
    }

    public func runAction(
        sessionID: String,
        actionID: String,
        input: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        struct Request: Encodable { let session_id: String; let action_id: String; let input: String? }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "run_action",
            Request(session_id: sessionID, action_id: actionID, input: input),
            as: JSONValue.self,
            options: options
        )
    }

    public func runCommand(
        sessionID: String,
        commandID: String,
        args: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> String? {
        struct Request: Encodable {
            let session_id: String
            let command_id: String
            let args: String?
        }
        struct Response: Decodable {
            let notice: String?
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "run_command",
            Request(session_id: sessionID, command_id: commandID, args: args),
            as: Response.self,
            options: options
        ).notice
    }

    public func getCommands(
        sessionID: String,
        options: CallOptions = CallOptions()
    ) async throws -> [AAPCommand] {
        struct Request: Encodable { let session_id: String }
        struct Response: Decodable { let commands: [AAPCommand] }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "get_commands",
            Request(session_id: sessionID),
            as: Response.self,
            options: CallOptions(idempotent: true).merged(with: options)
        ).commands
    }

    public func getSlotRaw(
        sessionID: String,
        slotID: String,
        maxTurns: Int? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        struct Request: Encodable {
            let session_id: String
            let slot_id: String
            let max_turns: Int?
        }
        return try await rpc.unary(
            AAPServiceName.sessions,
            "get_slot",
            Request(session_id: sessionID, slot_id: slotID, max_turns: maxTurns),
            as: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }

    public func watchSlotRaw(
        sessionID: String,
        slotID: String,
        maxTurns: Int? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> ServerStream<JSONValue> {
        struct Request: Encodable {
            let session_id: String
            let slot_id: String
            let max_turns: Int?
        }
        return try await rpc.serverStream(
            AAPServiceName.sessions,
            "watch_slot",
            Request(session_id: sessionID, slot_id: slotID, max_turns: maxTurns),
            of: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
    }
}
