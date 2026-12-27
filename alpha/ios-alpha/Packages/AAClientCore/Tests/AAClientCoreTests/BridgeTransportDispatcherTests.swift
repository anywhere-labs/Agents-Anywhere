import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private final class SignalGate: @unchecked Sendable {
    private let lock = NSLock()
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    var isSignaled: Bool {
        lock.withLock { signaled }
    }

    func signal() {
        let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
            if signaled { return [] }
            signaled = true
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
                if signaled { return true }
                waiters.append(continuation)
                return false
            }
            if alreadyDone {
                continuation.resume()
            }
        }
    }
}

private final class MessageRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [NativeToWebMessage] = []
    private var waiters: [(predicate: @Sendable ([NativeToWebMessage]) -> Bool, continuation: CheckedContinuation<[NativeToWebMessage], Never>)] = []

    func record(_ message: NativeToWebMessage) {
        let toResume: [(CheckedContinuation<[NativeToWebMessage], Never>, [NativeToWebMessage])] = lock.withLock {
            items.append(message)
            let snapshot = items
            var ready: [(CheckedContinuation<[NativeToWebMessage], Never>, [NativeToWebMessage])] = []
            var remaining: [(predicate: @Sendable ([NativeToWebMessage]) -> Bool, continuation: CheckedContinuation<[NativeToWebMessage], Never>)] = []
            for waiter in waiters {
                if waiter.predicate(snapshot) {
                    ready.append((waiter.continuation, snapshot))
                } else {
                    remaining.append(waiter)
                }
            }
            waiters = remaining
            return ready
        }
        for (continuation, snapshot) in toResume {
            continuation.resume(returning: snapshot)
        }
    }

    func snapshot() -> [NativeToWebMessage] {
        lock.withLock { items }
    }

    func waitUntil(_ predicate: @escaping @Sendable ([NativeToWebMessage]) -> Bool) async -> [NativeToWebMessage] {
        await withCheckedContinuation { continuation in
            let immediate: [NativeToWebMessage]? = lock.withLock {
                if predicate(items) {
                    return items
                }
                waiters.append((predicate, continuation))
                return nil
            }
            if let immediate {
                continuation.resume(returning: immediate)
            }
        }
    }
}

private final class AtomicIntBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0

    var value: Int {
        lock.withLock { _value }
    }

    @discardableResult
    func increment() -> Int {
        lock.withLock {
            _value += 1
            return _value
        }
    }
}

private func waitForCancellationOrSignal(
    started: SignalGate,
    cancelled: SignalGate,
    release: SignalGate
) async throws {
    started.signal()
    await withTaskCancellationHandler {
        await release.wait()
    } onCancel: {
        cancelled.signal()
        release.signal()
    }
    try Task.checkCancellation()
}

@Suite("BridgeTransportDispatcher & Protocol Cancellation")
struct BridgeTransportDispatcherTests {
    @Test("1. hello and chrome.theme advertise all defaultHostCapabilities (incl. policy.hide_model_credentials) and hello lands in first ready batch")
    func helloAndChromeThemeAdvertiseAllCapabilities() {
        let expected = [
            "nav.open_route",
            "nav.export_context",
            "rpc.unary.cancel",
            "http.cancel",
            "policy.hide_model_credentials",
        ]
        #expect(NativeBridgeProtocol.defaultHostCapabilities == expected)
        #expect(NativeBridgeProtocol.defaultHostCapabilities.contains("policy.hide_model_credentials"))

        let helloJSON = NativeToWebMessage.hello().toJSONValue()
        #expect(helloJSON["v"]?.intValue == 3)
        #expect(helloJSON["type"]?.stringValue == "hello")
        #expect(helloJSON["host_capabilities"]?.arrayValue?.compactMap(\.stringValue) == expected)

        let themeJSON = NativeToWebMessage.chromeTheme(
            BridgeTheme(scheme: "dark", insets: BridgeInsets(top: 44, bottom: 34))
        ).toJSONValue()
        #expect(themeJSON["type"]?.stringValue == "chrome.theme")
        #expect(themeJSON["host_capabilities"]?.arrayValue?.compactMap(\.stringValue) == expected)

        let queue = BridgeOutboundQueue()
        queue.enqueue(.chromeTheme(BridgeTheme(scheme: "dark")))
        queue.enqueue(.hello())
        let firstEnvelope = queue.markReady()
        #expect(firstEnvelope?["type"]?.stringValue == "batch")
        let messages = firstEnvelope?["messages"]?.arrayValue ?? []
        let types = messages.compactMap { $0["type"]?.stringValue }
        #expect(types == ["chrome.theme", "hello"])
    }

