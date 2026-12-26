// Unified `aa.native/3` Channel-2 transport proxy dispatcher (pure Swift, zero UIKit dependency,
// symmetric with Android `:core/bridge/BridgeTransportDispatcher.kt`).
//
// Two-tier `Scope` lifecycle:
// - `bridgeScope` owns long-lived terminal sessions (survives main-route switches); disposing
//   `bridgeScope` or its parent `accountScope` cascades teardown to `routeScope`, every in-flight
//   RPC/stream/HTTP request, and fires `onDisposeTerminals` once.
// - Internal child `routeScope = bridgeScope.fork("route")` owns per-route `rpc.unary`,
//   `rpc.stream.*`, and `http.request` tasks; `resetRouteScope()` atomically cancels old-route
//   work without disturbing active terminals.

import Foundation
import MeshCall

public final class BridgeTransportDispatcher: BridgeTransportDomain, @unchecked Sendable {
    public typealias UnaryInvoker = @Sendable (
        _ deviceID: String,
        _ service: String,
        _ method: String,
        _ payload: JSONValue
    ) async throws -> JSONValue

    public typealias StreamOpener = @Sendable (
        _ deviceID: String,
        _ service: String,
        _ method: String,
        _ payload: JSONValue
    ) async throws -> AsyncThrowingStream<JSONValue, any Error>

    public typealias StreamErrorClassifier = @Sendable (
        _ deviceID: String,
        _ error: any Error
    ) async -> any Error

    public typealias HTTPProxier = @Sendable (
        _ method: String,
        _ relativePath: String,
        _ headers: [String: String],
        _ body: Data?
    ) async throws -> ProxiedHTTPResponse

    public typealias HTTPBlobRegistrar = @Sendable (
        _ data: Data,
        _ mimeType: String
    ) -> String

    public typealias UnarySuccessHook = @Sendable (
        _ deviceID: String,
        _ service: String,
        _ method: String,
        _ payload: JSONValue,
        _ result: JSONValue
    ) -> Void

    public static let httpBlobBypassThresholdBytes = 64 * 1024

    private enum SlotKind {
        case unary
        case stream
        case http
    }

    private final class TrackedSlot {
        let token: UUID
        let ownerScope: Scope
        var task: Task<Void, Never>?
        var cancelled: Bool = false

        init(token: UUID, ownerScope: Scope) {
            self.token = token
            self.ownerScope = ownerScope
        }
    }

    private let bridgeScope: Scope
    private let sendToWeb: @Sendable (NativeToWebMessage) -> Void
    private let invokeUnary: UnaryInvoker
    private let openStream: StreamOpener
    private let classifyStreamError: StreamErrorClassifier?
    private let proxyHTTP: HTTPProxier
    private let registerHTTPBlob: HTTPBlobRegistrar?
    private let onUnarySuccess: UnarySuccessHook?
    private let onDisposeTerminals: (@Sendable () -> Void)?

    private let lock = NSLock()
    private var routeScope: Scope?
    private var activeUnaryRPCs: [String: TrackedSlot] = [:]
    private var activeStreams: [String: TrackedSlot] = [:]
    private var activeHTTPRequests: [String: TrackedSlot] = [:]
    private var terminalsDisposed = false

    public init(
        bridgeScope: Scope,
        sendToWeb: @escaping @Sendable (NativeToWebMessage) -> Void,
        invokeUnary: @escaping UnaryInvoker,
        openStream: @escaping StreamOpener,
        classifyStreamError: StreamErrorClassifier? = nil,
        proxyHTTP: @escaping HTTPProxier,
        registerHTTPBlob: HTTPBlobRegistrar? = nil,
        onUnarySuccess: UnarySuccessHook? = nil,
        onDisposeTerminals: (@Sendable () -> Void)? = nil
    ) {
        self.bridgeScope = bridgeScope
        self.sendToWeb = sendToWeb
        self.invokeUnary = invokeUnary
        self.openStream = openStream
        self.classifyStreamError = classifyStreamError
        self.proxyHTTP = proxyHTTP
        self.registerHTTPBlob = registerHTTPBlob
        self.onUnarySuccess = onUnarySuccess
        self.onDisposeTerminals = onDisposeTerminals
        self.routeScope = bridgeScope.isDisposed ? nil : (try? bridgeScope.fork("route"))

        bridgeScope.onAbort { [weak self] in
            self?.cancelAll(includeTerminals: true)
        }
        bridgeScope.effect { [weak self] in
            self?.cancelAll(includeTerminals: true)
        }
    }

