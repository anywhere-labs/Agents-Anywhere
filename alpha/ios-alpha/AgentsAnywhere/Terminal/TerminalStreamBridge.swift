// Bridges `aa.native/3` `term.*` messages to real MeshCall `aa.v3.Terminals/attach` bidirectional streams.
// Shared by both `ConversationPanelViewController` (Sheet terminal tab) and `EmbeddedWebPageViewController`
// (Device detail Terminals tab). Zero WebSockets inside WebView; all PTY frames flow over the pooled tunnel.

import AAClientCore
import Foundation
import MeshCall

@MainActor
final class TerminalStreamBridge {
    private nonisolated final class CleanupToken: @unchecked Sendable {
        private let lock = NSLock()
        private var task: Task<Void, Never>?
        private var duplex: DuplexCall<TerminalInputFrame, TerminalOutputFrame>?

        func setTask(_ task: Task<Void, Never>) {
            lock.withLock { self.task = task }
        }

        func setDuplex(_ duplex: DuplexCall<TerminalInputFrame, TerminalOutputFrame>?) {
            lock.withLock { self.duplex = duplex }
        }

        func cancel() {
            let (t, d) = lock.withLock { () -> (Task<Void, Never>?, DuplexCall<TerminalInputFrame, TerminalOutputFrame>?) in
                defer {
                    self.task = nil
                    self.duplex = nil
                }
                return (self.task, self.duplex)
            }
            t?.cancel()
            if let d {
                Task.detached {
                    try? await d.closeSend()
                    await d.cancel()
                }
            }
        }

        deinit {
            cancel()
        }
    }

    private final class Session {
        let terminalID: String
        let cleanup = CleanupToken()
        var duplex: DuplexCall<TerminalInputFrame, TerminalOutputFrame>? {
            didSet { cleanup.setDuplex(duplex) }
        }
        var pendingInputs: [JSONValue] = []
        var task: Task<Void, Never>? {
            didSet {
                if let task { cleanup.setTask(task) }
            }
        }
        var detachedLocally = false

        init(terminalID: String) {
            self.terminalID = terminalID
        }
    }

    private var sessions: [String: Session] = [:]
    var onActiveTerminalsChanged: ((Bool) -> Void)?
    var onTerminalAttached: (() -> Void)?

    var hasActiveTerminals: Bool {
        !sessions.isEmpty
    }

    func handle(
        type: String,
        raw: JSONValue,
        defaultDeviceID: String?,
        tunnels: DeviceTunnelPool,
        send: @escaping (NativeToWebMessage) -> Void
    ) {
        guard let terminalID = raw["terminal_id"]?.stringValue ?? raw["id"]?.stringValue, !terminalID.isEmpty else {
            return
        }

        switch type {
        case "term.attach":
            guard let deviceID = raw["device_id"]?.stringValue ?? defaultDeviceID, !deviceID.isEmpty else {
                send(.termFrame(type: "term.closed", payload: [
                    "terminal_id": .string(terminalID),
                    "fatal": .bool(true),
                    "error_code": .string("invalid_argument"),
                    "error_message": .string("缺少 device_id"),
                ]))
                return
            }
            let rawCols = TerminalWireFrameMapper.intValue(raw["cols"])
            let rawRows = TerminalWireFrameMapper.intValue(raw["rows"])
            let rawResume = TerminalWireFrameMapper.intValue(raw["resume_seq"])
            let safeCols = rawCols.flatMap { (1...1000).contains($0) ? $0 : nil }
            let safeRows = rawRows.flatMap { (1...1000).contains($0) ? $0 : nil }
            let safeResume = rawResume.flatMap { $0 >= 0 ? $0 : nil }
            let rawMode = raw["mode"]?.stringValue
            let safeMode = (rawMode == "control" || rawMode == "view") ? rawMode : nil
            onTerminalAttached?()
            attach(
                terminalID: terminalID,
                deviceID: deviceID,
                mode: safeMode,
                cols: safeCols,
                rows: safeRows,
                resumeSeq: safeResume,
                label: raw["label"]?.stringValue ?? "iOS",
                tunnels: tunnels,
                send: send
            )

        case "term.input", "term.resize", "term.claim", "term.release":
            if let mapped = TerminalWireFrameMapper.outboundConnectorFrame(type: type, raw: raw) {
                sendInput(mapped, to: terminalID)
            }

        case "term.detach":
            detach(terminalID: terminalID)

        default:
            break
        }
    }

    func detach(terminalID: String) {
        let wasActive = !sessions.isEmpty
        guard let session = sessions.removeValue(forKey: terminalID) else { return }
        session.detachedLocally = true
        session.pendingInputs.removeAll()
        session.task?.cancel()
        let duplex = session.duplex
        session.duplex = nil
        if let duplex {
            Task {
                try? await duplex.closeSend()
                await duplex.cancel()
            }
        }
        if wasActive && sessions.isEmpty {
            onActiveTerminalsChanged?(false)
        }
    }

