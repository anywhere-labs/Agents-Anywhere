// Cordis-Lite v0.3 peripheral `HttpService` contract, `URLSession` production driver
// (`URLSessionHttpService`), and deterministic in-memory test driver (`MockHttpService`).
//
// Invariants:
// - Scope cancellation: already-disposed scopes fail fast with `CancellationError` before any
//   network request; in-flight calls link both caller Task cancellation and `scope.onAbort` to
//   `URLSessionDataTask.cancel()`, detaching the abort listener in `defer` (zero listener leaks).
// - Cancelled requests always surface `CancellationError` (never wrapped as network error).
// - OWASP hygiene: `description` omits headers (Authorization/Cookie) and body contents.

import Foundation

public struct HttpRequest: Sendable, Hashable, CustomStringConvertible {
    public var method: String
    public var url: String
    public var headers: [String: String]
    public var body: Data?
    public var timeoutMs: Int64?
    public var followRedirects: Bool

    public init(
        method: String,
        url: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int64? = nil,
        followRedirects: Bool = true
    ) {
        self.method = method
        self.url = url
        self.headers = headers
        self.body = body
        self.timeoutMs = timeoutMs
        self.followRedirects = followRedirects
    }

    public func header(_ name: String) -> String? {
        headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
    }

    public var description: String {
        "HttpRequest(method=\(method), url=\(url), headerCount=\(headers.count), bodyBytes=\(body?.count ?? 0))"
    }
}

public struct HttpResponse: Sendable, Hashable, CustomStringConvertible {
    public var status: Int
    public var headers: [String: String]
    public var body: Data

    public init(
        status: Int,
        headers: [String: String] = [:],
        body: Data = Data()
    ) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public var isSuccessful: Bool {
        (200..<300).contains(status)
    }

    /// Case-insensitive header lookup.
    public func header(_ name: String) -> String? {
        headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
    }

    public func bodyString() -> String {
        String(decoding: body, as: UTF8.self)
    }

    public var description: String {
        "HttpResponse(status=\(status), headerCount=\(headers.count), bodyBytes=\(body.count))"
    }
}

public protocol HttpService: Sendable {
    func request(_ req: HttpRequest, scope: Scope?) async throws -> HttpResponse
    func upload(
        _ req: HttpRequest,
        onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)?,
        scope: Scope?
    ) async throws -> HttpResponse
}

public extension HttpService {
    func request(_ req: HttpRequest) async throws -> HttpResponse {
        try await request(req, scope: nil)
    }

    func upload(
        _ req: HttpRequest,
        onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)? = nil,
        scope: Scope? = nil
    ) async throws -> HttpResponse {
        let response = try await request(req, scope: scope)
        if let total = req.body?.count {
            onBytesSent?(Int64(total), Int64(total))
        }
        return response
    }
}

private final class NoRedirectTaskDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private final class HttpUploadTaskDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let followRedirects: Bool
    private let onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)?

    init(
        followRedirects: Bool,
        onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)?
    ) {
        self.followRedirects = followRedirects
        self.onBytesSent = onBytesSent
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(followRedirects ? request : nil)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        onBytesSent?(totalBytesSent, totalBytesExpectedToSend)
    }
}

private final class HttpRequestCancellationState: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var settled = false
    private var task: URLSessionDataTask?
    private var continuation: CheckedContinuation<(Data, URLResponse), Error>?

    var isCancelled: Bool {
        lock.withLock { cancelled }
    }

    func attach(
        continuation: CheckedContinuation<(Data, URLResponse), Error>,
        task: URLSessionDataTask
    ) -> Bool {
        let shouldFailImmediately: Bool = lock.withLock {
            if cancelled || settled {
                settled = true
                return true
            }
            self.continuation = continuation
            self.task = task
            return false
        }
        if shouldFailImmediately {
            task.cancel()
            continuation.resume(throwing: CancellationError())
            return false
        }
        return true
    }

    func cancel() {
        let (taskToCancel, contToResume): (URLSessionDataTask?, CheckedContinuation<(Data, URLResponse), Error>?) =
            lock.withLock {
                cancelled = true
                let t = task
                task = nil
                guard !settled else { return (t, nil) }
                settled = true
                let c = continuation
                continuation = nil
                return (t, c)
            }
        taskToCancel?.cancel()
        contToResume?.resume(throwing: CancellationError())
    }

    func finish(_ result: Result<(Data, URLResponse), Error>) {
        let cont: CheckedContinuation<(Data, URLResponse), Error>? = lock.withLock {
            task = nil
            guard !settled else { return nil }
            settled = true
            let c = continuation
            continuation = nil
            return c
        }
        cont?.resume(with: result)
    }
}