    public convenience init(
        bridgeScope: Scope,
        tunnels: DeviceTunnelPool,
        auth: AuthSession,
        sendToWeb: @escaping @Sendable (NativeToWebMessage) -> Void,
        registerHTTPBlob: HTTPBlobRegistrar? = nil,
        onUnarySuccess: UnarySuccessHook? = nil,
        onDisposeTerminals: (@Sendable () -> Void)? = nil
    ) {
        self.init(
            bridgeScope: bridgeScope,
            sendToWeb: sendToWeb,
            invokeUnary: { deviceID, service, method, payload in
                try await tunnels.invokeWhitelistedUnary(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
            },
            openStream: { deviceID, service, method, payload in
                let stream = try await tunnels.openWhitelistedServerStream(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
                return AsyncThrowingStream { continuation in
                    let pump = try? bridgeScope.launch {
                        do {
                            for try await item in stream {
                                if Task.isCancelled { break }
                                continuation.yield(item)
                            }
                            continuation.finish()
                        } catch {
                            continuation.finish(throwing: error)
                        }
                    }
                    if pump == nil {
                        continuation.finish(throwing: CancellationError())
                        return
                    }
                    continuation.onTermination = { _ in
                        pump?.cancel()
                    }
                }
            },
            classifyStreamError: { deviceID, error in
                await tunnels.classifyStreamError(deviceID: deviceID, error: error)
            },
            proxyHTTP: { method, path, headers, body in
                try await auth.authenticatedProxyRequest(
                    method: method,
                    relativePath: path,
                    headers: headers,
                    body: body
                )
            },
            registerHTTPBlob: registerHTTPBlob,
            onUnarySuccess: onUnarySuccess,
            onDisposeTerminals: onDisposeTerminals
        )
    }

    /// Atomically replaces the child `routeScope`, cancelling all in-flight `rpc.unary`,
    /// `rpc.stream.*`, and `http.request` tasks from the previous route while keeping long-lived
    /// terminals owned by `bridgeScope` untouched (never invokes `onDisposeTerminals`).
    public func resetRouteScope() {
        let (previousRoute, tasksToCancel): (Scope?, [Task<Void, Never>]) = lock.withLock {
            let prev = routeScope
            routeScope = nil
            guard let prev else { return (nil, []) }
            var cancelled: [Task<Void, Never>] = []
            cancelled.append(contentsOf: drainSlotsLocked(from: &activeUnaryRPCs, matching: prev))
            cancelled.append(contentsOf: drainSlotsLocked(from: &activeStreams, matching: prev))
            cancelled.append(contentsOf: drainSlotsLocked(from: &activeHTTPRequests, matching: prev))
            return (prev, cancelled)
        }

        for task in tasksToCancel {
            task.cancel()
        }
        previousRoute?.disposeAsync()

        if !bridgeScope.isDisposed, let replacement = try? bridgeScope.fork("route") {
            let keep: Bool = lock.withLock {
                if routeScope == nil && !bridgeScope.isDisposed {
                    routeScope = replacement
                    return true
                }
                return false
            }
            if !keep {
                replacement.disposeAsync()
            }
        }
    }

    /// Cancels every tracked in-flight request and disposes the active `routeScope`.
    /// When `includeTerminals` is `true`, invokes `onDisposeTerminals` at most once.
    public func cancelAll(includeTerminals: Bool = false) {
        let (previousRoute, tasksToCancel, shouldFireTerminals): (Scope?, [Task<Void, Never>], Bool) = lock.withLock {
            let prev = routeScope
            routeScope = nil
            var tasks: [Task<Void, Never>] = []
            tasks.append(contentsOf: drainAllSlotsLocked(from: &activeUnaryRPCs))
            tasks.append(contentsOf: drainAllSlotsLocked(from: &activeStreams))
            tasks.append(contentsOf: drainAllSlotsLocked(from: &activeHTTPRequests))
            let fireTerminals = includeTerminals && !terminalsDisposed
            if fireTerminals {
                terminalsDisposed = true
            }
            return (prev, tasks, fireTerminals)
        }

        for task in tasksToCancel {
            task.cancel()
        }
        previousRoute?.disposeAsync()
        if shouldFireTerminals {
            onDisposeTerminals?()
        }
    }

    /// Handles `aa.native/3` Channel-2 transport proxy messages.
    /// Returns `true` if handled, `false` for non-transport messages (UI overlays, navigation, `term.*`, etc.).
    @discardableResult
    public func handle(_ message: WebToNativeMessage) -> Bool {
        switch message {
        case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
            dispatchRPCUnary(reqID: reqID, deviceID: deviceID, service: service, method: method, payload: payload)
            return true

        case .rpcUnaryCancel(let id):
            cancelTrackedSlot(kind: .unary, id: id)
            return true

        case .rpcStreamOpen(let streamID, let deviceID, let service, let method, let payload):
            dispatchRPCStreamOpen(streamID: streamID, deviceID: deviceID, service: service, method: method, payload: payload)
            return true

        case .rpcStreamCancel(let streamID):
            cancelTrackedSlot(kind: .stream, id: streamID)
            return true

        case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
            dispatchHTTPRequest(reqID: reqID, method: method, path: path, headers: headers, bodyBase64: bodyBase64)
            return true

        case .httpCancel(let id):
            cancelTrackedSlot(kind: .http, id: id)
            return true

        default:
            return false
        }
    }

    public static func isBinaryContentType(_ contentType: String) -> Bool {
        let lower = contentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return false }
        return lower.hasPrefix("image/")
            || lower.hasPrefix("audio/")
            || lower.hasPrefix("video/")
            || lower == "application/pdf"
            || lower == "application/octet-stream"
            || lower == "application/zip"
    }

    // MARK: - Dispatch Handlers

    private func dispatchRPCUnary(
        reqID: String,
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue
    ) {
        guard DeviceBusinessServices.isAllowed(service) else {
            if !bridgeScope.isDisposed {
                sendToWeb(.rpcUnaryResult(
                    reqID: reqID,
                    ok: false,
                    data: nil,
                    errorCode: "permission_denied",
                    errorMessage: "Service \(service) is not permitted over the mobile bridge"
                ))
            }
            return
        }

        launchTrackedRouteTask(kind: .unary, id: reqID) { [weak self] ownerScope in
            guard let self else { return }
            do {
                let result = try await invokeUnary(deviceID, service, method, payload)
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                onUnarySuccess?(deviceID, service, method, payload, result)
                emitIfActive(
                    ownerScope,
                    .rpcUnaryResult(reqID: reqID, ok: true, data: result, errorCode: nil, errorMessage: nil)
                )
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                let mapped = BridgeErrorMapper.wireError(for: error)
                emitIfActive(
                    ownerScope,
                    .rpcUnaryResult(
                        reqID: reqID,
                        ok: false,
                        data: nil,
                        errorCode: mapped.code,
                        errorMessage: mapped.message
                    )
                )
            }
        }
    }

    private func dispatchRPCStreamOpen(
        streamID: String,
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue
    ) {
        guard DeviceBusinessServices.isAllowed(service) else {
            if !bridgeScope.isDisposed {
                sendToWeb(.rpcStreamClose(
                    streamID: streamID,
                    errorCode: "permission_denied",
                    errorMessage: "Service \(service) is not permitted over the mobile bridge"
                ))
            }
            return
        }

        launchTrackedRouteTask(kind: .stream, id: streamID) { [weak self] ownerScope in
            guard let self else { return }
            do {
                let stream = try await openStream(deviceID, service, method, payload)
                for try await item in stream {
                    guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                    emitIfActive(ownerScope, .rpcStreamFrame(streamID: streamID, item: item))
                }
                emitIfActive(ownerScope, .rpcStreamClose(streamID: streamID, errorCode: nil, errorMessage: nil))
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                let classified: any Error = if let classifyStreamError {
                    await classifyStreamError(deviceID, error)
                } else {
                    error
                }
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                let mapped = BridgeErrorMapper.wireError(for: classified)
                emitIfActive(
                    ownerScope,
                    .rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message)
                )
            }
        }
    }