    @Test("1b. BridgeRoute encodes/decodes optional web_origin cleanly with backward compatibility")
    func bridgeRouteWebOriginRoundTripAndBackwardCompat() throws {
        let route = BridgeRoute(
            kind: "device_settings",
            deviceID: "dev-1",
            tab: "general",
            webOrigin: "https://v3.agents-anywhere.com"
        )
        let wire = NativeToWebMessage.chromeRoute(route).toJSONValue()
        #expect(wire["web_origin"]?.stringValue == "https://v3.agents-anywhere.com")

        let encoded = try JSONEncoder().encode(route)
        let decoded = try JSONDecoder().decode(BridgeRoute.self, from: encoded)
        #expect(decoded.webOrigin == "https://v3.agents-anywhere.com")

        // Legacy payload without web_origin still decodes cleanly
        let legacyData = Data(#"{"kind":"device_settings","device_id":"dev-1","tab":"general"}"#.utf8)
        let legacyDecoded = try JSONDecoder().decode(BridgeRoute.self, from: legacyData)
        #expect(legacyDecoded.deviceID == "dev-1")
        #expect(legacyDecoded.webOrigin == nil)
    }

    @Test("1c. iOS settings deep-link resolver blocks providers/models while preserving syncPin and other sections")
    func iosSettingsNavSectionBlocksProvidersAndPreservesSyncPin() {
        #expect(IOSSettingsNavSection.resolve("providers", isSignedIn: true) == nil)
        #expect(IOSSettingsNavSection.resolve("models", isSignedIn: true) == nil)
        #expect(IOSSettingsNavSection.resolve("PROVIDERS", isSignedIn: true) == nil)
        #expect(IOSSettingsNavSection.resolve("new-custom", isSignedIn: true) == nil)
        #expect(IOSSettingsNavSection.resolve("edit", isSignedIn: true) == nil)

        #expect(IOSSettingsNavSection.resolve("syncPin", isSignedIn: true) == .syncPin)
        #expect(IOSSettingsNavSection.resolve("sync-pin", isSignedIn: true) == .syncPin)
        #expect(IOSSettingsNavSection.resolve("pin", isSignedIn: true) == .syncPin)
        #expect(IOSSettingsNavSection.resolve("syncPin", isSignedIn: false) == nil)

        #expect(IOSSettingsNavSection.resolve("account", isSignedIn: true) == .account)
        #expect(IOSSettingsNavSection.resolve("drive", isSignedIn: true) == .drive)
        #expect(IOSSettingsNavSection.resolve("apps", isSignedIn: true) == .apps)
        #expect(IOSSettingsNavSection.resolve("general", isSignedIn: false) == .general)
        #expect(IOSSettingsNavSection.resolve("about", isSignedIn: false) == .about)
    }

    @Test("2. rpc.unary.cancel and http.cancel parse id, fallback req_id, and reject missing/blank")
    func parseCancelMessages() {
        let rpcCanonical = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("rpc.unary.cancel"),
            "id": .string("  req-1  "),
        ]))
        #expect(rpcCanonical == .rpcUnaryCancel(id: "req-1"))

        let rpcFallback = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("rpc.unary.cancel"),
            "req_id": .string("req-fallback"),
        ]))
        #expect(rpcFallback == .rpcUnaryCancel(id: "req-fallback"))

        let rpcBlank = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("rpc.unary.cancel"),
            "id": .string("   "),
        ]))
        #expect(rpcBlank == nil)

        let rpcMissing = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("rpc.unary.cancel"),
        ]))
        #expect(rpcMissing == nil)

        let httpCanonical = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("http.cancel"),
            "id": .string("http-1"),
        ]))
        #expect(httpCanonical == .httpCancel(id: "http-1"))

        let httpFallback = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("http.cancel"),
            "req_id": .string("http-fallback"),
        ]))
        #expect(httpFallback == .httpCancel(id: "http-fallback"))

        let httpBlank = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("http.cancel"),
            "id": .string("\n\t "),
        ]))
        #expect(httpBlank == nil)

        let httpMissing = WebToNativeMessage.parse(.object([
            "v": .int(3),
            "type": .string("http.cancel"),
        ]))
        #expect(httpMissing == nil)
    }

    @Test("3. rpc.unary.cancel immediately cancels in-flight invokeUnary and emits zero rpcUnaryResult")
    func rpcUnaryCancelSuppressesResult() async {
        let bridgeScope = Scope.root("bridge-test")
        let recorder = MessageRecorder()
        let started = SignalGate()
        let cancelled = SignalGate()
        let release = SignalGate()
        let successHookCount = AtomicIntBox()

        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { recorder.record($0) },
            invokeUnary: { _, _, _, _ in
                try await waitForCancellationOrSignal(started: started, cancelled: cancelled, release: release)
                return .object(["ok": .bool(true)])
            },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            proxyHTTP: { _, _, _, _ in ProxiedHTTPResponse(status: 200, headers: [:], body: Data()) },
            onUnarySuccess: { _, _, _, _, _ in successHookCount.increment() }
        )

        #expect(dispatcher.handle(.rpcUnary(
            reqID: "u-1",
            deviceID: "dev-1",
            service: "aa.v3.Device",
            method: "info",
            payload: .object([:])
        )))
        await started.wait()

        #expect(dispatcher.handle(.rpcUnaryCancel(id: "u-1")))
        await cancelled.wait()

        // Dispose scope to drain the cancelled task cleanly and assert zero outbound results.
        await bridgeScope.dispose()
        #expect(recorder.snapshot().isEmpty)
        #expect(successHookCount.value == 0)
    }

    @Test("4. http.cancel immediately cancels in-flight proxyHTTP and emits zero httpResponse")
    func httpCancelSuppressesResponse() async {
        let bridgeScope = Scope.root("bridge-test")
        let recorder = MessageRecorder()
        let started = SignalGate()
        let cancelled = SignalGate()
        let release = SignalGate()

        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { recorder.record($0) },
            invokeUnary: { _, _, _, _ in .object([:]) },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            proxyHTTP: { _, _, _, _ in
                try await waitForCancellationOrSignal(started: started, cancelled: cancelled, release: release)
                return ProxiedHTTPResponse(status: 200, headers: [:], body: Data("ok".utf8))
            }
        )

        #expect(dispatcher.handle(.httpRequest(
            reqID: "h-1",
            method: "GET",
            path: "/v3/devices",
            headers: [:],
            bodyBase64: nil
        )))
        await started.wait()

        #expect(dispatcher.handle(.httpCancel(id: "h-1")))
        await cancelled.wait()

        await bridgeScope.dispose()
        #expect(recorder.snapshot().isEmpty)
    }

    @Test("5. resetRouteScope atomically cancels old unary/stream/HTTP, allows new route, and preserves terminals")
    func resetRouteScopeCancelsOldRoutePreservesTerminals() async {
        let bridgeScope = Scope.root("bridge-main")
        let recorder = MessageRecorder()
        let terminalDisposeCount = AtomicIntBox()

        let unaryStarted = SignalGate()
        let unaryCancelled = SignalGate()
        let unaryRelease = SignalGate()

        let streamStarted = SignalGate()
        let streamTerminated = SignalGate()

        let httpStarted = SignalGate()
        let httpCancelled = SignalGate()
        let httpRelease = SignalGate()

        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { recorder.record($0) },
            invokeUnary: { _, _, method, _ in
                if method == "slow_old" {
                    try await waitForCancellationOrSignal(
                        started: unaryStarted,
                        cancelled: unaryCancelled,
                        release: unaryRelease
                    )
                }
                return .object(["method": .string(method)])
            },
            openStream: { _, _, method, _ in
                if method == "watch_old" {
                    return AsyncThrowingStream { continuation in
                        continuation.onTermination = { _ in
                            streamTerminated.signal()
                        }
                        streamStarted.signal()
                    }
                }
                return AsyncThrowingStream { continuation in
                    continuation.yield(.object(["seq": .int(1)]))
                    continuation.finish()
                }
            },
            proxyHTTP: { _, path, _, _ in
                if path == "/v3/old" {
                    try await waitForCancellationOrSignal(
                        started: httpStarted,
                        cancelled: httpCancelled,
                        release: httpRelease
                    )
                }
                return ProxiedHTTPResponse(status: 200, headers: [:], body: Data("fresh".utf8))
            },
            onDisposeTerminals: {
                terminalDisposeCount.increment()
            }
        )

        dispatcher.handle(.rpcUnary(reqID: "old-u", deviceID: "d1", service: "aa.v3.Device", method: "slow_old", payload: .object([:])))
        dispatcher.handle(.rpcStreamOpen(streamID: "old-s", deviceID: "d1", service: "aa.v3.Device", method: "watch_old", payload: .object([:])))
        dispatcher.handle(.httpRequest(reqID: "old-h", method: "GET", path: "/v3/old", headers: [:], bodyBase64: nil))

        await unaryStarted.wait()
        await streamStarted.wait()
        await httpStarted.wait()

        // Switch main route: old tasks must cancel immediately, terminals must NOT be disposed.
        dispatcher.resetRouteScope()

        await unaryCancelled.wait()
        await streamTerminated.wait()
        await httpCancelled.wait()
        #expect(terminalDisposeCount.value == 0)

        // Dispatch new-route unary + stream + HTTP; all 3 must complete cleanly.
        dispatcher.handle(.rpcUnary(reqID: "new-u", deviceID: "d1", service: "aa.v3.Device", method: "info", payload: .object([:])))
        dispatcher.handle(.rpcStreamOpen(streamID: "new-s", deviceID: "d1", service: "aa.v3.Device", method: "watch_new", payload: .object([:])))
        dispatcher.handle(.httpRequest(reqID: "new-h", method: "GET", path: "/v3/new", headers: [:], bodyBase64: nil))

        let received = await recorder.waitUntil { msgs in
            let hasUnary = msgs.contains {
                if case .rpcUnaryResult(let id, true, _, _, _) = $0 { return id == "new-u" }
                return false
            }
            let hasStreamClose = msgs.contains {
                if case .rpcStreamClose(let id, nil, nil) = $0 { return id == "new-s" }
                return false
            }
            let hasHTTP = msgs.contains {
                if case .httpResponse(let id, 200, _, _, _, nil) = $0 { return id == "new-h" }
                return false
            }
            return hasUnary && hasStreamClose && hasHTTP
        }

        // Assert ZERO stale messages from old route.
        for msg in received {
            switch msg {
            case .rpcUnaryResult(let id, _, _, _, _):
                #expect(id == "new-u")
            case .rpcStreamFrame(let id, _), .rpcStreamClose(let id, _, _):
                #expect(id == "new-s")
            case .httpResponse(let id, _, _, _, _, _):
                #expect(id == "new-h")
            default:
                break
            }
        }
        #expect(terminalDisposeCount.value == 0)

        await bridgeScope.dispose()
        #expect(terminalDisposeCount.value == 1)
    }

    @Test("6. disposing parent accountScope cascades bridgeScope -> routeScope, cancels all work, and fires onDisposeTerminals once")
    func parentAccountScopeDisposeCascadesEverything() async throws {
        let accountScope = Scope.root("account")
        let bridgeScope = try accountScope.fork("bridge-main")
        let recorder = MessageRecorder()
        let terminalDisposeCount = AtomicIntBox()

        let unaryStarted = SignalGate()
        let unaryCancelled = SignalGate()
        let unaryRelease = SignalGate()

        let streamStarted = SignalGate()
        let streamTerminated = SignalGate()

        let httpStarted = SignalGate()
        let httpCancelled = SignalGate()
        let httpRelease = SignalGate()

        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { recorder.record($0) },
            invokeUnary: { _, _, _, _ in
                try await waitForCancellationOrSignal(
                    started: unaryStarted,
                    cancelled: unaryCancelled,
                    release: unaryRelease
                )
                return .object([:])
            },
            openStream: { _, _, _, _ in
                AsyncThrowingStream { continuation in
                    continuation.onTermination = { _ in
                        streamTerminated.signal()
                    }
                    streamStarted.signal()
                }
            },
            proxyHTTP: { _, _, _, _ in
                try await waitForCancellationOrSignal(
                    started: httpStarted,
                    cancelled: httpCancelled,
                    release: httpRelease
                )
                return ProxiedHTTPResponse(status: 200, headers: [:], body: Data())
            },
            onDisposeTerminals: {
                terminalDisposeCount.increment()
            }
        )

        dispatcher.handle(.rpcUnary(reqID: "u-1", deviceID: "d1", service: "aa.v3.Device", method: "info", payload: .object([:])))
        dispatcher.handle(.rpcStreamOpen(streamID: "s-1", deviceID: "d1", service: "aa.v3.Device", method: "watch", payload: .object([:])))
        dispatcher.handle(.httpRequest(reqID: "h-1", method: "GET", path: "/v3/devices", headers: [:], bodyBase64: nil))

        await unaryStarted.wait()
        await streamStarted.wait()
        await httpStarted.wait()

        await accountScope.dispose()

        await unaryCancelled.wait()
        await streamTerminated.wait()
        await httpCancelled.wait()

        #expect(bridgeScope.state == .disposed)
        #expect(recorder.snapshot().isEmpty)
        #expect(terminalDisposeCount.value == 1)
    }

    @Test("7. HTTP blob bypass triggers for >= 64 KiB or binary MIME and keeps small JSON inline")
    func httpBlobBypassAndInlineBase64() async {
        let bridgeScope = Scope.root("bridge-http")
        let recorder = MessageRecorder()
        let blobCalls = AtomicIntBox()

        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { recorder.record($0) },
            invokeUnary: { _, _, _, _ in .object([:]) },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            proxyHTTP: { _, path, _, _ in
                switch path {
                case "/v3/large":
                    return ProxiedHTTPResponse(
                        status: 200,
                        headers: ["Content-Type": "application/json; charset=utf-8"],
                        body: Data(repeating: 0x61, count: BridgeTransportDispatcher.httpBlobBypassThresholdBytes)
                    )
                case "/v3/image":
                    return ProxiedHTTPResponse(
                        status: 200,
                        headers: ["Content-Type": "image/png"],
                        body: Data([0x89, 0x50, 0x4E, 0x47])
                    )
                default:
                    return ProxiedHTTPResponse(
                        status: 200,
                        headers: ["Content-Type": "application/json"],
                        body: Data("{\"ok\":true}".utf8)
                    )
                }
            },
            registerHTTPBlob: { _, mime in
                let idx = blobCalls.increment()
                return "aa-app://blob/tok-\(idx)-\(mime)"
            }
        )

        dispatcher.handle(.httpRequest(reqID: "large", method: "GET", path: "/v3/large", headers: [:], bodyBase64: nil))
        dispatcher.handle(.httpRequest(reqID: "image", method: "GET", path: "/v3/image", headers: [:], bodyBase64: nil))
        dispatcher.handle(.httpRequest(reqID: "small", method: "GET", path: "/v3/small", headers: [:], bodyBase64: nil))

        let msgs = await recorder.waitUntil { $0.count == 3 }
        var byID: [String: (base64: String, blobURL: String?)] = [:]
        for msg in msgs {
            if case .httpResponse(let id, 200, _, let b64, let blobURL, nil) = msg {
                byID[id] = (b64, blobURL)
            }
        }

        #expect(byID["large"]?.base64 == "")
        #expect(byID["large"]?.blobURL?.hasPrefix("aa-app://blob/tok-") == true)
        #expect(byID["image"]?.base64 == "")
        #expect(byID["image"]?.blobURL?.hasSuffix("-image/png") == true)
        #expect(byID["small"]?.blobURL == nil)
        #expect(byID["small"]?.base64 == Data("{\"ok\":true}".utf8).base64EncodedString())
        #expect(blobCalls.value == 2)

        await bridgeScope.dispose()
    }
}
