import Foundation
import UniformTypeIdentifiers
import WebKit

/// Thread-safe, byte-budgeted LRU store backing `aa-app://blob/<token>` and `aa-app://device-file/...`
/// so large HTTP bodies, chat attachment images, and device media flow directly through WebKit's native
/// binary URLScheme pipeline with zero Base64 bloat and zero JS-bridge head-of-line blocking.
nonisolated final class NativeBlobStore: @unchecked Sendable {
    struct Entry: Sendable {
        let token: String
        let cacheKey: String?
        let data: Data
        let mimeType: String
        let createdAt: Date
    }

    static let shared = NativeBlobStore()

    private let lock = NSLock()
    private let maxBytes: Int
    private let maxEntries: Int
    private let ttlSeconds: TimeInterval
    private var entriesByToken: [String: Entry] = [:]
    private var tokenByCacheKey: [String: String] = [:]
    private var lruOrder: [String] = []
    private var totalBytes = 0

    init(
        maxBytes: Int = 48 * 1024 * 1024,
        maxEntries: Int = 96,
        ttlSeconds: TimeInterval = 300
    ) {
        self.maxBytes = maxBytes
        self.maxEntries = maxEntries
        self.ttlSeconds = ttlSeconds
    }

    @discardableResult
    func store(data: Data, mimeType: String, cacheKey: String? = nil) -> String {
        let token = UUID().uuidString.lowercased()
        let entry = Entry(
            token: token,
            cacheKey: cacheKey,
            data: data,
            mimeType: mimeType,
            createdAt: Date()
        )
        lock.withLock {
            if let cacheKey, let prevToken = tokenByCacheKey[cacheKey] {
                removeLocked(token: prevToken)
            }
            entriesByToken[token] = entry
            if let cacheKey {
                tokenByCacheKey[cacheKey] = token
            }
            lruOrder.append(token)
            totalBytes += data.count
            evictLocked(now: entry.createdAt)
        }
        return "\(StaticBundleSchemeHandler.scheme)://blob/\(token)"
    }

    func fetch(token: String) -> Entry? {
        let now = Date()
        return lock.withLock {
            guard let entry = entriesByToken[token] else { return nil }
            if now.timeIntervalSince(entry.createdAt) > ttlSeconds {
                removeLocked(token: token)
                return nil
            }
            touchLocked(token: token)
            return entry
        }
    }

    func fetchByCacheKey(_ cacheKey: String) -> Entry? {
        let now = Date()
        return lock.withLock {
            guard let token = tokenByCacheKey[cacheKey],
                  let entry = entriesByToken[token]
            else { return nil }
            if now.timeIntervalSince(entry.createdAt) > ttlSeconds {
                removeLocked(token: token)
                return nil
            }
            touchLocked(token: token)
            return entry
        }
    }

    func invalidate(cacheKey: String) {
        lock.withLock {
            if let token = tokenByCacheKey[cacheKey] {
                removeLocked(token: token)
            }
        }
    }

    private func touchLocked(token: String) {
        if let idx = lruOrder.firstIndex(of: token) {
            lruOrder.remove(at: idx)
            lruOrder.append(token)
        }
    }

    private func removeLocked(token: String) {
        if let removed = entriesByToken.removeValue(forKey: token) {
            totalBytes = max(0, totalBytes - removed.data.count)
            if let key = removed.cacheKey, tokenByCacheKey[key] == token {
                tokenByCacheKey.removeValue(forKey: key)
            }
        }
        lruOrder.removeAll { $0 == token }
    }

    private func evictLocked(now: Date) {
        // Evict expired first.
        let expired = entriesByToken.values
            .filter { now.timeIntervalSince($0.createdAt) > ttlSeconds }
            .map(\.token)
        for token in expired {
            removeLocked(token: token)
        }
        // Evict oldest until within budget (always retaining the newest stored item).
        while (totalBytes > maxBytes || entriesByToken.count > maxEntries), lruOrder.count > 1 {
            let oldest = lruOrder.removeFirst()
            if let removed = entriesByToken.removeValue(forKey: oldest) {
                totalBytes = max(0, totalBytes - removed.data.count)
                if let key = removed.cacheKey, tokenByCacheKey[key] == oldest {
                    tokenByCacheKey.removeValue(forKey: key)
                }
            }
        }
    }
}