public final class URLSessionHttpService: HttpService, @unchecked Sendable {
    private let session: URLSession
    private let ownsSession: Bool

    public init(session: URLSession = .shared, ownsSession: Bool = false) {
        self.session = session
        self.ownsSession = ownsSession
    }

    deinit {
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    /// Direct-dial `URLSession` driver for LAN/VPN HTTP calls.
    /// Sets `connectionProxyDictionary = [:]` so system HTTP/SOCKS proxies configured for internet traffic
    /// never hijack local LAN or Tailscale/WireGuard VPN endpoints.
    public static func directLan() -> URLSessionHttpService {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        #if os(iOS) || os(macOS) || os(tvOS) || os(visionOS)
        config.connectionProxyDictionary = [:]
        #endif
        return URLSessionHttpService(session: URLSession(configuration: config), ownsSession: true)
    }

    /// Ephemeral anonymous `URLSession` driver with cookies, credentials, and caching completely disabled
    /// (used by anonymous telemetry uploads).
    public static func ephemeralAnonymous(
        timeoutSeconds: TimeInterval = TelemetryContract.defaultRequestTimeoutSeconds
    ) -> URLSessionHttpService {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = max(1, timeoutSeconds)
        config.timeoutIntervalForResource = max(2, timeoutSeconds + 2)
        config.httpAdditionalHeaders = nil
        return URLSessionHttpService(session: URLSession(configuration: config), ownsSession: true)
    }

    public func upload(
        _ req: HttpRequest,
        onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)?,
        scope: Scope?
    ) async throws -> HttpResponse {
        if scope?.isDisposed == true {
            throw CancellationError()
        }
        try Task.checkCancellation()
        guard let url = URL(string: req.url) else {
            throw URLError(.badURL)
        }

        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = req.method.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if let timeoutMs = req.timeoutMs, timeoutMs > 0 {
            urlRequest.timeoutInterval = Double(timeoutMs) / 1000.0
        }
        for (key, value) in req.headers {
            urlRequest.setValue(value, forHTTPHeaderField: key)
        }
        let bodyData = req.body ?? Data()

        let state = HttpRequestCancellationState()
        let detachAbort = scope?.onAbort {
            state.cancel()
        }
        defer {
            detachAbort?()
        }

        if state.isCancelled || scope?.isDisposed == true {
            throw CancellationError()
        }

        let uploadDelegate = HttpUploadTaskDelegate(
            followRedirects: req.followRedirects,
            onBytesSent: onBytesSent
        )
        let (data, response) = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                let uploadTask = session.uploadTask(with: urlRequest, from: bodyData) { data, response, error in
                    _ = uploadDelegate
                    if state.isCancelled || scope?.isDisposed == true {
                        state.finish(.failure(CancellationError()))
                        return
                    }
                    if let error {
                        if let urlErr = error as? URLError, urlErr.code == .cancelled {
                            state.finish(.failure(CancellationError()))
                        } else {
                            state.finish(.failure(error))
                        }
                        return
                    }
                    guard let response else {
                        state.finish(.failure(URLError(.badServerResponse)))
                        return
                    }
                    state.finish(.success((data ?? Data(), response)))
                }
                uploadTask.delegate = uploadDelegate
                if state.attach(continuation: continuation, task: uploadTask) {
                    uploadTask.resume()
                }
            }
        } onCancel: {
            state.cancel()
        }

        if scope?.isDisposed == true || Task.isCancelled {
            throw CancellationError()
        }
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        var respHeaders: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            if let ks = k as? String, let vs = v as? String {
                respHeaders[ks.lowercased()] = vs
            }
        }
        return HttpResponse(status: http.statusCode, headers: respHeaders, body: data)
    }

    public func request(_ req: HttpRequest, scope: Scope?) async throws -> HttpResponse {
        if scope?.isDisposed == true {
            throw CancellationError()
        }
        try Task.checkCancellation()
        guard let url = URL(string: req.url) else {
            throw URLError(.badURL)
        }

        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = req.method.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        urlRequest.httpBody = req.body
        if let timeoutMs = req.timeoutMs, timeoutMs > 0 {
            urlRequest.timeoutInterval = Double(timeoutMs) / 1000.0
        }
        for (key, value) in req.headers {
            urlRequest.setValue(value, forHTTPHeaderField: key)
        }

        let state = HttpRequestCancellationState()
        let detachAbort = scope?.onAbort {
            state.cancel()
        }
        defer {
            detachAbort?()
        }

        if state.isCancelled || scope?.isDisposed == true {
            throw CancellationError()
        }

        let noRedirectDelegate: NoRedirectTaskDelegate? = req.followRedirects ? nil : NoRedirectTaskDelegate()
        let (data, response) = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                let dataTask = session.dataTask(with: urlRequest) { data, response, error in
                    if state.isCancelled || scope?.isDisposed == true {
                        state.finish(.failure(CancellationError()))
                        return
                    }
                    if let error {
                        if let urlErr = error as? URLError, urlErr.code == .cancelled {
                            state.finish(.failure(CancellationError()))
                        } else {
                            state.finish(.failure(error))
                        }
                        return
                    }
                    guard let response else {
                        state.finish(.failure(URLError(.badServerResponse)))
                        return
                    }
                    state.finish(.success((data ?? Data(), response)))
                }
                if let noRedirectDelegate {
                    dataTask.delegate = noRedirectDelegate
                }
                if state.attach(continuation: continuation, task: dataTask) {
                    dataTask.resume()
                }
            }
        } onCancel: {
            state.cancel()
        }

        if scope?.isDisposed == true || Task.isCancelled {
            throw CancellationError()
        }
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        var respHeaders: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            if let ks = k as? String, let vs = v as? String {
                respHeaders[ks.lowercased()] = vs
            }
        }
        return HttpResponse(status: http.statusCode, headers: respHeaders, body: data)
    }
}