    private func dispatchHTTPRequest(
        reqID: String,
        method: String,
        path: String,
        headers: [String: String],
        bodyBase64: String?
    ) {
        launchTrackedRouteTask(kind: .http, id: reqID) { [weak self] ownerScope in
            guard let self else { return }
            do {
                let bodyData: Data?
                if let bodyBase64 {
                    guard let decoded = Data(base64Encoded: bodyBase64) else {
                        emitIfActive(ownerScope, .httpResponse(
                            reqID: reqID,
                            status: 400,
                            headers: [:],
                            bodyBase64: "",
                            bodyBlobURL: nil,
                            error: "Invalid body_base64"
                        ))
                        return
                    }
                    bodyData = decoded
                } else {
                    bodyData = nil
                }

                let resp = try await proxyHTTP(method, path, headers, bodyData)
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }

                let rawContentType = resp.headers.first { $0.key.lowercased() == "content-type" }?.value ?? ""
                let normalizedMime = rawContentType
                    .split(separator: ";", maxSplits: 1)
                    .first?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let shouldBypassToBlob = registerHTTPBlob != nil
                    && !resp.body.isEmpty
                    && (resp.body.count >= Self.httpBlobBypassThresholdBytes || Self.isBinaryContentType(normalizedMime))

                if shouldBypassToBlob, let registerHTTPBlob {
                    let mime = normalizedMime.isEmpty ? "application/octet-stream" : normalizedMime
                    let blobURL = registerHTTPBlob(resp.body, mime)
                    emitIfActive(ownerScope, .httpResponse(
                        reqID: reqID,
                        status: resp.status,
                        headers: resp.headers,
                        bodyBase64: "",
                        bodyBlobURL: blobURL,
                        error: nil
                    ))
                } else {
                    emitIfActive(ownerScope, .httpResponse(
                        reqID: reqID,
                        status: resp.status,
                        headers: resp.headers,
                        bodyBase64: resp.body.base64EncodedString(),
                        bodyBlobURL: nil,
                        error: nil
                    ))
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, !ownerScope.isDisposed else { return }
                let mapped = BridgeErrorMapper.wireError(for: error)
                emitIfActive(ownerScope, .httpResponse(
                    reqID: reqID,
                    status: 0,
                    headers: [:],
                    bodyBase64: "",
                    bodyBlobURL: nil,
                    error: mapped.message
                ))
            }
        }
    }