/// Serves the signed local `WebBundle/` directory over `aa-app://app/` with strict CSP and path-traversal protection,
/// plus two high-speed local binary bypass routes:
/// - `aa-app://blob/<token>`: zero-Base64 binary delivery for large `http.response` payloads.
/// - `aa-app://device-file/<deviceID>?path=<path>&mime=<mime>`: direct binary streaming for chat images & device media.
final class StaticBundleSchemeHandler: NSObject, WKURLSchemeHandler {
    nonisolated static let scheme = "aa-app"
    /// Canonical Next.js `AA_MOBILE_EMBED=1` static export entry (`out-mobile/index.html`,
    /// per `docs/v3/mobile-bridge-v3.md` §8), also matching `WebFallback/index.html`.
    static let entryURL = URL(string: "aa-app://app/index.html")!

    typealias DeviceFileLoader = @Sendable (_ deviceID: String, _ path: String, _ maxBytes: Int) async throws -> (data: Data, mimeType: String?)

    private let bundleRoot: URL
    private let blobStore: NativeBlobStore
    private var activeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    var deviceFileLoader: DeviceFileLoader?

    init(bundleRoot: URL, blobStore: NativeBlobStore = .shared) {
        self.bundleRoot = bundleRoot.standardizedFileURL
        self.blobStore = blobStore
        super.init()
    }

    static func defaultBundleRoot() -> URL {
        if let bundled = Bundle.main.url(forResource: "WebBundle", withExtension: nil) {
            return bundled
        }
        return Bundle.main.bundleURL.appendingPathComponent("WebBundle", isDirectory: true)
    }