/// Deterministic in-memory `HttpService` test driver supporting FIFO queued responses, fallback
/// handlers, recorded request inspection, and full `Scope` cancellation parity.
public final class MockHttpService: HttpService, @unchecked Sendable {
    public typealias Handler = @Sendable (HttpRequest) async throws -> HttpResponse

    private let lock = NSLock()
    private var queue: [Handler] = []
    private var fallbackHandler: Handler?
    private var recorded: [HttpRequest] = []

    public init(defaultHandler: Handler? = nil) {
        self.fallbackHandler = defaultHandler
    }

    public var recordedRequests: [HttpRequest] {
        lock.withLock { recorded }
    }

    public func enqueue(_ response: HttpResponse) {
        lock.withLock { queue.append { _ in response } }
    }

    public func enqueueJSON(
        status: Int = 200,
        json: String,
        headers: [String: String] = ["Content-Type": "application/json"]
    ) {
        enqueue(HttpResponse(status: status, headers: headers, body: Data(json.utf8)))
    }

    public func enqueueError(_ error: any Error & Sendable) {
        lock.withLock { queue.append { _ in throw error } }
    }

    public func enqueueHandler(_ handler: @escaping Handler) {
        lock.withLock { queue.append(handler) }
    }

    public func setHandler(_ handler: Handler?) {
        lock.withLock { fallbackHandler = handler }
    }

    public func clear() {
        lock.withLock {
            queue.removeAll()
            recorded.removeAll()
        }
    }

    public func request(_ req: HttpRequest, scope: Scope?) async throws -> HttpResponse {
        if scope?.isDisposed == true {
            throw CancellationError()
        }
        try Task.checkCancellation()

        let handler: Handler? = lock.withLock {
            recorded.append(req)
            if !queue.isEmpty {
                return queue.removeFirst()
            }
            return fallbackHandler
        }
        guard let handler else {
            throw ControlHTTPError.network("MockHttpService has no queued response or handler for \(req.method) \(req.url)")
        }

        guard let scope else {
            return try await handler(req)
        }
        let task = Task<HttpResponse, Error> {
            try await handler(req)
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

    public func upload(
        _ req: HttpRequest,
        onBytesSent: (@Sendable (_ totalBytesSent: Int64, _ totalBytesExpected: Int64) -> Void)?,
        scope: Scope?
    ) async throws -> HttpResponse {
        let total = Int64(req.body?.count ?? 0)
        if total > 0, let onBytesSent {
            let half = total / 2
            if half > 0 {
                onBytesSent(half, total)
            }
            onBytesSent(total, total)
        }
        return try await request(req, scope: scope)
    }
}