    // MARK: - Scoped Task Tracking (Race-Safe & Lock-Order Free)

    private func ensureRouteScope() -> Scope? {
        if let existing: Scope = lock.withLock({
            if let current = routeScope, !current.isDisposed {
                return current
            }
            return nil
        }) {
            return existing
        }
        guard !bridgeScope.isDisposed, let created = try? bridgeScope.fork("route") else {
            return nil
        }
        let chosen: Scope? = lock.withLock {
            if let current = routeScope, !current.isDisposed {
                return current
            }
            if bridgeScope.isDisposed {
                return nil
            }
            routeScope = created
            return created
        }
        if chosen !== created {
            created.disposeAsync()
        }
        return chosen
    }

    private func launchTrackedRouteTask(
        kind: SlotKind,
        id: String,
        operation: @escaping @Sendable (Scope) async -> Void
    ) {
        guard let targetScope = ensureRouteScope(), !targetScope.isDisposed else { return }

        let token = UUID()
        let slot = TrackedSlot(token: token, ownerScope: targetScope)
        let replacedTask: Task<Void, Never>? = lock.withLock {
            guard !targetScope.isDisposed else { return nil }
            let previous = swapSlotLocked(kind: kind, id: id, newSlot: slot)
            previous?.cancelled = true
            return previous?.task
        }
        replacedTask?.cancel()

        guard !targetScope.isDisposed else {
            removeSlotIfMatching(kind: kind, id: id, token: token)
            return
        }

        let launched: Task<Void, Never>? = try? targetScope.launch { [weak self] in
            defer {
                self?.removeSlotIfMatching(kind: kind, id: id, token: token)
            }
            await operation(targetScope)
        }

        guard let launched else {
            removeSlotIfMatching(kind: kind, id: id, token: token)
            return
        }

        let shouldCancelImmediately: Bool = lock.withLock {
            if slot.cancelled || targetScope.isDisposed || currentSlotLocked(kind: kind, id: id)?.token != token {
                removeSlotIfMatchingLocked(kind: kind, id: id, token: token)
                return true
            }
            slot.task = launched
            return false
        }
        if shouldCancelImmediately {
            launched.cancel()
        }
    }

