import Foundation
import Testing

/// Automated monolith-prevention ratchet across the iOS app, extensions, and `AAClientCore`.
///
/// - No NEW `.swift` source file may exceed `newFileMaxLines` (1,000 lines).
/// - Pre-existing legacy files > 1,000 lines are frozen at their current ceilings below and
///   must only ratchet downward as responsibilities are split into focused modules.
/// - Explicitly asserts a non-empty scan set (no vacuous guard tests).
@Suite("iOS Architecture Ratchet Guardrails")
struct ArchitectureRatchetTests {
    private static let newFileMaxLines = 1000

    private static let legacyCeilings: [String: Int] = [
        "AgentsAnywhere/Shell/EmbeddedWebPageViewController.swift": 2820,
        "AgentsAnywhere/App/AppModel.swift": 1850,
        "AgentsAnywhere/Views/AccountSettingsSheet.swift": 2300,
        "Packages/AAClientCore/Sources/AAClientCore/Push/LiveActivityModels.swift": 2280,
        "AgentsAnywhere/Web/WebViewPool.swift": 2250,
        "AgentsAnywhere/App/LiveActivityCoordinator.swift": 2230,
        "AgentsAnywhere/Shell/SidebarView.swift": 2180,
        "AgentsAnywhere/Views/NewSessionView.swift": 1930,
        "AgentsAnywhere/Conversation/ApprovalDock.swift": 1730,
        "Packages/AAClientCore/Sources/AAClientCore/Composer/ComposerMentions.swift": 1700,
        "AgentsAnywhere/Views/DeviceSettingsSheet.swift": 1650,
        "AgentsAnywhere/Conversation/ConversationChrome.swift": 1620,
        "Packages/AAClientCore/Sources/AAClientCore/Mesh/DeviceTunnelPool.swift": 1510,
        "AgentsAnywhere/Conversation/ConversationModel.swift": 1315,
        "AgentsAnywhere/Conversation/Composer/ModelAndThinkingSheet.swift": 1270,
        "AgentsAnywhere/Views/LanConnectSheet.swift": 1250,
        "AgentsAnywhere/Views/SignInView.swift": 1050,
    ]

    private static func iosProjectRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AAClientCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // AAClientCore
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // ios-alpha / ios-v3
    }

    @Test("No new Swift mega-files (> 1,000 lines) and legacy ceilings remain frozen")
    func noNewMegaFilesAndLegacyCeilingsHold() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let scanRoots = [
            "AgentsAnywhere",
            "Packages/AAClientCore/Sources",
            "LiveActivityExtension",
            "NotificationServiceExtension",
        ].map { root.appendingPathComponent($0) }

        var swiftFiles: [URL] = []
        for dir in scanRoots where fm.fileExists(atPath: dir.path) {
            guard let enumerator = fm.enumerator(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for case let fileURL as URL in enumerator {
                let path = fileURL.path
                if path.contains("/Generated/") || path.contains("/Vendor/")
                    || path.contains("/.build/") || path.contains("/DerivedData/") {
                    continue
                }
                if fileURL.pathExtension == "swift" {
                    swiftFiles.append(fileURL)
                }
            }
        }

        // Hard wall: never allow a vacuous file-scanning guard.
        #expect(swiftFiles.count > 50, "Expected > 50 Swift source files under \(root.path), found \(swiftFiles.count)")

        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"

        var violations: [String] = []
        for fileURL in swiftFiles.sorted(by: { $0.path < $1.path }) {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            let content = try String(contentsOf: fileURL, encoding: .utf8)
            let lineCount = content.split(separator: "\n", omittingEmptySubsequences: false).count
            let ceiling = Self.legacyCeilings[rel] ?? Self.newFileMaxLines
            if lineCount > ceiling {
                violations.append(
                    "\(rel): \(lineCount) lines exceeds ratchet ceiling of \(ceiling) (extract a focused module instead of inflating this file)"
                )
            }
        }

        #expect(violations.isEmpty, "iOS monolith ratchet violated:\n\(violations.joined(separator: "\n"))")
    }

    @Test("Production Scope.root, fallbackToRoot, and ConversationSyncStateMachine boundaries hold")
    func productionScopeRootFallbackAndConversationStateMachineBoundariesHold() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let scanRoots = [
            "AgentsAnywhere",
            "Packages/AAClientCore/Sources",
            "LiveActivityExtension",
            "NotificationServiceExtension",
        ].map { root.appendingPathComponent($0) }

        var swiftFiles: [URL] = []
        for dir in scanRoots where fm.fileExists(atPath: dir.path) {
            guard let enumerator = fm.enumerator(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for case let fileURL as URL in enumerator {
                let path = fileURL.path
                if path.contains("/Generated/") || path.contains("/Vendor/")
                    || path.contains("/.build/") || path.contains("/DerivedData/") {
                    continue
                }
                if fileURL.pathExtension == "swift" {
                    swiftFiles.append(fileURL)
                }
            }
        }
        #expect(swiftFiles.count > 50, "Expected > 50 Swift source files, found \(swiftFiles.count)")

        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"
        let allowedScopeRootFiles: Set<String> = [
            "AgentsAnywhere/App/AppModel.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Scope/ScopedRegistry.swift",
        ]
        let allowedSyncStateMachineOwners: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Sync/ConversationSyncService.swift",
        ]
        let allowedDeviceScopeOwners: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Topology/DeviceTopologyService.swift",
        ]

        var violations: [String] = []
        var observedProcessRoot = false
        var observedDeviceScopeOwner = false
        for fileURL in swiftFiles.sorted(by: { $0.path < $1.path }) {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            let content = try String(contentsOf: fileURL, encoding: .utf8)
            if content.contains("Scope.root(") {
                if rel == "AgentsAnywhere/App/AppModel.swift" { observedProcessRoot = true }
                if !allowedScopeRootFiles.contains(rel) {
                    violations.append("\(rel): forbidden production Scope.root(...) — fork under a parent Scope instead")
                }
            }
            if content.range(of: #"fallbackToRoot\s*:\s*true"#, options: .regularExpression) != nil {
                violations.append("\(rel): forbidden production fallbackToRoot: true — handle disposed parent explicitly")
            }
            if content.contains("ConversationSyncStateMachine()") && !allowedSyncStateMachineOwners.contains(rel) {
                violations.append("\(rel): forbidden direct ConversationSyncStateMachine() — delegate to ConversationSyncService")
            }
            if content.range(of: #"(?:fork\(|name\s*:\s*)"device:"#, options: .regularExpression) != nil {
                if allowedDeviceScopeOwners.contains(rel) {
                    observedDeviceScopeOwner = true
                } else {
                    violations.append("\(rel): forbidden duplicate device:<id> Scope creation — mount on DeviceTopologyService via WorkspaceSyncService.ensureDeviceSlots")
                }
            }
        }
        #expect(observedProcessRoot, "Guard must observe process root Scope.root in AppModel.swift (non-vacuous check)")
        #expect(
            observedDeviceScopeOwner,
            "Guard must observe authoritative device:<id> Scope creation in DeviceTopologyService.swift (non-vacuous check)"
        )
        #expect(violations.isEmpty, "iOS Scope/SSOT boundary guard violated:\n\(violations.joined(separator: "\n"))")
    }
}
