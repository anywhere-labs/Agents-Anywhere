import Foundation
import UniformTypeIdentifiers
import WebKit

/// Serves the signed local `WebBundle/` directory over `aa-app://app/` with strict CSP and path-traversal protection.
/// HTTP API calls to `server-v3` do NOT flow through this scheme handler — they go through `aa.native/3`'s
/// `http.request` channel via Swift `URLSession`, avoiding WKURLSchemeHandler POST-body and CORS pitfalls.
final class StaticBundleSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "aa-app"
    /// Canonical Next.js `AA_MOBILE_EMBED=1` static export entry (`out-mobile/index.html`,
    /// per `docs/v3/mobile-bridge-v3.md` §8), also matching `WebFallback/index.html`.
    static let entryURL = URL(string: "aa-app://app/index.html")!

    private let bundleRoot: URL

    init(bundleRoot: URL) {
        self.bundleRoot = bundleRoot.standardizedFileURL
        super.init()
    }

    static func defaultBundleRoot() -> URL {
        if let bundled = Bundle.main.url(forResource: "WebBundle", withExtension: nil) {
            return bundled
        }
        return Bundle.main.bundleURL.appendingPathComponent("WebBundle", isDirectory: true)
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        let fileURL = resolveFile(for: url)
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else {
            #if DEBUG
            NSLog("[StaticBundle] 404 for %@", url.absoluteString)
            #endif
            let response = HTTPURLResponse(
                url: url,
                statusCode: 404,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/plain; charset=utf-8"]
            )!
            urlSchemeTask.didReceive(response)
            urlSchemeTask.didReceive(Data("Not Found".utf8))
            urlSchemeTask.didFinish()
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

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}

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
        case "woff2": return "font/woff2"
        default:
            if let ut = UTType(filenameExtension: url.pathExtension), let preferred = ut.preferredMIMEType {
                return preferred
            }
            return "application/octet-stream"
        }
    }
}
