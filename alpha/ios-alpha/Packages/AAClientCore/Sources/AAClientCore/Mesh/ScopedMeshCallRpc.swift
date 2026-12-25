// Scope-bound `MeshCallRPC` decorator tying every unary, client-stream, server-stream, and duplex
// call to a Cordis-Lite `Scope` lifecycle with zero listener leakage on long-lived scopes.
//
// Invariants:
// - Already-disposed scopes fail fast with `CancellationError` without invoking `inner`.
// - In-flight unary / client-stream / server-stream / duplex calls abort immediately when
//   `scope.disposeAsync()` fires and normalize post-disposal failures into `CancellationError`
//   so watch/sync loops never treat normal sign-out or navigation as network errors.
// - Every `onAbort` listener registered for unary/client-stream calls is synchronously detached
//   in `defer`, and stream/duplex hooks auto-detach on object deallocation via associated object
//   cleanup so long-lived `deviceScope` instances never accumulate stale closures.

import Foundation
import MeshCall
#if canImport(ObjectiveC)
import ObjectiveC.runtime
#endif

public final class ScopedMeshCallRPC: MeshCallRPC, @unchecked Sendable {
    private let inner: any MeshCallRPC
    public let scope: Scope

    public init(_ inner: any MeshCallRPC, scope: Scope) {
        self.inner = Self.unwrapRedundantScope(inner, targetScope: scope)
        self.scope = scope
    }

    private init(normalizedInner: any MeshCallRPC, scope: Scope) {
        self.inner = normalizedInner
        self.scope = scope
    }

    public func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        ScopedMeshCallRPC(normalizedInner: inner.withCallOptions(options), scope: scope)
    }

    public func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        try await runScoped { [inner] in
            try await inner.unary(service, method, request, as: responseType, options: options)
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
        try await runScoped { [inner] in
            try await inner.clientStream(service, method, request, items: items, as: responseType, options: options)
        }
    }

    public func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        let stream = try await runScoped { [inner] in
            try await inner.serverStream(service, method, request, of: itemType, options: options)
        }
        if scope.isDisposed {
            await stream.cancel()
            throw CancellationError()
        }
        let detachAbort = scope.onAbort { [weak stream] in
            guard let stream else { return }
            Task { await stream.cancel() }
        }
        if scope.isDisposed {
            detachAbort()
            await stream.cancel()
            throw CancellationError()
        }
        ScopedStreamLifetimeRegistry.attach(to: stream) {
            detachAbort()
        }
        return stream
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
        let call = try await runScoped { [inner] in
            try await inner.duplex(service, method, request, input: input, output: output, options: options)
        }
        if scope.isDisposed {
            try? await call.closeSend()
            await call.cancel()
            throw CancellationError()
        }
        let detachAbort = scope.onAbort { [weak call] in
            guard let call else { return }
            Task {
                try? await call.closeSend()
                await call.cancel()
            }
        }
        let detachEffect = scope.effect { [weak call] in
            guard let call else { return }
            try? await call.closeSend()
            await call.cancel()
        }
        if scope.isDisposed {
            detachAbort()
            detachEffect()
            try? await call.closeSend()
            await call.cancel()
            throw CancellationError()
        }
        ScopedStreamLifetimeRegistry.attach(to: call) {
            detachAbort()
            detachEffect()
        }
        return call
    }

    private func runScoped<T: Sendable>(
        _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        if scope.isDisposed {
            throw CancellationError()
        }
        try Task.checkCancellation()

        let task = Task<T, Error> {
            try await operation()
        }
        let detachAbort = scope.onAbort {
            task.cancel()
        }
        defer {
            detachAbort()
        }
        do {
            return try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                task.cancel()
            }
        } catch {
            if scope.isDisposed || Task.isCancelled {
                throw CancellationError()
            }
            throw error
        }
    }

    private static func unwrapRedundantScope(
        _ candidate: any MeshCallRPC,
        targetScope: Scope
    ) -> any MeshCallRPC {
        var current = candidate
        while let scoped = current as? ScopedMeshCallRPC,
              isSameOrDescendant(targetScope, potentialAncestor: scoped.scope) {
            current = scoped.inner
        }
        return current
    }

    private static func isSameOrDescendant(_ scope: Scope, potentialAncestor: Scope) -> Bool {
        var cursor: Scope? = scope
        while let node = cursor {
            if node === potentialAncestor { return true }
            cursor = node.parent
        }
        return false
    }
}

private enum ScopedStreamLifetimeRegistry {
    #if canImport(ObjectiveC)
    private static let lock = NSLock()
    private nonisolated(unsafe) static var associationKey: UInt8 = 0

    private final class DeinitHook: @unchecked Sendable {
        private let lock = NSLock()
        private var cleanups: [@Sendable () -> Void] = []

        func append(_ cleanup: @escaping @Sendable () -> Void) {
            lock.withLock { cleanups.append(cleanup) }
        }

        deinit {
            let snapshot = lock.withLock { cleanups }
            for fn in snapshot {
                fn()
            }
        }
    }

    static func attach(to object: AnyObject, cleanup: @escaping @Sendable () -> Void) {
        lock.withLock {
            if let existing = objc_getAssociatedObject(object, &associationKey) as? DeinitHook {
                existing.append(cleanup)
                return
            }
            let hook = DeinitHook()
            hook.append(cleanup)
            objc_setAssociatedObject(object, &associationKey, hook, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
    }
    #else
    static func attach(to object: AnyObject, cleanup: @escaping @Sendable () -> Void) {}
    #endif
}
