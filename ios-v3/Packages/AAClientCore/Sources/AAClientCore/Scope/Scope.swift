import Foundation

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value: UInt64 = 1

    func next() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        let current = value
        value &+= 1
        return current
    }
}

private let serviceKeyCounter = AtomicCounter()
private let bindingGenerationCounter = AtomicCounter()
private let taskIdCounter = AtomicCounter()

/// Compile-time typed service identity token (unique by token ID, never by diagnostic name).
public final class ServiceKey<T: Sendable>: Sendable, CustomStringConvertible {
    internal let id: UInt64
    public let name: String

    public init(_ name: String) {
        self.id = serviceKeyCounter.next()
        self.name = name
    }

    public var description: String {
        "ServiceKey(\(name)#\(id))"
    }
}

public enum ScopeState: Sendable, Equatable {
    case active
    case disposing
    case disposed
}

public enum ScopeError: Error, Sendable, Equatable, CustomStringConvertible {
    case disposed(String)
    case serviceMissing(key: String, scope: String)
    case noParent(String)

    public var description: String {
        switch self {
        case .disposed(let msg): return msg
        case .serviceMissing(let key, let scope):
            return "Service \"\(key)\" is not available in scope \"\(scope)\""
        case .noParent(let scope):
            return "Scope \"\(scope)\" has no parent scope"
        }
    }
}

public typealias Disposable = @Sendable () -> Void
public typealias AsyncDisposable = @Sendable () async -> Void
public typealias CleanupFn = @Sendable () async throws -> Void
public typealias ErrorHandler = @Sendable (any Error, String) -> Void

internal final class ServiceBinding: @unchecked Sendable {
    let keyId: UInt64
    let keyName: String
    let value: any Sendable
    let generation: UInt64
    let hostScope: Scope
    let ownerScope: Scope

    private let lock = NSLock()
    private var _active: Bool = true
    private var _revokeTask: Task<Void, Never>?

    init(keyId: UInt64, keyName: String, value: any Sendable, hostScope: Scope, ownerScope: Scope) {
        self.keyId = keyId
        self.keyName = keyName
        self.value = value
        self.generation = bindingGenerationCounter.next()
        self.hostScope = hostScope
        self.ownerScope = ownerScope
    }

    var active: Bool {
        lock.withLock { _active }
    }

    func deactivate() {
        lock.withLock { _active = false }
    }

    func getOrStartRevoke(_ work: @escaping @Sendable () async -> Void) -> Task<Void, Never> {
        lock.withLock {
            if let existing = _revokeTask {
                return existing
            }
            _active = false
            let t = Task { await work() }
            _revokeTask = t
            return t
        }
    }
}

private final class EffectRecord: @unchecked Sendable {
    let id: UInt64 = taskIdCounter.next()
    let fn: CleanupFn
    private let lock = NSLock()
    private var executed = false

    init(_ fn: @escaping CleanupFn) {
        self.fn = fn
    }

    func tryClaim() -> Bool {
        lock.withLock {
            if executed { return false }
            executed = true
            return true
        }
    }
}

private final class AsyncLatch: @unchecked Sendable {
    private let lock = NSLock()
    private var completed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
            if completed { return [] }
            completed = true
            let w = waiters
            waiters.removeAll()
            return w
        }
        for c in toResume {
            c.resume()
        }
    }

    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let alreadyDone: Bool = lock.withLock {
                if completed { return true }
                waiters.append(continuation)
                return false
            }
            if alreadyDone {
                continuation.resume()
            }
        }
    }
}

internal final class DependencyWatcher: @unchecked Sendable {
    let id: UInt64 = taskIdCounter.next()
    let ownerScope: Scope
    let keyIds: [UInt64]
    let label: String
    private let setup: @Sendable (Scope, [any Sendable]) async throws -> Void

