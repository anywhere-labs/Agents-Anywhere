// Standard `MeshCallRPC` facade backed by a pooled `DeviceTunnelPool` for a single `deviceID`
// (isomorphic with Web `createTunnelDeviceRpc` and Android `TunnelDeviceRpc`).
//
// Invariants:
// - Single-flight handshake isolation: awaiting `pool.tunnel(for:)` uses a caller-cancellable
//   one-shot gate so cancelling Caller #1 wakes Caller #1 immediately with `CancellationError`
//   without aborting the shared single-flight handshake for Caller #2.
// - Unary calls enforce `DeviceBusinessServices.isPostDispatchRetrySafe`, preserving anti-downgrade
//   `PairingError`s and zero-retry `client_revoked` eviction.
// - `serverStream` and `duplex` transparently refresh an expired pooled tunnel once if opening
//   fails with a refreshable transport error before streaming begins.

import Foundation
import MeshCall

public final class TunnelDeviceRPC: MeshCallRPC, @unchecked Sendable {
    private let pool: DeviceTunnelPool
    public let deviceID: String
    private let defaultOptions: CallOptions

    public init(
        pool: DeviceTunnelPool,
        deviceID: String,
        defaultOptions: CallOptions = CallOptions()
    ) {
        self.pool = pool
        self.deviceID = deviceID
        self.defaultOptions = defaultOptions
    }

    public func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        TunnelDeviceRPC(
            pool: pool,
            deviceID: deviceID,
            defaultOptions: defaultOptions.merged(with: options)
        )
    }

    public func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let merged = resolveOptions(options)
        let payloadForPolicy: JSONValue? = (service == AAPServiceName.sessions && method == "send")
            ? (try? JSONValue(encoding: request))
            : nil
        let preDispatchOnly = !DeviceBusinessServices.isPostDispatchRetrySafe(
            service: service,
            method: method,
            payload: payloadForPolicy,
            options: merged
        )
        return try await withCancellableTunnel(preDispatchOnly: preDispatchOnly) { pooled in
            try await pooled.rpc.unary(service, method, request, as: responseType, options: merged)
        }
    }

    public func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        let merged = resolveOptions(options)
        return try await withCancellableTunnel(preDispatchOnly: false) { pooled in
            try await pooled.rpc.serverStream(service, method, request, of: itemType, options: merged)
        }
    }

    public func clientStream<
        Request: Encodable & Sendable,
        Items: AsyncSequence & Sendable,
        Response: Decodable & Sendable
    >(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        let merged = resolveOptions(options)
        return try await withCancellableTunnel(preDispatchOnly: true) { pooled in
            try await pooled.rpc.clientStream(service, method, request, items: items, as: responseType, options: merged)
        }
    }

    public func duplex<
        Request: Encodable & Sendable,
        Input: Encodable & Sendable,
        Output: Decodable & Sendable
    >(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        let merged = resolveDuplexOptions(options)
        return try await withCancellableTunnel(preDispatchOnly: true) { pooled in
            try await pooled.rpc.duplex(service, method, request, input: input, output: output, options: merged)
        }
    }

    private func resolveOptions(_ callOptions: CallOptions) -> CallOptions {
        var merged = defaultOptions.merged(with: callOptions)
        if merged.instance == nil {
            merged.instance = deviceID
        }
        return merged
    }

    private func resolveDuplexOptions(_ callOptions: DuplexCallOptions) -> DuplexCallOptions {
        let mergedMetadata = defaultOptions.metadata.merging(callOptions.metadata) { _, new in new }
        return DuplexCallOptions(
            timeout: callOptions.timeout ?? defaultOptions.timeout,
            idleTimeout: callOptions.idleTimeout ?? defaultOptions.idleTimeout,
            metadata: mergedMetadata,
            instance: callOptions.instance ?? defaultOptions.instance ?? deviceID
        )
    }

    private func acquireTunnel() async throws -> DeviceTunnelPool.PooledTunnel {
        try await awaitWithCallerCancellation(on: pool.connectScope) { [pool, deviceID] in
            try await pool.tunnel(for: deviceID)
        }
    }

    private func withCancellableTunnel<T: Sendable>(
        preDispatchOnly: Bool,
        operation: @Sendable (DeviceTunnelPool.PooledTunnel) async throws -> T
    ) async throws -> T {
        let first = try await acquireTunnel()
        do {
            return try await operation(first)
        } catch {
            if error is CancellationError || Task.isCancelled {
                throw CancellationError()
            }
            let classifiedFirst = await pool.classifyStreamError(
                deviceID: deviceID,
                error: error,
                tunnelID: first.id,
                wasEncrypted: first.info.encrypted,
                pinnedPub: first.pinnedPub
            )
            if classifiedFirst is PairingError {
                throw classifiedFirst
            }
            let isRefreshable = DeviceTunnelPool.isRefreshableTunnelError(
                classifiedFirst,
                pooled: first,
                now: pool.clock.nowDate()
            )
            let shouldRetry = preDispatchOnly
                ? DeviceTunnelPool.isPreDispatchTunnelError(classifiedFirst)
                : isRefreshable
            guard shouldRetry else {
                if isRefreshable {
                    await pool.invalidate(deviceID: deviceID, ifMatching: first.id)
                }
                throw classifiedFirst
            }
            await pool.invalidate(deviceID: deviceID, ifMatching: first.id)
            let fresh = try await acquireTunnel()
            do {
                return try await operation(fresh)
            } catch {
                if error is CancellationError || Task.isCancelled {
                    throw CancellationError()
                }
                throw await pool.classifyStreamError(
                    deviceID: deviceID,
                    error: error,
                    tunnelID: fresh.id,
                    wasEncrypted: fresh.info.encrypted,
                    pinnedPub: fresh.pinnedPub
                )
            }
        }
    }
}

private final class OneShotGate<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var settled = false
    private var continuation: CheckedContinuation<Value, Error>?
    private var earlyResult: Result<Value, Error>?

    func install(_ continuation: CheckedContinuation<Value, Error>) {
        let immediate: Result<Value, Error>? = lock.withLock {
            if let early = earlyResult {
                earlyResult = nil
                return early
            }
            self.continuation = continuation
            return nil
        }
        if let immediate {
            continuation.resume(with: immediate)
        }
    }

    func finish(_ result: Result<Value, Error>) {
        let cont: CheckedContinuation<Value, Error>? = lock.withLock {
            guard !settled else { return nil }
            settled = true
            guard let existing = continuation else {
                earlyResult = result
                return nil
            }
            continuation = nil
            return existing
        }
        cont?.resume(with: result)
    }
}

private func awaitWithCallerCancellation<T: Sendable>(
    on scope: Scope,
    _ operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    if scope.isDisposed {
        throw CancellationError()
    }
    try Task.checkCancellation()
    let gate = OneShotGate<T>()
    let detachAbort = scope.onAbort {
        gate.finish(.failure(CancellationError()))
    }
    defer {
        detachAbort()
    }
    return try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
            gate.install(continuation)
            let launched = try? scope.launch {
                do {
                    let value = try await operation()
                    gate.finish(.success(value))
                } catch {
                    gate.finish(.failure(error))
                }
            }
            if launched == nil {
                gate.finish(.failure(CancellationError()))
            }
        }
    } onCancel: {
        gate.finish(.failure(CancellationError()))
    }
}
