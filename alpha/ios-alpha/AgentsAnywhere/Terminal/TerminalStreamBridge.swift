// Bridges `aa.native/3` `term.*` messages to real MeshCall `aa.v3.Terminals/attach` bidirectional streams.
// Shared by both `ConversationPanelViewController` (Sheet terminal tab) and `EmbeddedWebPageViewController`
// (Device detail Terminals tab). Zero WebSockets inside WebView; all PTY frames flow over the pooled tunnel.
//
// Lifecycle is driven strictly by Cordis-Lite `Scope`:
// - Bound to the host's `bridgeScope` (and rebound whenever `accountScope` rotates).
// - Each active `terminalID` owns a child `terminalScope` via `ScopedKeyedRegistry<String>`:
//   the PTY read loop runs in `terminalScope.launch`, and duplex teardown (`closeSend()` + `cancel()`)
//   is registered as a `terminalScope.effect` so replacement, `detach`, `detachAll`, `bridgeScope`
//   disposal, or parent `accountScope` disposal deterministically closes every duplex with zero leaks.

import AAClientCore
import Foundation
import MeshCall

@MainActor
final class TerminalStreamBridge {
    private final class Session {
        let terminalID: String
        let scope: Scope
        var duplex: DuplexCall<TerminalInputFrame, TerminalOutputFrame>?
        var pendingInputs: [JSONValue] = []

        init(terminalID: String, scope: Scope) {
            self.terminalID = terminalID
            self.scope = scope
        }
    }

    private var bridgeScope: Scope?
    private nonisolated(unsafe) var bridgeAbortDisposable: Disposable?
    private let terminalScopes = ScopedKeyedRegistry<String>()
    private var sessions: [String: Session] = [:]
    var onActiveTerminalsChanged: ((Bool) -> Void)?
    var onTerminalAttached: (() -> Void)?

    var hasActiveTerminals: Bool {
        !sessions.isEmpty
    }

    init(bridgeScope: Scope? = nil) {
        self.bridgeScope = bridgeScope
        if let bridgeScope {
            observeBridgeScopeAbort(bridgeScope)
        }
    }

    deinit {
        bridgeAbortDisposable?()
        terminalScopes.disposeAll()
    }

    /// Rebinds this bridge to a new host `bridgeScope` (for example after an account switch).
    /// Passing `nil` detaches all sessions and leaves the bridge inert until a live scope binds.
    func rebind(bridgeScope nextScope: Scope?) {
        guard bridgeScope !== nextScope else { return }
        bridgeAbortDisposable?()
        bridgeAbortDisposable = nil
        detachAll()
        bridgeScope = nextScope
        if let nextScope {
            observeBridgeScopeAbort(nextScope)
        }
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
        if let session = sessions.removeValue(forKey: terminalID) {
            session.pendingInputs.removeAll()
            session.duplex = nil
        }
        terminalScopes.dispose(for: terminalID)
        if wasActive && sessions.isEmpty {
            onActiveTerminalsChanged?(false)
        }
    }

    func detachAll() {
        let wasActive = !sessions.isEmpty
        for session in sessions.values {
            session.pendingInputs.removeAll()
            session.duplex = nil
        }
        sessions.removeAll()
        terminalScopes.disposeAll()
        if wasActive {
            onActiveTerminalsChanged?(false)
        }
    }

    private func observeBridgeScopeAbort(_ scope: Scope) {
        bridgeAbortDisposable?()
        bridgeAbortDisposable = scope.onAbort { [weak self] in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    self?.handleBridgeScopeAborted(scope)
                }
            } else {
                Task { @MainActor [weak self] in
                    self?.handleBridgeScopeAborted(scope)
                }
            }
        }
    }

    private func handleBridgeScopeAborted(_ disposedScope: Scope) {
        guard bridgeScope === disposedScope else { return }
        detachAll()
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
            existing.pendingInputs.removeAll()
            existing.duplex = nil
        }
        guard let bridgeScope, !bridgeScope.isDisposed,
              let termScope = terminalScopes.replace(
                  for: terminalID,
                  under: bridgeScope,
                  name: "terminal:\(terminalID)"
              ) else {
            if wasActive && sessions.isEmpty {
                onActiveTerminalsChanged?(false)
            }
            return
        }

        let session = Session(terminalID: terminalID, scope: termScope)
        sessions[terminalID] = session
        if !wasActive {
            onActiveTerminalsChanged?(true)
        }

        _ = try? termScope.launch { @MainActor [weak self] in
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
                    guard !Task.isCancelled, !termScope.isDisposed else { return }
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

                guard !Task.isCancelled, !termScope.isDisposed else {
                    try? await call.closeSend()
                    await call.cancel()
                    return
                }

                session.duplex = call
                termScope.effect {
                    try? await call.closeSend()
                    await call.cancel()
                }

                // Flush any input/resize frames queued while the duplex stream was opening.
                let queued = session.pendingInputs
                session.pendingInputs.removeAll()
                for item in queued {
                    guard !Task.isCancelled, !termScope.isDisposed else { break }
                    try? await call.send(item)
                }

                for try await frame in call {
                    if Task.isCancelled || termScope.isDisposed { break }
                    if let translated = TerminalWireFrameMapper.inboundBridgeFrame(
                        from: frame,
                        terminalID: terminalID,
                        nowISO: ISO8601DateFormatter().string(from: Date())
                    ) {
                        send(.termFrame(type: translated.type, payload: translated.payload))
                    }
                }

                if !Task.isCancelled && !termScope.isDisposed {
                    send(.termFrame(type: "term.closed", payload: [
                        "terminal_id": .string(terminalID),
                        "fatal": .bool(false),
                    ]))
                }
            } catch {
                if !Task.isCancelled && !termScope.isDisposed {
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
                session.duplex = nil
                self.sessions.removeValue(forKey: terminalID)
                self.terminalScopes.dispose(for: terminalID)
                if self.sessions.isEmpty {
                    self.onActiveTerminalsChanged?(false)
                }
            }
        }
    }

    private func sendInput(_ frame: JSONValue, to terminalID: String) {
        guard let session = sessions[terminalID], !session.scope.isDisposed else { return }
        if let duplex = session.duplex {
            _ = try? session.scope.launch {
                try? await duplex.send(frame)
            }
        } else if session.pendingInputs.count < 64 {
            session.pendingInputs.append(frame)
        }
    }
}