    private let lock = NSLock()
    private var disposed = false
    private var dirty = false
    private var activeReconcileTask: Task<Void, Never>?
    private var currentChild: Scope?
    private var mountedGenerations: [UInt64]?
    private var failedGenerations: [UInt64]?

    init(
        ownerScope: Scope,
        keyIds: [UInt64],
        label: String,
        setup: @escaping @Sendable (Scope, [any Sendable]) async throws -> Void
    ) {
        self.ownerScope = ownerScope
        self.keyIds = keyIds
        self.label = label
        self.setup = setup
    }

    func watchesKey(_ keyId: UInt64) -> Bool {
        keyIds.contains(keyId)
    }

    func triggerAsync() {
        _ = startOrJoinReconcile()
    }

    func reconcile() async {
        let task = startOrJoinReconcile()
        await task.value
    }

    func dispose() async {
        lock.withLock { disposed = true }
        ownerScope.removeWatcher(id)
        await reconcile()
    }

    private func startOrJoinReconcile() -> Task<Void, Never> {
        lock.withLock {
            dirty = true
            if let existing = activeReconcileTask {
                return existing
            }
            let t = Task { [self] in
                await self.runReconcileLoop()
            }
            activeReconcileTask = t
            return t
        }
    }

    private func runReconcileLoop() async {
        while true {
            let shouldProceed: Bool = lock.withLock {
                if !dirty {
                    activeReconcileTask = nil
                    return false
                }
                dirty = false
                return true
            }
            if !shouldProceed { break }
            await reconcileOnce()
        }
    }

    private func reconcileOnce() async {
        let isDisposed = lock.withLock { disposed }
        let resolved: [ServiceBinding]? = {
            if isDisposed || !ownerScope.isLive { return nil }
            var found: [ServiceBinding] = []
            found.reserveCapacity(keyIds.count)
            for id in keyIds {
                guard let binding = ownerScope.lookupBinding(id) else { return nil }
                found.append(binding)
            }
            return found
        }()
        let targetGens = resolved?.map { $0.generation }

        enum Action {
            case noop
            case disposePrior(Scope)
            case mount([ServiceBinding], [UInt64])
        }

        let action: Action = lock.withLock {
            if mountedGenerations == targetGens {
                if targetGens == nil { failedGenerations = nil }
                return .noop
            }
            if let prev = currentChild {
                currentChild = nil
                mountedGenerations = nil
                return .disposePrior(prev)
            }
            guard let resolved, let targetGens else {
                failedGenerations = nil
                return .noop
            }
            if failedGenerations == targetGens {
                return .noop
            }
            if disposed || !ownerScope.isLive {
                return .noop
            }
            return .mount(resolved, targetGens)
        }

        switch action {
        case .noop:
            return
        case .disposePrior(let prev):
            await prev.dispose()
            lock.withLock { dirty = true }
            return
        case .mount(let bindings, let gens):
            let child: Scope
            do {
                child = try ownerScope.fork(label)
            } catch {
                return
            }

            lock.withLock {
                currentChild = child
                mountedGenerations = gens
                failedGenerations = nil
            }

            do {
                try await setup(child, bindings.map { $0.value })
            } catch {
                ownerScope.reportError(error, context: "whenReady:\(label)")
                lock.withLock {
                    failedGenerations = gens
                    if currentChild === child {
                        currentChild = nil
                        mountedGenerations = nil
                    }
                }
                await child.dispose()
                return
            }

            let needsRecheck: Bool = lock.withLock {
                disposed || !ownerScope.isLive || bindings.contains { !$0.active }
            }
            if needsRecheck {
                lock.withLock { dirty = true }
            }
        }
    }
}

private struct ManagedTaskHandle: Sendable {
    let cancel: @Sendable () -> Void
    let awaitCompletion: @Sendable () async -> Void
}

