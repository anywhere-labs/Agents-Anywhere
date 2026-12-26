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

    @Test("DomainServices contracts are non-empty protocols (empty marker protocols forbidden)")
    func domainContractsAreNonEmptyProtocols() throws {
        let root = Self.iosProjectRoot()
        let fileURL = root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore/Services/DomainServices.swift")
        let raw = try String(contentsOf: fileURL, encoding: .utf8)
        let withoutBlockComments = raw.replacingOccurrences(
            of: #"/\*[\s\S]*?\*/"#,
            with: "",
            options: .regularExpression
        )
        let stripped = withoutBlockComments.replacingOccurrences(
            of: #"(?m)//.*$"#,
            with: "",
            options: .regularExpression
        )

        let requiredDomains = [
            "WorkspaceSyncDomain",
            "ConversationSyncDomain",
            "DeviceTrustDomain",
            "BridgeTransportDomain",
            "LocalConfigDomain",
        ]
        var violations: [String] = []
        let nsStripped = stripped as NSString
        for name in requiredDomains {
            let pattern = #"public\s+protocol\s+"# + name + #"\s*:\s*Sendable\s*\{"#
            let regex = try NSRegularExpression(pattern: pattern)
            guard let match = regex.firstMatch(
                in: stripped,
                range: NSRange(location: 0, length: nsStripped.length)
            ) else {
                violations.append("\(name) must declare a non-empty protocol body (empty marker protocols are forbidden)")
                continue
            }
            let openBraceOffset = match.range.location + match.range.length - 1
            var depth = 0
            var closeOffset = -1
            for offset in openBraceOffset..<nsStripped.length {
                let ch = nsStripped.character(at: offset)
                if ch == 123 { // '{'
                    depth += 1
                } else if ch == 125 { // '}'
                    depth -= 1
                    if depth == 0 {
                        closeOffset = offset
                        break
                    }
                }
            }
            let body: String = if closeOffset > openBraceOffset {
                nsStripped.substring(with: NSRange(location: openBraceOffset + 1, length: closeOffset - openBraceOffset - 1))
            } else {
                ""
            }
            let memberRegex = try NSRegularExpression(pattern: #"\b(?:var|func)\s+"#)
            let memberCount = memberRegex.numberOfMatches(
                in: body,
                range: NSRange(location: 0, length: (body as NSString).length)
            )
            if memberCount < 3 {
                violations.append("\(name) declares only \(memberCount) member(s); domain contracts must expose real consumer methods")
            }
        }

        #expect(violations.isEmpty, "iOS DomainServices contract guard violated:\n\(violations.joined(separator: "\n"))")
    }

    @Test("LocalConfigService boundary holds: zero UserDefaults in AAClientCore and AppModel/views")
    func localConfigMigrationBoundaryHolds() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let scanRoots = [
            "AgentsAnywhere",
            "Packages/AAClientCore/Sources",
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

        let allowedUserDefaultsFiles: Set<String> = [
            "AgentsAnywhere/Data/UserDefaultsKvStorage.swift",
        ]
        let userDefaultsRegex = try NSRegularExpression(pattern: #"\bUserDefaults\b"#)

        var violations: [String] = []
        var observedKvDriver = false
        var observedDomainKeyMount = false
        for fileURL in swiftFiles.sorted(by: { $0.path < $1.path }) {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            let raw = try String(contentsOf: fileURL, encoding: .utf8)
            let withoutBlockComments = raw.replacingOccurrences(
                of: #"/\*[\s\S]*?\*/"#,
                with: "",
                options: .regularExpression
            )
            let stripped = withoutBlockComments.replacingOccurrences(
                of: #"(?m)//.*$"#,
                with: "",
                options: .regularExpression
            )

            if rel == "AgentsAnywhere/Data/UserDefaultsKvStorage.swift" {
                observedKvDriver = true
            }
            if stripped.contains("DomainKeys.localConfig") || stripped.contains("localConfigService") {
                observedDomainKeyMount = true
            }
            let nsStripped = stripped as NSString
            if userDefaultsRegex.firstMatch(in: stripped, range: NSRange(location: 0, length: nsStripped.length)) != nil {
                if !allowedUserDefaultsFiles.contains(rel) {
                    violations.append(
                        "\(rel): forbidden direct UserDefaults usage — route through LocalConfigDomain / UserDefaultsKvStorage"
                    )
                }
            }
        }

        #expect(observedKvDriver, "Guard must observe UserDefaultsKvStorage.swift (non-vacuous check)")
        #expect(observedDomainKeyMount, "Guard must observe LocalConfigDomain production wiring (non-vacuous check)")
        #expect(violations.isEmpty, "iOS LocalConfigService boundary guard violated:\n\(violations.joined(separator: "\n"))")
    }
}