    private func cancelTrackedSlot(kind: SlotKind, id: String) {
        let taskToCancel: Task<Void, Never>? = lock.withLock {
            let removed = removeSlotLocked(kind: kind, id: id)
            removed?.cancelled = true
            return removed?.task
        }
        taskToCancel?.cancel()
    }

    private func emitIfActive(_ ownerScope: Scope, _ message: NativeToWebMessage) {
        guard !Task.isCancelled, !ownerScope.isDisposed else { return }
        sendToWeb(message)
    }

    private func removeSlotIfMatching(kind: SlotKind, id: String, token: UUID) {
        lock.withLock {
            removeSlotIfMatchingLocked(kind: kind, id: id, token: token)
        }
    }

    private func currentSlotLocked(kind: SlotKind, id: String) -> TrackedSlot? {
        switch kind {
        case .unary: return activeUnaryRPCs[id]
        case .stream: return activeStreams[id]
        case .http: return activeHTTPRequests[id]
        }
    }

    private func swapSlotLocked(kind: SlotKind, id: String, newSlot: TrackedSlot) -> TrackedSlot? {
        switch kind {
        case .unary: return activeUnaryRPCs.updateValue(newSlot, forKey: id)
        case .stream: return activeStreams.updateValue(newSlot, forKey: id)
        case .http: return activeHTTPRequests.updateValue(newSlot, forKey: id)
        }
    }

    private func removeSlotLocked(kind: SlotKind, id: String) -> TrackedSlot? {
        switch kind {
        case .unary: return activeUnaryRPCs.removeValue(forKey: id)
        case .stream: return activeStreams.removeValue(forKey: id)
        case .http: return activeHTTPRequests.removeValue(forKey: id)
        }
    }

    private func removeSlotIfMatchingLocked(kind: SlotKind, id: String, token: UUID) {
        switch kind {
        case .unary:
            if activeUnaryRPCs[id]?.token == token { activeUnaryRPCs.removeValue(forKey: id) }
        case .stream:
            if activeStreams[id]?.token == token { activeStreams.removeValue(forKey: id) }
        case .http:
            if activeHTTPRequests[id]?.token == token { activeHTTPRequests.removeValue(forKey: id) }
        }
    }

    private func drainSlotsLocked(from map: inout [String: TrackedSlot], matching scope: Scope) -> [Task<Void, Never>] {
        var tasks: [Task<Void, Never>] = []
        let keys = map.compactMap { key, slot in slot.ownerScope === scope ? key : nil }
        for key in keys {
            if let slot = map.removeValue(forKey: key) {
                slot.cancelled = true
                if let task = slot.task { tasks.append(task) }
            }
        }
        return tasks
    }

    private func drainAllSlotsLocked(from map: inout [String: TrackedSlot]) -> [Task<Void, Never>] {
        var tasks: [Task<Void, Never>] = []
        for slot in map.values {
            slot.cancelled = true
            if let task = slot.task { tasks.append(task) }
        }
        map.removeAll()
        return tasks
    }
}