/// Cordis-Lite hierarchical lifecycle container & strongly typed lexical DI scope for Swift 6.
public final class Scope: @unchecked Sendable {
    /// Pre-completed no-op `Task` returned by scope-owned async loaders when short-circuiting.
    public static let completedTask: Task<Void, Never> = Task {}

    public let name: String
    public let parent: Scope?
    private let onError: ErrorHandler?

    private let lock = NSLock()
    private var _state: ScopeState = .active
    private var children: [Scope] = []
    private var abortListeners: [(UInt64, @Sendable () -> Void)] = []
    private var effects: [EffectRecord] = []
    private var launchedTasks: [UInt64: ManagedTaskHandle] = [:]
    private var activeTaskLatches: [UInt64: AsyncLatch] = [:]
    private var services: [UInt64: ServiceBinding] = [:]
    private var ownedBindings: [ServiceBinding] = []
    private var watchers: [DependencyWatcher] = []
    private var disposeTask: Task<Void, Never>?

    private init(name: String, parent: Scope?, onError: ErrorHandler?) {
        self.name = name
        self.parent = parent
        self.onError = onError
    }

    public static func root(
        _ name: String = "root",
        onError: ErrorHandler? = nil
    ) -> Scope {
        Scope(name: name, parent: nil, onError: onError)
    }

    public var state: ScopeState {
        let own = lock.withLock { _state }
        if own == .active, parent?.isDisposed == true {
            return .disposing
        }
        return own
    }

    public var isLive: Bool {
        state == .active
    }

    public var isDisposed: Bool {
        state != .active
    }

    internal var abortListenerCountForTest: Int {
        lock.withLock { abortListeners.count }
    }

    internal var activeTaskLatchCountForTest: Int {
        lock.withLock { activeTaskLatches.count }
    }

