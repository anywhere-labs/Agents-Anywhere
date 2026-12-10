// DEBUG-only launch automation hooks for Simulator E2E verification against local `server-v3` + `connector-v3`.
// Compiled out completely in Release builds.
//
// Supported environment variables (pass via `SIMCTL_CHILD_*` with `xcrun simctl launch`):
// - `AA_DEBUG_SERVER_URL` + `AA_DEBUG_EMAIL` + `AA_DEBUG_PASSWORD`: perform real local login on launch
// - `AA_DEBUG_ROUTE`: optional initial route (`drive`, `device:<id>`, `chat:<deviceID>:<sessionID>`)
// - `AA_DEBUG_OPEN_SIDEBAR=1`: open the slide-over sidebar drawer right after shell appears
// - `AA_DEBUG_OPEN_SETTINGS=1`: present Settings sheet right after login

#if DEBUG
import AAClientCore
import Foundation

@MainActor
enum DebugLaunch {
    private static var env: [String: String] { ProcessInfo.processInfo.environment }

    static var shouldOpenSidebarOnLaunch: Bool {
        env["AA_DEBUG_OPEN_SIDEBAR"] == "1"
    }

    static var shouldSkipPushPrompt: Bool {
        env["AA_DEBUG_SKIP_PUSH_PROMPT"] == "1" || env["AA_DEBUG_SERVER_URL"] != nil
    }

    /// Returns `true` if a debug launch flow handled authentication bootstrap.
    static func apply(to model: AppModel) async -> Bool {
        if let server = env["AA_DEBUG_SERVER_URL"], !server.isEmpty,
           let email = env["AA_DEBUG_EMAIL"], !email.isEmpty,
           let password = env["AA_DEBUG_PASSWORD"], !password.isEmpty {
            do {
                try await model.signInLocal(serverURL: server, email: email, password: password)
                applyPostAuthOptions(to: model)
                return true
            } catch {
                NSLog("[DebugLaunch] auto signInLocal failed: %@", error.localizedDescription)
                return false
            }
        }
        return false
    }

    static func applyPostAuthOptions(to model: AppModel) {
        if let route = env["AA_DEBUG_ROUTE"], !route.isEmpty {
            if route == "drive" {
                model.destination = .drive(path: "/")
            } else if route.hasPrefix("device:") {
                model.destination = .device(deviceID: String(route.dropFirst("device:".count)))
            } else if route.hasPrefix("chat:") {
                let rest = String(route.dropFirst("chat:".count))
                let parts = rest.split(separator: ":", maxSplits: 1).map(String.init)
                if parts.count == 2 {
                    model.destination = .conversation(deviceID: parts[0], sessionID: parts[1])
                }
            }
        }
        if env["AA_DEBUG_OPEN_SETTINGS"] == "1" {
            model.showingSettings = true
        }
    }
}
#endif