    func detachAll() {
        let ids = Array(sessions.keys)
        for id in ids {
            detach(terminalID: id)
        }
    }

    private func attach(
        terminalID: String,
        deviceID: String,
        mode: String?,
        cols: Int?,
        rows: Int?,
        resumeSeq: Int?,
        label: String,
        tunnels: DeviceTunnelPool,
        send: @escaping (NativeToWebMessage) -> Void
    ) {
        let wasActive = !sessions.isEmpty
        if let existing = sessions.removeValue(forKey: terminalID) {
            existing.detachedLocally = true
            existing.pendingInputs.removeAll()
            existing.task?.cancel()
            let duplex = existing.duplex
            existing.duplex = nil
            if let duplex {
                Task {
                    try? await duplex.closeSend()
                    await duplex.cancel()
                }
            }
        }
        let session = Session(terminalID: terminalID)
        sessions[terminalID] = session
        if !wasActive {
            onActiveTerminalsChanged?(true)
        }

        session.task = Task { [weak self] in
            var activeTunnel: DeviceTunnelPool.PooledTunnel?
            do {
                let call: DuplexCall<TerminalInputFrame, TerminalOutputFrame>
                do {
                    let pooled = try await tunnels.tunnel(for: deviceID)
                    activeTunnel = pooled
                    let client = TerminalsClient(pooled.rpc, instance: deviceID)
                    call = try await client.attach(
                        terminalID: terminalID,
                        mode: mode,
                        cols: cols,
                        rows: rows,
                        resumeSeq: resumeSeq,
                        label: label
                    )
                } catch {
                    let classified = await tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    if classified is PairingError {
                        throw classified
                    }
                    let mapped = BridgeErrorMapper.wireError(for: classified)
                    if mapped.code == "unauthenticated" || mapped.code == "unavailable" {
                        let fresh = try await tunnels.tunnel(for: deviceID, forceRefresh: true)
                        activeTunnel = fresh
                        let client = TerminalsClient(fresh.rpc, instance: deviceID)
                        call = try await client.attach(
                            terminalID: terminalID,
                            mode: mode,
                            cols: cols,
                            rows: rows,
                            resumeSeq: resumeSeq,
                            label: label
                        )
                    } else {
                        throw classified
                    }
                }
                guard !Task.isCancelled, !session.detachedLocally else {
                    await call.cancel()
                    return
                }
                session.duplex = call

                // Flush any input/resize frames queued while the duplex stream was opening.
                let queued = session.pendingInputs
                session.pendingInputs.removeAll()
                for item in queued {
                    try? await call.send(item)
                }

                for try await frame in call {
                    if Task.isCancelled || session.detachedLocally { break }
                    if let translated = TerminalWireFrameMapper.inboundBridgeFrame(from: frame, terminalID: terminalID) {
                        send(.termFrame(type: translated.type, payload: translated.payload))
                    }
                }

                if !session.detachedLocally {
                    send(.termFrame(type: "term.closed", payload: [
                        "terminal_id": .string(terminalID),
                        "fatal": .bool(false),
                    ]))
                }
            } catch {
                if !session.detachedLocally {
                    let classified = await tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    let mapped = BridgeErrorMapper.wireError(for: classified)
                    let fatal = mapped.code == "permission_denied"
                        || mapped.code == "not_found"
                        || mapped.code == "unauthenticated"
                        || mapped.code == "e2e_not_paired"
                        || mapped.code == "e2e_required_locally"
                        || mapped.code == "tunnel_revoked"
                        || mapped.code == "device_pub_mismatch"
                    let snapshotNext = mapped.code == "resource_exhausted"
                    send(.termFrame(type: "term.closed", payload: [
                        "terminal_id": .string(terminalID),
                        "fatal": .bool(fatal),
                        "snapshot_next": .bool(snapshotNext),
                        "error_code": .string(mapped.code),
                        "error_message": .string(mapped.message),
                    ]))
                }
            }

            if let self, self.sessions[terminalID] === session {
                self.sessions.removeValue(forKey: terminalID)
                if self.sessions.isEmpty {
                    self.onActiveTerminalsChanged?(false)
                }
            }
        }
    }

    private func sendInput(_ frame: JSONValue, to terminalID: String) {
        guard let session = sessions[terminalID], !session.detachedLocally else { return }
        if let duplex = session.duplex {
            Task {
                try? await duplex.send(frame)
            }
        } else if session.pendingInputs.count < 64 {
            session.pendingInputs.append(frame)
        }
    }
}
