// Cordis-Lite v0.3 peripheral `ClockService` contract, real system driver (`SystemClockService`),
// and deterministic 0ms test driver (`FakeClockService`).
//
// Invariants:
// - `sleep(ms:scope:)` aborts immediately when `scope` is already disposed or when
//   `scope.disposeAsync()` fires mid-sleep, detaching `onAbort` in `defer` (zero leaks).
// - `FakeClockService.advanceBy(_:)` advances wall (`nowMs`) and monotonic (`monotonicMs`) clocks
//   together and wakes due sleepers in strict ascending `(deadline, registrationOrder)` order.

import Foundation

public protocol ClockService: Sendable {
    /// Wall-clock Unix epoch time in milliseconds.
    func nowMs() -> Int64

    /// Strictly monotonic elapsed time in milliseconds.
    func monotonicMs() -> Int64

    /// Suspends for `ms` milliseconds, aborting immediately if `scope` or caller is cancelled.
    func sleep(ms: Int64, scope: Scope?) async throws
}

public extension ClockService {
    func sleep(ms: Int64) async throws {
        try await sleep(ms: ms, scope: nil)
    }

    func nowDate() -> Date {
        Date(timeIntervalSince1970: Double(nowMs()) / 1000.0)
    }

    func nowISO8601() -> String {
        ISO8601DateFormatter().string(from: nowDate())
    }
}

public final class SystemClockService: ClockService, Sendable {
    public init() {}

    public func nowMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded(.towardZero))
    }

    public func monotonicMs() -> Int64 {
        Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    public func sleep(ms: Int64, scope: Scope?) async throws {
        if scope?.isDisposed == true {
            throw CancellationError()
        }
        try Task.checkCancellation()
        guard ms > 0 else { return }

        guard let scope else {
            try await Task.sleep(for: .milliseconds(ms))
            return
        }
        let task = Task<Void, Error> {
            try await Task.sleep(for: .milliseconds(ms))
        }
        let detachAbort = scope.onAbort {
            task.cancel()
        }
        defer {
            detachAbort()
        }
        do {
            try await withTaskCancellationHandler {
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
}

public final class FakeClockService: ClockService, @unchecked Sendable {
    private final class SleepWaiter: @unchecked Sendable {
        let id: UInt64
        let deadlineMonotonicMs: Int64
        var continuation: CheckedContinuation<Void, Error>?
        var detachAbort: (@Sendable () -> Void)?
        var settled = false

        init(id: UInt64, deadlineMonotonicMs: Int64) {
            self.id = id
            self.deadlineMonotonicMs = deadlineMonotonicMs
        }
    }

    private let lock = NSLock()
    private var nextID: UInt64 = 1
    private var wallNowMs: Int64
    private var monoNowMs: Int64
    private var waiters: [SleepWaiter] = []

    public init(
        initialNowMs: Int64 = 1_700_000_000_000,
        initialMonotonicMs: Int64 = 0
    ) {
        self.wallNowMs = initialNowMs
        self.monoNowMs = initialMonotonicMs
    }

    public var pendingSleepCount: Int {
        lock.withLock { waiters.count }
    }

    public func nowMs() -> Int64 {
        lock.withLock { wallNowMs }
    }

    public func monotonicMs() -> Int64 {
        lock.withLock { monoNowMs }
    }

    /// Advances both wall (`nowMs`) and monotonic (`monotonicMs`) clocks by `ms` milliseconds
    /// and resumes every pending `sleep` whose deadline is `<= monotonicMs` in strict ascending order.
    public func advanceBy(_ ms: Int64) {
        precondition(ms >= 0, "advanceBy ms must be non-negative")
        let due: [(CheckedContinuation<Void, Error>?, (@Sendable () -> Void)?)] = lock.withLock {
            wallNowMs += ms
            monoNowMs += ms
            let ready = waiters
                .filter { $0.deadlineMonotonicMs <= monoNowMs }
                .sorted { lhs, rhs in
                    if lhs.deadlineMonotonicMs != rhs.deadlineMonotonicMs {
                        return lhs.deadlineMonotonicMs < rhs.deadlineMonotonicMs
                    }
                    return lhs.id < rhs.id
                }
            if !ready.isEmpty {
                let ids = Set(ready.map(\.id))
                waiters.removeAll { ids.contains($0.id) }
            }
            return ready.map { waiter in
                waiter.settled = true
                let cont = waiter.continuation
                let detach = waiter.detachAbort
                waiter.continuation = nil
                waiter.detachAbort = nil
                return (cont, detach)
            }
        }
        for (cont, detach) in due {
            detach?()
            cont?.resume()
        }
    }

    /// Adjusts wall-clock `nowMs` independently (e.g. for clock-skew tests).
    public func setWallTimeMs(_ epochMs: Int64) {
        lock.withLock { wallNowMs = epochMs }
    }

    public func sleep(ms: Int64, scope: Scope?) async throws {
        if scope?.isDisposed == true {
            throw CancellationError()
        }
        try Task.checkCancellation()
        guard ms > 0 else { return }

        let waiter: SleepWaiter? = lock.withLock {
            if scope?.isDisposed == true { return nil }
            let id = nextID
            nextID += 1
            let w = SleepWaiter(id: id, deadlineMonotonicMs: monoNowMs + ms)
            waiters.append(w)
            return w
        }
        guard let waiter else {
            throw CancellationError()
        }

        let cancelWaiter: @Sendable () -> Void = { [weak self] in
            guard let self else { return }
            let (cont, detach): (CheckedContinuation<Void, Error>?, (@Sendable () -> Void)?) = self.lock.withLock {
                self.waiters.removeAll { $0.id == waiter.id }
                guard !waiter.settled else { return (nil, nil) }
                waiter.settled = true
                let c = waiter.continuation
                let d = waiter.detachAbort
                waiter.continuation = nil
                waiter.detachAbort = nil
                return (c, d)
            }
            detach?()
            cont?.resume(throwing: CancellationError())
        }

        let detachAbort = scope?.onAbort {
            cancelWaiter()
        }
        lock.withLock {
            if !waiter.settled {
                waiter.detachAbort = detachAbort
            }
        }
        defer {
            detachAbort?()
        }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let alreadyCancelled: Bool = lock.withLock {
                    if waiter.settled || scope?.isDisposed == true || Task.isCancelled {
                        waiters.removeAll { $0.id == waiter.id }
                        waiter.settled = true
                        waiter.detachAbort = nil
                        return true
                    }
                    waiter.continuation = continuation
                    return false
                }
                if alreadyCancelled {
                    continuation.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            cancelWaiter()
        }
    }
}