    public func fork(_ name: String = "child") throws -> Scope {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot fork disposed scope \"\(self.name)\"")
        }
        return try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot fork disposed scope \"\(self.name)\"")
            }
            let child = Scope(name: name, parent: self, onError: onError)
            children.append(child)
            return child
        }
    }

    /// Registers a synchronous abort listener triggered immediately when disposal starts.
    @discardableResult
    public func onAbort(_ listener: @escaping @Sendable () -> Void) -> Disposable {
        let tokenId = taskIdCounter.next()
        let parentDead = parent?.isDisposed == true
        let alreadyDisposed: Bool = lock.withLock {
            if _state != .active || parentDead { return true }
            abortListeners.append((tokenId, listener))
            return false
        }
        if alreadyDisposed {
            listener()
            return {}
        }
        return { [weak self] in
            self?.lock.withLock {
                self?.abortListeners.removeAll { $0.0 == tokenId }
            }
        }
    }

    private func removeLaunchedTask(_ id: UInt64) {
        lock.withLock {
            _ = launchedTasks.removeValue(forKey: id)
        }
    }

    /// Launches a child `Task` automatically cancelled and awaited when this scope disposes.
    @discardableResult
    public func launch(
        priority: TaskPriority? = nil,
        _ operation: @escaping @Sendable () async -> Void
    ) throws -> Task<Void, Never> {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
        }
        let id = taskIdCounter.next()
        return try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
            }
            let task = Task(priority: priority) { [weak self] in
                await operation()
                self?.removeLaunchedTask(id)
            }
            launchedTasks[id] = ManagedTaskHandle(
                cancel: { task.cancel() },
                awaitCompletion: { _ = await task.value }
            )
            return task
        }
    }

    /// Launches a `@MainActor` child `Task` automatically cancelled and awaited when this scope disposes.
    @discardableResult
    public func launchMainActor(
        priority: TaskPriority? = nil,
        _ operation: @escaping @MainActor () async -> Void
    ) throws -> Task<Void, Never> {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
        }
        let id = taskIdCounter.next()
        return try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
            }
            let task = Task(priority: priority) { @MainActor [weak self] in
                await operation()
                self?.removeLaunchedTask(id)
            }
            launchedTasks[id] = ManagedTaskHandle(
                cancel: { task.cancel() },
                awaitCompletion: { _ = await task.value }
            )
            return task
        }
    }

    /// Launches a value-returning non-throwing `Task` tracked and cancelled by this scope.
    @discardableResult
    public func launchValue<T: Sendable>(
        priority: TaskPriority? = nil,
        _ operation: @escaping @Sendable () async -> T
    ) throws -> Task<T, Never> {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
        }
        let id = taskIdCounter.next()
        return try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
            }
            let task = Task<T, Never>(priority: priority) { [weak self] in
                let result = await operation()
                self?.removeLaunchedTask(id)
                return result
            }
            launchedTasks[id] = ManagedTaskHandle(
                cancel: { task.cancel() },
                awaitCompletion: { _ = await task.value }
            )
            return task
        }
    }

    /// Launches a value-returning throwing `Task` tracked and cancelled by this scope.
    @discardableResult
    public func launchThrowing<T: Sendable>(
        priority: TaskPriority? = nil,
        _ operation: @escaping @Sendable () async throws -> T
    ) throws -> Task<T, Error> {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
        }
        let id = taskIdCounter.next()
        return try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot launch task on disposed scope \"\(name)\"")
            }
            let task = Task<T, Error>(priority: priority) { [weak self] in
                defer { self?.removeLaunchedTask(id) }
                return try await operation()
            }
            launchedTasks[id] = ManagedTaskHandle(
                cancel: { task.cancel() },
                awaitCompletion: { _ = try? await task.value }
            )
            return task
        }
    }

    /// Runs `operation` bridged to both caller `Task` cancellation and `self.onAbort`,
    /// always detaching the abort listener in `defer` (zero listener leaks).
    public func runCancellable<T: Sendable>(
        _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        if isDisposed {
            throw CancellationError()
        }
        try Task.checkCancellation()
        let task = Task<T, Error> {
            try await operation()
        }
        let detachAbort = onAbort {
            task.cancel()
        }
        defer {
            detachAbort()
        }
        do {
            let result = try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                task.cancel()
            }
            if isDisposed || Task.isCancelled {
                throw CancellationError()
            }
            return result
        } catch {
            if isDisposed || Task.isCancelled {
                throw CancellationError()
            }
            throw error
        }
    }

    /// Schedules a best-effort async cleanup (e.g. closing an evicted socket or cancelling a stream).
    /// Tracked in `activeTaskLatches` when live so `dispose()` drains it without aborting cleanup;
    /// still executes reliably if invoked during/after disposal or if `self` deallocates early.
    public func scheduleCleanup(_ cleanup: @escaping CleanupFn) {
        let id = taskIdCounter.next()
        let latch = AsyncLatch()
        let tracked: Bool = lock.withLock {
            guard _state == .active && parent?.isDisposed != true else { return false }
            activeTaskLatches[id] = latch
            return true
        }
        let errorHandler = onError
        let context = tracked ? "scheduleCleanup" : "scheduleCleanup(disposed)"
        Task { [weak self] in
            defer {
                if tracked {
                    self?.lock.withLock { _ = self?.activeTaskLatches.removeValue(forKey: id) }
                    latch.signal()
                }
            }
            await Self.executeCleanupSafely(cleanup, context: context, errorHandler: errorHandler)
        }
    }

    /// Registers a LIFO cleanup callback. Immediately invokes cleanup if scope is already disposed.
    @discardableResult
    public func effect(_ cleanup: @escaping CleanupFn) -> Disposable {
        let parentDead = parent?.isDisposed == true
        let record: EffectRecord? = lock.withLock {
            guard _state == .active && !parentDead else { return nil }
            let rec = EffectRecord(cleanup)
            effects.append(rec)
            return rec
        }
        let errorHandler = onError
        guard let record else {
            Task {
                await Self.executeCleanupSafely(cleanup, context: "effect(disposed)", errorHandler: errorHandler)
            }
            return {}
        }
        return { [weak self] in
            guard record.tryClaim() else { return }
            self?.lock.withLock {
                self?.effects.removeAll { $0.id == record.id }
            }
            Task {
                await Self.executeCleanupSafely(record.fn, context: "effect(manual)", errorHandler: errorHandler)
            }
        }
    }

    /// Runs a tracked async operation; `dispose()` awaits completion before running LIFO effects.
    public func task<T: Sendable>(_ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot start task on disposed scope \"\(name)\"")
        }
        let id = taskIdCounter.next()
        let latch = AsyncLatch()
        try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot start task on disposed scope \"\(name)\"")
            }
            activeTaskLatches[id] = latch
        }
        defer {
            lock.withLock { _ = activeTaskLatches.removeValue(forKey: id) }
            latch.signal()
        }
        return try await operation()
    }

    @discardableResult
    public func provide<T: Sendable>(_ key: ServiceKey<T>, _ value: T) throws -> AsyncDisposable {
        try installBinding(hostScope: self, key: key, value: value)
    }

    @discardableResult
    public func provideToParent<T: Sendable>(_ key: ServiceKey<T>, _ value: T) throws -> AsyncDisposable {
        guard let target = parent else {
            throw ScopeError.noParent(name)
        }
        guard target.isLive else {
            throw ScopeError.disposed("Parent scope \"\(target.name)\" is not live")
        }
        return try installBinding(hostScope: target, key: key, value: value)
    }

    public func get<T: Sendable>(_ key: ServiceKey<T>) -> T? {
        lookupBinding(key.id)?.value as? T
    }

    public func inject<T: Sendable>(_ key: ServiceKey<T>) -> T? {
        get(key)
    }

    public func require<T: Sendable>(_ key: ServiceKey<T>) throws -> T {
        guard let value = get(key) else {
            throw ScopeError.serviceMissing(key: key.name, scope: name)
        }
        return value
    }

    @discardableResult
    public func whenReady<A: Sendable>(
        _ k1: ServiceKey<A>,
        _ setup: @escaping @Sendable (Scope, A) async throws -> Void
    ) throws -> AsyncDisposable {
        try registerWatcher(keyIds: [k1.id], label: k1.name) { sub, vals in
            try await setup(sub, vals[0] as! A)
        }
    }

    @discardableResult
    public func whenReady<A: Sendable, B: Sendable>(
        _ k1: ServiceKey<A>,
        _ k2: ServiceKey<B>,
        _ setup: @escaping @Sendable (Scope, A, B) async throws -> Void
    ) throws -> AsyncDisposable {
        try registerWatcher(keyIds: [k1.id, k2.id], label: "\(k1.name)+\(k2.name)") { sub, vals in
            try await setup(sub, vals[0] as! A, vals[1] as! B)
        }
    }

    @discardableResult
    public func whenReady<A: Sendable, B: Sendable, C: Sendable>(
        _ k1: ServiceKey<A>,
        _ k2: ServiceKey<B>,
        _ k3: ServiceKey<C>,
        _ setup: @escaping @Sendable (Scope, A, B, C) async throws -> Void
    ) throws -> AsyncDisposable {
        try registerWatcher(
            keyIds: [k1.id, k2.id, k3.id],
            label: "\(k1.name)+\(k2.name)+\(k3.name)"
        ) { sub, vals in
            try await setup(sub, vals[0] as! A, vals[1] as! B, vals[2] as! C)
        }
    }

    /// Awaits all pending watcher reconciliations in this scope's subtree.
    public func settle() async {
        var all: [DependencyWatcher] = []
        collectAllWatchers(into: &all)
        for w in all {
            await w.reconcile()
        }
    }

    /// Begins disposal synchronously on the calling thread (`isDisposed == true` across all
    /// descendants, abort listeners fired & child `Task`s cancelled immediately) and returns the
    /// coalesced teardown `Task`.
    @discardableResult
    public func disposeAsync() -> Task<Void, Never> {
        let (isFirst, task): (Bool, Task<Void, Never>) = lock.withLock {
            if let existing = disposeTask {
                return (false, existing)
            }
            _state = .disposing
            let t = Task { [self] in
                await self.performDispose()
            }
            disposeTask = t
            return (true, t)
        }
        if isFirst {
            triggerAbortSubtreeImmediate()
        }
        return task
    }

    public func dispose() async {
        let task = disposeAsync()
        await task.value
    }

    private func triggerAbortSubtreeImmediate() {
        let (listeners, tasksToCancel, childSnapshot): ([(@Sendable () -> Void)], [ManagedTaskHandle], [Scope]) =
            lock.withLock {
                let l = abortListeners.map { $0.1 }
                abortListeners.removeAll()
                let t = Array(launchedTasks.values)
                return (l, t, children)
            }
        for listener in listeners {
            listener()
        }
        for t in tasksToCancel {
            t.cancel()
        }
        for child in childSnapshot {
            child.triggerAbortSubtreeImmediate()
        }
    }

    internal func lookupBinding(_ keyId: UInt64) -> ServiceBinding? {
        var cursor: Scope? = self
        while let current = cursor {
            if let binding = current.lock.withLock({ current.services[keyId] }), binding.active {
                return binding
            }
            cursor = current.parent
        }
        return nil
    }

    internal func removeWatcher(_ id: UInt64) {
        lock.withLock {
            watchers.removeAll { $0.id == id }
        }
    }

    internal func reportError(_ error: any Error, context: String) {
        if error is CancellationError { return }
        onError?(error, context)
    }

    private func installBinding<T: Sendable>(
        hostScope: Scope,
        key: ServiceKey<T>,
        value: T
    ) throws -> AsyncDisposable {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot provide service on disposed scope \"\(name)\"")
        }
        let binding = ServiceBinding(
            keyId: key.id,
            keyName: key.name,
            value: value,
            hostScope: hostScope,
            ownerScope: self
        )
        try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot provide service on disposed scope \"\(name)\"")
            }
            ownedBindings.append(binding)
        }
        let prev: ServiceBinding? = hostScope.lock.withLock {
            let old = hostScope.services.updateValue(binding, forKey: key.id)
            old?.deactivate()
            return old
        }
        prev?.ownerScope.removeOwnedBinding(prev!)
        hostScope.triggerSubtreeAsync(key.id)
        return { [self] in
            await self.withdrawBinding(binding)
        }
    }

    private func withdrawBinding(_ binding: ServiceBinding) async {
        let task = binding.getOrStartRevoke { [self] in
            self.removeOwnedBinding(binding)
            binding.hostScope.lock.withLock {
                if binding.hostScope.services[binding.keyId] === binding {
                    binding.hostScope.services.removeValue(forKey: binding.keyId)
                }
            }
            await binding.hostScope.notifySubtree(binding.keyId)
        }
        await task.value
    }

    private func removeOwnedBinding(_ binding: ServiceBinding) {
        lock.withLock {
            ownedBindings.removeAll { $0 === binding }
        }
    }

    private func registerWatcher(
        keyIds: [UInt64],
        label: String,
        setup: @escaping @Sendable (Scope, [any Sendable]) async throws -> Void
    ) throws -> AsyncDisposable {
        if parent?.isDisposed == true {
            throw ScopeError.disposed("Cannot attach watcher to disposed scope \"\(name)\"")
        }
        let watcher = try lock.withLock {
            guard _state == .active else {
                throw ScopeError.disposed("Cannot attach watcher to disposed scope \"\(name)\"")
            }
            let w = DependencyWatcher(ownerScope: self, keyIds: keyIds, label: label, setup: setup)
            watchers.append(w)
            return w
        }
        watcher.triggerAsync()
        return {
            await watcher.dispose()
        }
    }

    private func triggerSubtreeAsync(_ keyId: UInt64) {
        var targets: [DependencyWatcher] = []
        collectWatchers(keyId: keyId, into: &targets)
        for w in targets {
            w.triggerAsync()
        }
    }

    private func notifySubtree(_ keyId: UInt64) async {
        var targets: [DependencyWatcher] = []
        collectWatchers(keyId: keyId, into: &targets)
        guard !targets.isEmpty else { return }
        await withTaskGroup(of: Void.self) { group in
            for w in targets {
                group.addTask { await w.reconcile() }
            }
        }
    }

    private func collectWatchers(keyId: UInt64, into out: inout [DependencyWatcher]) {
        let childSnapshot: [Scope] = lock.withLock {
            for w in watchers where w.watchesKey(keyId) {
                out.append(w)
            }
            return children
        }
        for child in childSnapshot {
            child.collectWatchers(keyId: keyId, into: &out)
        }
    }

    private func collectAllWatchers(into out: inout [DependencyWatcher]) {
        let childSnapshot: [Scope] = lock.withLock {
            out.append(contentsOf: watchers)
            return children
        }
        for child in childSnapshot {
            child.collectAllWatchers(into: &out)
        }
    }

    private func performDispose() async {
        // 1. Fire abort listeners and cancel launched Tasks immediately.
        let (listeners, tasksToCancel): ([(@Sendable () -> Void)], [ManagedTaskHandle]) = lock.withLock {
            let l = abortListeners.map { $0.1 }
            abortListeners.removeAll()
            let t = Array(launchedTasks.values)
            return (l, t)
        }
        for listener in listeners {
            listener()
        }
        for t in tasksToCancel {
            t.cancel()
        }

        // 2. Withdraw owned bindings FIRST (reverse-dependency order, LIFO).
        while true {
            let next: ServiceBinding? = lock.withLock {
                ownedBindings.isEmpty ? nil : ownedBindings.removeLast()
            }
            guard let binding = next else { break }
            await withdrawBinding(binding)
        }

        // 3. Dispose watchers attached directly to this scope.
        let watcherSnapshot = lock.withLock { watchers }
        for w in watcherSnapshot.reversed() {
            await w.dispose()
        }

        // 4. Dispose remaining direct child scopes (LIFO).
        while true {
            let next: Scope? = lock.withLock {
                children.isEmpty ? nil : children.removeLast()
            }
            guard let child = next else { break }
            await child.dispose()
        }

        // 5. Await cancelled launched tasks and tracked in-flight task() latches.
        for t in tasksToCancel {
            await t.awaitCompletion()
        }
        while true {
            let latches = lock.withLock { Array(activeTaskLatches.values) }
            if latches.isEmpty { break }
            for latch in latches {
                await latch.wait()
            }
        }

        // 6. Execute registered effects in LIFO order with error isolation.
        let effectSnapshot: [EffectRecord] = lock.withLock {
            let copy = effects
            effects.removeAll()
            return copy
        }
        for rec in effectSnapshot.reversed() where rec.tryClaim() {
            await runCleanupSafely(rec.fn, context: "effect(dispose)")
        }

        lock.withLock { _state = .disposed }
        parent?.detachChild(self)
    }

    private func detachChild(_ child: Scope) {
        lock.withLock {
            children.removeAll { $0 === child }
        }
    }

    private func runCleanupSafely(_ fn: CleanupFn, context: String) async {
        await Self.executeCleanupSafely(fn, context: context, errorHandler: onError)
    }

    private static func executeCleanupSafely(
        _ fn: CleanupFn,
        context: String,
        errorHandler: ErrorHandler?
    ) async {
        do {
            try await fn()
        } catch {
            if error is CancellationError { return }
            errorHandler?(error, context)
        }
    }
}