    static func deviceFileCacheKey(deviceID: String, path: String) -> String {
        "device-file:\(deviceID):\(path)"
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        // Route 1: Zero-Base64 binary blob bypass (`aa-app://blob/<token>`).
        if url.host == "blob" {
            handleBlobRequest(url: url, task: urlSchemeTask)
            return
        }

        // Route 2: Direct native device binary file stream (`aa-app://device-file/<deviceID>?path=...`).
        if url.host == "device-file" {
            handleDeviceFileRequest(url: url, task: urlSchemeTask)
            return
        }

        // Route 3: Signed local `WebBundle/` static assets (`aa-app://app/...`).
        let fileURL = resolveFile(for: url)
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else {
            #if DEBUG
            NSLog("[StaticBundle] 404 for %@", url.absoluteString)
            #endif
            finishWithStatus(404, body: Data("Not Found".utf8), mimeType: "text/plain; charset=utf-8", url: url, task: urlSchemeTask)
            return
        }

        let mime = Self.mimeType(for: fileURL)
        let headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": String(data.count),
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'self' aa-app:; img-src 'self' aa-app: data: blob: https: http:; font-src 'self' aa-app: data:; style-src 'self' aa-app: 'unsafe-inline'; script-src 'self' aa-app: 'unsafe-inline'; connect-src 'self' aa-app: data: blob: https: http:;",
        ]
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask)
        if let running = activeTasks.removeValue(forKey: key) {
            running.cancel()
        }
    }

    // MARK: - Binary Bypass Handlers

    private func handleBlobRequest(url: URL, task: any WKURLSchemeTask) {
        let token = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !token.isEmpty, let entry = blobStore.fetch(token: token) else {
            finishWithStatus(404, body: Data("Blob Not Found".utf8), mimeType: "text/plain; charset=utf-8", url: url, task: task)
            return
        }
        finishWithBinary(entry.data, mimeType: entry.mimeType, url: url, task: task, cacheControl: "private, max-age=120")
    }

    private func handleDeviceFileRequest(url: URL, task: any WKURLSchemeTask) {
        let deviceID = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let path = comps?.queryItems?.first(where: { $0.name == "path" })?.value ?? ""
        let requestedMime = comps?.queryItems?.first(where: { $0.name == "mime" })?.value
        let requestedMax = comps?.queryItems?.first(where: { $0.name == "max_bytes" })?.value.flatMap(Int.init)
        let maxBytes = min(max(1024, requestedMax ?? (8 * 1024 * 1024)), 10 * 1024 * 1024)
        let reloadParam = comps?.queryItems?.first(where: { $0.name == "reload" })?.value?.lowercased()
        let versionParam = comps?.queryItems?.first(where: { $0.name == "v" })?.value
        let bypassCache = reloadParam == "1" || reloadParam == "true" || (versionParam?.isEmpty == false)

        guard !deviceID.isEmpty, !path.isEmpty else {
            finishWithStatus(400, body: Data("Missing deviceID or path".utf8), mimeType: "text/plain; charset=utf-8", url: url, task: task)
            return
        }

        let cacheKey = Self.deviceFileCacheKey(deviceID: deviceID, path: path)
        if !bypassCache, let cached = blobStore.fetchByCacheKey(cacheKey) {
            let mime = (requestedMime?.isEmpty == false ? requestedMime! : nil) ?? cached.mimeType
            finishWithBinary(cached.data, mimeType: mime, url: url, task: task, cacheControl: "private, max-age=300")
            return
        }
        if bypassCache {
            blobStore.invalidate(cacheKey: cacheKey)
        }

        guard let loader = deviceFileLoader else {
            finishWithStatus(503, body: Data("Device loader unavailable".utf8), mimeType: "text/plain; charset=utf-8", url: url, task: task)
            return
        }

        let taskKey = ObjectIdentifier(task)
        let store = blobStore
        let responseCacheControl = bypassCache ? "no-store" : "private, max-age=300"
        let asyncJob = Task { [weak self] in
            do {
                let loaded = try await loader(deviceID, path, maxBytes)
                let fallbackMime = Self.mimeType(for: URL(fileURLWithPath: path))
                let finalMime = (loaded.mimeType?.isEmpty == false ? loaded.mimeType : nil)
                    ?? (requestedMime?.isEmpty == false ? requestedMime : nil)
                    ?? fallbackMime
                store.store(data: loaded.data, mimeType: finalMime, cacheKey: cacheKey)
                await MainActor.run {
                    guard let self, self.activeTasks.removeValue(forKey: taskKey) != nil else { return }
                    self.finishWithBinary(loaded.data, mimeType: finalMime, url: url, task: task, cacheControl: responseCacheControl)
                }
            } catch {
                await MainActor.run {
                    guard let self, self.activeTasks.removeValue(forKey: taskKey) != nil else { return }
                    self.finishWithStatus(
                        502,
                        body: Data(error.localizedDescription.utf8),
                        mimeType: "text/plain; charset=utf-8",
                        url: url,
                        task: task
                    )
                }
            }
        }
        activeTasks[taskKey] = asyncJob
    }

    private func finishWithBinary(
        _ data: Data,
        mimeType: String,
        url: URL,
        task: any WKURLSchemeTask,
        cacheControl: String
    ) {
        let headers: [String: String] = [
            "Content-Type": mimeType,
            "Content-Length": String(data.count),
            "Cache-Control": cacheControl,
            "Access-Control-Allow-Origin": "\(Self.scheme)://app",
            "X-Content-Type-Options": "nosniff",
        ]
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    private func finishWithStatus(
        _ status: Int,
        body: Data,
        mimeType: String,
        url: URL,
        task: any WKURLSchemeTask
    ) {
        let headers: [String: String] = [
            "Content-Type": mimeType,
            "Content-Length": String(body.count),
            "Access-Control-Allow-Origin": "\(Self.scheme)://app",
        ]
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    // MARK: - Static Bundle Resolution

    private func resolveFile(for url: URL) -> URL? {
        var rel = url.path
        if rel.isEmpty || rel == "/" {
            rel = "/index.html"
        }
        let cleaned = rel.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let candidate = bundleRoot.appendingPathComponent(cleaned).standardizedFileURL
        guard candidate.path.hasPrefix(bundleRoot.path) else {
            return nil
        }
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDir) {
            if isDir.boolValue {
                let idx = candidate.appendingPathComponent("index.html")
                return FileManager.default.fileExists(atPath: idx.path) ? idx : nil
            }
            return candidate
        }
        // Static SPA fallback to root `index.html`.
        let fallback = bundleRoot.appendingPathComponent("index.html")
        return FileManager.default.fileExists(atPath: fallback.path) ? fallback : nil
    }

    private static func mimeType(for url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "txt": return "text/plain; charset=utf-8"
        case "wasm": return "application/wasm"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "heic", "heif": return "image/heic"
        case "pdf": return "application/pdf"
        case "woff2": return "font/woff2"
        default:
            if let ut = UTType(filenameExtension: url.pathExtension), let preferred = ut.preferredMIMEType {
                return preferred
            }
            return "application/octet-stream"
        }
    }
}
