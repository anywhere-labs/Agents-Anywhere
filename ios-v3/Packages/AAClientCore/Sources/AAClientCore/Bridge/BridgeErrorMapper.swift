// Maps Swift core/MeshCall/pairing/HTTP errors to the wire `error_code` strings
// defined in `docs/v3/mobile-bridge-v3.md` §6.3 so `web-v3/lib/mobile-embed/`
// accurately reconstructs `PairingError` and `MeshCallError`.

import Foundation
import MeshCall

public enum BridgeErrorMapper {
    public static func wireError(for error: Error) -> (code: String, message: String) {
        if let pairing = error as? PairingError {
            return (pairing.code.rawValue, pairing.message)
        }
        if let mesh = error as? MeshCallError {
            return (mesh.code.rawValue, mesh.message)
        }
        if let http = error as? ControlHTTPError {
            switch http {
            case .invalidRelativePath(let path):
                return ("invalid_argument", "非法相对路径：\(path)")
            case .invalidServerURL(let url):
                return ("invalid_argument", "无效服务器地址：\(url)")
            case .unauthorized(let msg):
                return ("unauthenticated", msg)
            case .forbidden(let msg, let code):
                return (code ?? "permission_denied", msg)
            case .notFound(let msg, let code):
                return (code ?? "not_found", msg)
            case .serverError(let status, let code, let msg):
                if status == 401 { return ("unauthenticated", msg) }
                if status == 403 { return ("permission_denied", msg) }
                if status == 404 { return ("not_found", msg) }
                return (code ?? "internal", msg)
            case .network(let msg):
                return ("unavailable", msg)
            }
        }
        if error is CancellationError {
            return ("cancelled", "操作已取消")
        }
        return ("internal", error.localizedDescription)
    }
}
