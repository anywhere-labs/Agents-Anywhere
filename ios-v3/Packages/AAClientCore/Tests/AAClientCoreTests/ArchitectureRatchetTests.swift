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
        "AgentsAnywhere/Shell/EmbeddedWebPageViewController.swift": 2660,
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
        "Packages/AAClientCore/Sources/AAClientCore/Mesh/DeviceTunnelPool.swift": 1410,
        "AgentsAnywhere/Conversation/ConversationModel.swift": 1230,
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
            "Packages/AAClientCore/Sources/AAClientCore/Kernel/AppKernel.swift",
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
                if rel == "Packages/AAClientCore/Sources/AAClientCore/Kernel/AppKernel.swift" { observedProcessRoot = true }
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
        #expect(observedProcessRoot, "Guard must observe process root Scope.root in AppKernel.swift (non-vacuous check)")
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

    @Test("LocalConfigService boundary holds: zero UserDefaults in AAClientCore and AppShellAssembly/views")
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

    private static func stripSwiftComments(_ raw: String) -> String {
        let withoutBlockComments = raw.replacingOccurrences(
            of: #"/\*[\s\S]*?\*/"#,
            with: "",
            options: .regularExpression
        )
        return withoutBlockComments.replacingOccurrences(
            of: #"(?m)//.*$"#,
            with: "",
            options: .regularExpression
        )
    }

    private static func collectAAClientCoreSwiftFiles(root: URL) -> [(rel: String, url: URL)] {
        let fm = FileManager.default
        let coreDir = root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore")
        guard fm.fileExists(atPath: coreDir.path),
              let enumerator = fm.enumerator(
                  at: coreDir,
                  includingPropertiesForKeys: [.isRegularFileKey],
                  options: [.skipsHiddenFiles]
              )
        else {
            return []
        }
        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"
        var out: [(String, URL)] = []
        for case let fileURL as URL in enumerator {
            let path = fileURL.path
            if path.contains("/Generated/") || path.contains("/Vendor/")
                || path.contains("/.build/") || path.contains("/DerivedData/") {
                continue
            }
            guard fileURL.pathExtension == "swift" else { continue }
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            out.append((rel, fileURL))
        }
        return out.sorted { $0.0 < $1.0 }
    }

    /// Gate 1 (Import & Symbol Gate): `AAClientCore` must stay free of iOS app frameworks
    /// (`UIKit`, `SwiftUI`, `Network`, `StoreKit`, `Security`) and implicit Foundation singletons.
    /// Exemptions are strictly file-level (NEVER directory-wide `Services/` or `Mesh/` exemptions)
    /// and every shrinking Wave B allowlist entry is checked for freshness so lists strictly shrink.
    @Test("Gate 1: AAClientCore platform import and symbol isolation holds")
    func coreImportAndSymbolIsolationGateHolds() throws {
        let root = Self.iosProjectRoot()
        let coreFiles = Self.collectAAClientCoreSwiftFiles(root: root)
        #expect(coreFiles.count > 40, "Expected > 40 AAClientCore Swift files, found \(coreFiles.count)")

        // Permanent Layer 2 HTTP driver file.
        let httpDriverAllowlist: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Services/HttpService.swift",
        ]
        // Wave B shrinking allowlist: crypto primitives awaiting cross-platform CryptoService decision.
        let waveBCryptoKitAllowlist: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/LAN/LanCrypto.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Mesh/AttachmentTransfer.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Push/NotificationEventDedup.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Security/SASPairing.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Telemetry/TelemetryReporter.swift",
        ]
        // Wave B shrinking allowlist: Apple image transcoding & vector icon rasterization.
        let waveBGraphicsAllowlist: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Composer/ImageCompatibility.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Push/NotificationAgentMarks.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Push/NotificationIconRenderer.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Push/SVGPathParser.swift",
        ]

        // Zero-tolerance bans across all of `AAClientCore`.
        let hardBannedImports = try NSRegularExpression(
            pattern: #"(?m)^\s*import\s+(?:UIKit|SwiftUI|Network|StoreKit|Security|UserNotifications)\b"#
        )
        let hardBannedSymbols = try NSRegularExpression(
            pattern: #"\b(?:SecRandomCopyBytes|AppTransaction|UserDefaults|UNUserNotificationCenter|FileManager)\b"#
        )
        let urlSessionRegex = try NSRegularExpression(
            pattern: #"\bURLSession(?:Configuration|TaskDelegate|DataTask|UploadTask)?\b"#
        )
        let cryptoKitImportRegex = try NSRegularExpression(pattern: #"(?m)^\s*import\s+CryptoKit\b"#)
        let graphicsImportRegex = try NSRegularExpression(
            pattern: #"(?m)^\s*import\s+(?:CoreGraphics|ImageIO|UniformTypeIdentifiers)\b"#
        )

        func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
            let ns = text as NSString
            return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }

        var violations: [String] = []
        var matchedHttp: Set<String> = []
        var matchedCryptoKit: Set<String> = []
        var matchedGraphics: Set<String> = []

        for (rel, url) in coreFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if matches(hardBannedImports, in: stripped) {
                violations.append("\(rel): forbidden platform framework import (UIKit/SwiftUI/Network/StoreKit/Security/UserNotifications) inside AAClientCore")
            }
            if matches(hardBannedSymbols, in: stripped) {
                violations.append("\(rel): forbidden platform symbol (SecRandomCopyBytes/AppTransaction/UserDefaults/UNUserNotificationCenter/FileManager) inside AAClientCore")
            }
            if matches(urlSessionRegex, in: stripped) {
                matchedHttp.insert(rel)
                if !httpDriverAllowlist.contains(rel) {
                    violations.append("\(rel): forbidden URLSession usage inside AAClientCore — inject HttpService")
                }
            }
            if matches(cryptoKitImportRegex, in: stripped) {
                matchedCryptoKit.insert(rel)
                if !waveBCryptoKitAllowlist.contains(rel) {
                    violations.append("\(rel): forbidden CryptoKit import inside AAClientCore")
                }
            }
            if matches(graphicsImportRegex, in: stripped) {
                matchedGraphics.insert(rel)
                if !waveBGraphicsAllowlist.contains(rel) {
                    violations.append("\(rel): forbidden CoreGraphics/ImageIO/UniformTypeIdentifiers import inside AAClientCore")
                }
            }
        }

        for stale in httpDriverAllowlist.subtracting(matchedHttp) {
            violations.append("\(stale): stale URLSession allowlist entry — remove from allowlist")
        }
        for stale in waveBCryptoKitAllowlist.subtracting(matchedCryptoKit) {
            violations.append("\(stale): stale CryptoKit allowlist entry — remove from allowlist")
        }
        for stale in waveBGraphicsAllowlist.subtracting(matchedGraphics) {
            violations.append("\(stale): stale graphics allowlist entry — remove from allowlist")
        }

        #expect(
            violations.isEmpty,
            "iOS Gate 1 (Core Import & Symbol Isolation) violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    /// Gate 2 (Default-Constructor Bypass Gate): `AAClientCore` business files must NEVER
    /// instantiate default HTTP transports, system clocks, `Date()`, `ContinuousClock`,
    /// `ProcessInfo.processInfo`, or platform singletons implicitly.
    @Test("Gate 2: AAClientCore default-constructor and singleton bypass gate holds")
    func coreDefaultConstructorBypassGateHolds() throws {
        let root = Self.iosProjectRoot()
        let coreFiles = Self.collectAAClientCoreSwiftFiles(root: root)
        #expect(coreFiles.count > 40, "Expected > 40 AAClientCore Swift files, found \(coreFiles.count)")

        let httpDriverFiles: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Services/HttpService.swift",
        ]
        let clockDriverFiles: Set<String> = [
            "Packages/AAClientCore/Sources/AAClientCore/Services/ClockService.swift",
        ]

        let forbiddenHttpBypass = try NSRegularExpression(
            pattern: #"\b(?:URLSession\.shared|URLSession\s*\(|URLSessionHttpService\s*\(|URLSessionHttpService\.(?:directLan|ephemeralAnonymous)|URLSessionLanHTTPTransport|EphemeralTelemetryHTTPTransport)\b"#
        )
        let forbiddenClockBypass = try NSRegularExpression(
            pattern: #"\b(?:SystemClockService\s*\(|Date\s*\(\)|Date\.init\b|Date\.now\b|ContinuousClock\b|DispatchTime\.now\b)"#
        )
        let forbiddenProcessInfo = try NSRegularExpression(pattern: #"\bProcessInfo\.processInfo\b"#)
        let forbiddenFileManagerDefault = try NSRegularExpression(pattern: #"\bFileManager\.default\b"#)
        let forbiddenSingletons = try NSRegularExpression(
            pattern: #"\b(?:UserDefaults\.standard|AppTransaction\.shared|UNUserNotificationCenter\.current)\b"#
        )

        func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
            let ns = text as NSString
            return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }

        var violations: [String] = []
        var observedHttpDriver = false
        var observedClockDriver = false

        for (rel, url) in coreFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if httpDriverFiles.contains(rel) && stripped.contains("class URLSessionHttpService") {
                observedHttpDriver = true
            }
            if clockDriverFiles.contains(rel) && stripped.contains("class SystemClockService") {
                observedClockDriver = true
            }
            if !httpDriverFiles.contains(rel) && matches(forbiddenHttpBypass, in: stripped) {
                violations.append("\(rel): forbidden URLSession/URLSessionHttpService default bypass — inject HttpService")
            }
            if !clockDriverFiles.contains(rel) && matches(forbiddenClockBypass, in: stripped) {
                violations.append("\(rel): forbidden SystemClockService/Date()/Date.init/ContinuousClock default bypass — inject ClockService")
            }
            if matches(forbiddenProcessInfo, in: stripped) {
                violations.append("\(rel): forbidden ProcessInfo.processInfo in AAClientCore — inject env/OS version from platform root")
            }
            if matches(forbiddenFileManagerDefault, in: stripped) {
                violations.append("\(rel): forbidden FileManager.default in AAClientCore — inject storage abstraction")
            }
            if matches(forbiddenSingletons, in: stripped) {
                violations.append("\(rel): forbidden platform singleton (UserDefaults.standard/AppTransaction.shared/UNUserNotificationCenter.current) in AAClientCore")
            }
        }

        #expect(observedHttpDriver, "Guard must observe URLSessionHttpService in Services/HttpService.swift (non-vacuous check)")
        #expect(observedClockDriver, "Guard must observe SystemClockService in Services/ClockService.swift (non-vacuous check)")
        #expect(
            violations.isEmpty,
            "iOS Gate 2 (Default-Constructor Bypass Gate) violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    private struct ManagedTaskPrimitiveEntry {
        let file: String
        let symbol: String
        let ownerScope: String
        let cancelMechanism: String
        let reason: String
    }

    /// Gate 4 (Unmanaged-Task Gate): `AAClientCore` business files must NEVER spawn raw
    /// unstructured `Task { ... }`, `Task(...)`, `Task.detached`, `Task<...> { ... }`,
    /// `DispatchQueue.global`, `Timer.scheduledTimer`, or `DispatchSource.makeTimerSource`
    /// outside `Scope.swift`.
    ///
    /// Rules:
    /// - Free-text source comments (e.g. `// unmanaged-task-allow`) are NEVER parsed as exemptions.
    /// - Only the explicit structured registry in this ratchet test is permitted, with mandatory
    ///   freshness verification and explicit `Scope` binding for any non-`Scope.swift` entry.
    @Test("Gate 4: AAClientCore unmanaged-task lifecycle gate holds")
    func coreUnmanagedTaskLifecycleGateHolds() throws {
        let root = Self.iosProjectRoot()
        let coreFiles = Self.collectAAClientCoreSwiftFiles(root: root)
        #expect(coreFiles.count > 40, "Expected > 40 AAClientCore Swift files, found \(coreFiles.count)")

        // Structured registry: 0 business entries allowed; only Cordis-Lite `Scope.swift` itself
        // owns the underlying Swift `Task` creation primitives.
        let managedTaskPrimitiveRegistry: [ManagedTaskPrimitiveEntry] = [
            ManagedTaskPrimitiveEntry(
                file: "Packages/AAClientCore/Sources/AAClientCore/Scope/Scope.swift",
                symbol: "Scope.launch / launchValue / launchThrowing / runCancellable / scheduleCleanup / disposeAsync",
                ownerScope: "Scope (root & forked tree)",
                cancelMechanism: "Scope.dispose() / Scope.disposeAsync() cancels tracked ManagedTaskHandle entries and fires onAbort",
                reason: "Authoritative Cordis-Lite lifecycle kernel owning all core Task creation primitives"
            ),
        ]
        let registryByFile = Dictionary(uniqueKeysWithValues: managedTaskPrimitiveRegistry.map { ($0.file, $0) })

        // Matches raw Task creation (`Task {`, `Task(priority:...)`, `Task.detached`, `Task<T, E> {`,
        // `Swift.Task {`, `Swift.Task.detached`, `Swift.Task<T, E>(...)`) while excluding return-type
        // annotations (`-> Task<Void, Never> {`) below.
        let rawTaskCreationRegex = try NSRegularExpression(
            pattern: #"(?:(?<![.\w])|\bSwift\.)Task(?:\s*\.detached\b|\s*(?:<[^>\n]+>)?\s*(?:\{|\())"#
        )
        let forbiddenTimerQueueRegex = try NSRegularExpression(
            pattern: #"\b(?:DispatchQueue\.global\b|Timer\.scheduledTimer\b|DispatchSource\.makeTimerSource\b)"#
        )

        func hasForbiddenTaskOrTimer(in stripped: String) -> Bool {
            let ns = stripped as NSString
            let fullRange = NSRange(location: 0, length: ns.length)
            if forbiddenTimerQueueRegex.firstMatch(in: stripped, range: fullRange) != nil {
                return true
            }
            for match in rawTaskCreationRegex.matches(in: stripped, range: fullRange) {
                // Skip function return type annotations like `func load(...) -> Task<Void, Never> {`
                // where the immediately preceding non-whitespace token is `->`.
                var idx = match.range.location - 1
                while idx >= 0 {
                    let ch = ns.character(at: idx)
                    if ch == 32 || ch == 9 || ch == 10 || ch == 13 { // whitespace
                        idx -= 1
                    } else {
                        break
                    }
                }
                if idx >= 1 && ns.character(at: idx) == 62 && ns.character(at: idx - 1) == 45 { // "->"
                    continue
                }
                return true
            }
            return false
        }

        var violations: [String] = []
        var matchedRegistryFiles: Set<String> = []

        for (rel, url) in coreFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if hasForbiddenTaskOrTimer(in: stripped) {
                if let entry = registryByFile[rel] {
                    matchedRegistryFiles.insert(rel)
                    if rel != "Packages/AAClientCore/Sources/AAClientCore/Scope/Scope.swift"
                        && !stripped.contains("Scope")
                    {
                        violations.append("\(rel): allowlisted managed task primitive (\(entry.symbol)) must explicitly reference Scope")
                    }
                } else {
                    violations.append(
                        "\(rel): forbidden unmanaged Task/Task.detached/DispatchQueue.global/Timer inside AAClientCore — launch through injected ownerScope: Scope"
                    )
                }
            }
        }

        for entry in managedTaskPrimitiveRegistry where !matchedRegistryFiles.contains(entry.file) {
            violations.append("\(entry.file): stale Gate 4 registry entry (\(entry.symbol)) — remove from registry")
        }

        #expect(
            matchedRegistryFiles.contains("Packages/AAClientCore/Sources/AAClientCore/Scope/Scope.swift"),
            "Gate 4 must observe Scope.swift (non-vacuous check)"
        )
        #expect(hasForbiddenTaskOrTimer(in: "Swift.Task { print(1) }"), "Gate 4 must catch Swift.Task {")
        #expect(hasForbiddenTaskOrTimer(in: "Swift.Task.detached { print(1) }"), "Gate 4 must catch Swift.Task.detached")
        #expect(hasForbiddenTaskOrTimer(in: "Swift.Task<Void, Never> { print(1) }"), "Gate 4 must catch Swift.Task<")
        #expect(!hasForbiddenTaskOrTimer(in: "func foo() -> Swift.Task<Void, Never> { fatalError() }"), "Gate 4 must allow return type annotations")
        #expect(
            violations.isEmpty,
            "iOS Gate 4 (AAClientCore Unmanaged-Task Lifecycle Gate) violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    /// Wave A Boundary Gate: `AgentsAnywhere/App/AppShellAssembly.swift`, `AgentsAnywhere/Stores/**`,
    /// `AgentsAnywhere/Views/**`, and all non-driver app files must NEVER import `Network` or touch
    /// `NWPathMonitor`, `NWBrowser`, or `LanBonjourBrowser` directly — route through Layer 2
    /// `AppRuntimeService` & `LanDiscoveryService`.
    @Test("Wave A: iOS AppRuntimeService & LanDiscoveryService boundary holds")
    func appRuntimeAndLanDiscoveryBoundaryHolds() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let appDir = root.appendingPathComponent("AgentsAnywhere")
        guard fm.fileExists(atPath: appDir.path),
              let enumerator = fm.enumerator(
                  at: appDir,
                  includingPropertiesForKeys: [.isRegularFileKey],
                  options: [.skipsHiddenFiles]
              )
        else {
            Issue.record("Missing AgentsAnywhere directory at \(appDir.path)")
            return
        }
        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"
        var appFiles: [(rel: String, url: URL)] = []
        for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            appFiles.append((rel, fileURL))
        }
        appFiles.sort { $0.rel < $1.rel }
        #expect(appFiles.count > 25, "Expected > 25 AgentsAnywhere Swift files, found \(appFiles.count)")

        let allowedNetworkImportFiles: Set<String> = [
            "AgentsAnywhere/App/IOSAppRuntimeService.swift",
            "AgentsAnywhere/LAN/LanBonjourBrowser.swift",
        ]
        let allowedPathMonitorFiles: Set<String> = [
            "AgentsAnywhere/App/IOSAppRuntimeService.swift",
        ]
        let allowedNWBrowserFiles: Set<String> = [
            "AgentsAnywhere/LAN/LanBonjourBrowser.swift",
        ]
        let allowedBonjourBrowserFiles: Set<String> = [
            "AgentsAnywhere/LAN/LanBonjourBrowser.swift",
            "AgentsAnywhere/LAN/IOSLanDiscoveryService.swift",
        ]

        let importNetworkRegex = try NSRegularExpression(pattern: #"(?m)^\s*import\s+Network\b"#)
        let pathMonitorRegex = try NSRegularExpression(pattern: #"\bNWPathMonitor\b"#)
        let nwBrowserRegex = try NSRegularExpression(pattern: #"\bNWBrowser\b"#)
        let bonjourBrowserRegex = try NSRegularExpression(pattern: #"\bLanBonjourBrowser\b"#)
        let forbiddenRuntimeDowncastRegex = try NSRegularExpression(
            pattern: #"\b(?:as[?!]|is)\s+IOSAppRuntimeService\b"#
        )

        func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
            let ns = text as NSString
            return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }

        var violations: [String] = []
        var matchedNetworkImports: Set<String> = []
        var matchedPathMonitors: Set<String> = []
        var matchedNWBrowsers: Set<String> = []
        var matchedBonjourBrowsers: Set<String> = []
        var observedSheetDiscoveryUsage = false
        var observedAppModelRuntimeBinding = false
        var observedLifecycleReportingProtocol = false

        for (rel, url) in appFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if rel == "AgentsAnywhere/Views/LanConnectSheet.swift" &&
                stripped.contains("PeripheralKeys.lanDiscovery")
            {
                observedSheetDiscoveryUsage = true
            }
            if rel == "AgentsAnywhere/Stores/WorkspaceStore.swift" {
                if stripped.contains("bindAppRuntimeTransitions") {
                    observedAppModelRuntimeBinding = true
                }
                if stripped.contains("AppRuntimeLifecycleReporting") {
                    observedLifecycleReportingProtocol = true
                }
            }
            if (rel == "AgentsAnywhere/App/AppShellAssembly.swift" || rel.hasPrefix("AgentsAnywhere/Stores/"))
                && matches(forbiddenRuntimeDowncastRegex, in: stripped)
            {
                violations.append(
                    "\(rel): forbidden downcast to concrete IOSAppRuntimeService — use neutral AppRuntimeLifecycleReporting protocol"
                )
            }
            if matches(importNetworkRegex, in: stripped) {
                matchedNetworkImports.insert(rel)
                if !allowedNetworkImportFiles.contains(rel) {
                    violations.append("\(rel): forbidden `import Network` outside runtime/discovery drivers")
                }
            }
            if matches(pathMonitorRegex, in: stripped) {
                matchedPathMonitors.insert(rel)
                if !allowedPathMonitorFiles.contains(rel) {
                    violations.append("\(rel): forbidden direct NWPathMonitor — route via PeripheralKeys.appRuntime")
                }
            }
            if matches(nwBrowserRegex, in: stripped) {
                matchedNWBrowsers.insert(rel)
                if !allowedNWBrowserFiles.contains(rel) {
                    violations.append("\(rel): forbidden direct NWBrowser — route via PeripheralKeys.lanDiscovery")
                }
            }
            if matches(bonjourBrowserRegex, in: stripped) {
                matchedBonjourBrowsers.insert(rel)
                if !allowedBonjourBrowserFiles.contains(rel) {
                    violations.append("\(rel): forbidden direct LanBonjourBrowser — resolve PeripheralKeys.lanDiscovery from appScope")
                }
            }
        }

        for stale in allowedNetworkImportFiles.subtracting(matchedNetworkImports) {
            violations.append("\(stale): stale Network import allowlist entry")
        }
        for stale in allowedPathMonitorFiles.subtracting(matchedPathMonitors) {
            violations.append("\(stale): stale NWPathMonitor allowlist entry")
        }
        for stale in allowedNWBrowserFiles.subtracting(matchedNWBrowsers) {
            violations.append("\(stale): stale NWBrowser allowlist entry")
        }
        for stale in allowedBonjourBrowserFiles.subtracting(matchedBonjourBrowsers) {
            violations.append("\(stale): stale LanBonjourBrowser allowlist entry")
        }

        #expect(
            observedSheetDiscoveryUsage,
            "Guard must observe LanConnectSheet.swift consuming PeripheralKeys.lanDiscovery (non-vacuous check)"
        )
        #expect(
            observedAppModelRuntimeBinding,
            "Guard must observe AgentsAnywhere/Stores/WorkspaceStore.swift calling bindAppRuntimeTransitions (non-vacuous check)"
        )
        #expect(
            observedLifecycleReportingProtocol,
            "Guard must observe AgentsAnywhere/Stores/WorkspaceStore.swift using AppRuntimeLifecycleReporting protocol (non-vacuous check)"
        )
        #expect(
            violations.isEmpty,
            "iOS Wave A AppRuntime/LanDiscovery boundary violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    /// Wave B-1 Boundary Gate: `AgentsAnywhere/App/AppShellAssembly.swift` and `AgentsAnywhere/Stores/**`
    /// must never call legacy `LocalCache.forAccount(...)` or `FileSubscriptionUsagePersistence(...)`
    /// bypassing Layer 2 `PeripheralKeys.cacheStorage` / `FileCacheStorageService`.
    @Test("Wave B-1: iOS CacheStorageService app-shell boundary holds")
    func cacheStorageBoundaryHolds() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let appDir = root.appendingPathComponent("AgentsAnywhere")
        guard fm.fileExists(atPath: appDir.path),
              let enumerator = fm.enumerator(
                  at: appDir,
                  includingPropertiesForKeys: [.isRegularFileKey],
                  options: [.skipsHiddenFiles]
              )
        else {
            Issue.record("Missing AgentsAnywhere directory at \(appDir.path)")
            return
        }
        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"

        var appFiles: [(rel: String, url: URL)] = []
        for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            appFiles.append((rel, fileURL))
        }
        appFiles.sort { $0.rel < $1.rel }
        #expect(appFiles.count > 25, "Expected > 25 AgentsAnywhere Swift files, found \(appFiles.count)")

        let forbiddenLegacyCacheRegex = try NSRegularExpression(
            pattern: #"\b(?:LocalCache\.forAccount\s*\(|FileSubscriptionUsagePersistence\s*\()"#
        )

        var violations: [String] = []
        var observedFileCacheDriver = false
        var observedAssemblyMount = false
        var observedShellAccountResourcesEvent = false

        for (rel, url) in appFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if rel == "AgentsAnywhere/Data/FileCacheStorageService.swift" &&
                stripped.contains("final class FileCacheStorageService: CacheStorageService")
            {
                observedFileCacheDriver = true
            }
            if rel == "AgentsAnywhere/App/AppShellAssembly.swift" &&
                stripped.contains("FileCacheStorageService()") &&
                stripped.contains("cacheStorage: activeCacheStorage")
            {
                observedAssemblyMount = true
            }
            let ns = stripped as NSString
            if forbiddenLegacyCacheRegex.firstMatch(in: stripped, range: NSRange(location: 0, length: ns.length)) != nil {
                violations.append(
                    "\(rel): forbidden legacy LocalCache.forAccount/FileSubscriptionUsagePersistence — resolve via AppKernel / PeripheralKeys.cacheStorage"
                )
            }
        }
        let lifecycleCore = Self.stripSwiftComments(
            try String(contentsOf: root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore/Auth/AccountLifecycleEngine.swift"), encoding: .utf8)
        )
        let workspaceStoreCore = Self.stripSwiftComments(
            try String(contentsOf: root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore.swift"), encoding: .utf8)
        )
        let observedCoreAccountResources = lifecycleCore.contains("bindAccountResourcesHandler(")
        observedShellAccountResourcesEvent = workspaceStoreCore.contains("resources.cache")
            && workspaceStoreCore.contains("resources.subscriptionUsagePersistence")

        #expect(observedFileCacheDriver, "Guard must observe AgentsAnywhere/Data/FileCacheStorageService.swift")
        #expect(observedAssemblyMount, "Guard must observe AppShellAssembly.swift mounting FileCacheStorageService")
        #expect(observedCoreAccountResources, "Guard must observe Core AccountLifecycleEngine binding isolated account cache resources")
        #expect(observedShellAccountResourcesEvent, "Guard must observe WorkspaceStore receiving BoundAccountResources from Core")
        #expect(
            violations.isEmpty,
            "iOS Wave B-1 CacheStorageService boundary violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    /// Wave B-2 Boundary Gate: `AgentsAnywhere/App/AppShellAssembly.swift`, `AgentsAnywhere/Stores/**`,
    /// and notification settings views must NEVER import `UserNotifications` or call
    /// `UNUserNotificationCenter` directly, nor downcast to concrete `IOSNotificationService` — route
    /// through Layer 2 `PeripheralKeys.notification`.
    @Test("Wave B-2: iOS NotificationService app-shell boundary holds")
    func notificationServiceBoundaryHolds() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let appDir = root.appendingPathComponent("AgentsAnywhere")
        guard fm.fileExists(atPath: appDir.path),
              let enumerator = fm.enumerator(
                  at: appDir,
                  includingPropertiesForKeys: [.isRegularFileKey],
                  options: [.skipsHiddenFiles]
              )
        else {
            Issue.record("Missing AgentsAnywhere directory at \(appDir.path)")
            return
        }
        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"

        var appFiles: [(rel: String, url: URL)] = []
        for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
            let fullPath = fileURL.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootPrefix)
                ? String(fullPath.dropFirst(rootPrefix.count))
                : fileURL.lastPathComponent
            appFiles.append((rel, fileURL))
        }
        appFiles.sort { $0.rel < $1.rel }
        #expect(appFiles.count > 25, "Expected > 25 AgentsAnywhere Swift files, found \(appFiles.count)")

        let importUserNotificationsRegex = try NSRegularExpression(pattern: #"(?m)^\s*import\s+UserNotifications\b"#)
        let unCenterRegex = try NSRegularExpression(pattern: #"\bUNUserNotificationCenter\b"#)
        let forbiddenConcreteDriverCastRegex = try NSRegularExpression(
            pattern: #"\b(?:as[?!]|is)\s+IOSNotificationService\b"#
        )

        func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
            let ns = text as NSString
            return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }

        let auditedViews: Set<String> = [
            "AgentsAnywhere/Views/NotificationsSettingsPage.swift",
            "AgentsAnywhere/Views/AccountSettingsSheet.swift",
        ]

        var violations: [String] = []
        var observedDriver = false
        var observedAssemblyMount = false
        var observedAssemblyOrStoreFileCount = 0
        var observedAuditedViewCount = 0

        for (rel, url) in appFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if rel == "AgentsAnywhere/App/IOSNotificationService.swift" &&
                stripped.contains("final class IOSNotificationService: NotificationService") &&
                stripped.contains("NotificationDeliveryPipeline.deliverLocal(")
            {
                observedDriver = true
            }
            if rel == "AgentsAnywhere/App/AppShellAssembly.swift" &&
                stripped.contains("IOSNotificationService(") &&
                stripped.contains("AppKernel(drivers:") &&
                stripped.contains("LiveActivitySyncBinding")
            {
                observedAssemblyMount = true
            }
            let isAssemblyOrStoreFile = (rel == "AgentsAnywhere/App/AppShellAssembly.swift") || rel.hasPrefix("AgentsAnywhere/Stores/")
            let isAuditedView = auditedViews.contains(rel)
            if isAssemblyOrStoreFile {
                observedAssemblyOrStoreFileCount += 1
                if stripped.contains("Task {") {
                    violations.append("\(rel): forbidden unmanaged `Task {` — bind notification/lifecycle tasks to appScope.launch / launchMainActor")
                }
            }
            if isAuditedView { observedAuditedViewCount += 1 }

            if isAssemblyOrStoreFile || isAuditedView {
                if matches(importUserNotificationsRegex, in: stripped) {
                    violations.append("\(rel): forbidden `import UserNotifications` — route via PeripheralKeys.notification")
                }
                if matches(unCenterRegex, in: stripped) {
                    violations.append("\(rel): forbidden direct UNUserNotificationCenter — route via PeripheralKeys.notification")
                }
            }
            if matches(forbiddenConcreteDriverCastRegex, in: stripped) {
                violations.append("\(rel): forbidden downcast to concrete IOSNotificationService — use NotificationService / PushTokenPublishing / LiveActivitySyncBinding")
            }
        }
        let notifEngineText = Self.stripSwiftComments(
            try String(contentsOf: root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore/Push/NotificationPolicyEngine.swift"), encoding: .utf8)
        )
        let accountEngineText = Self.stripSwiftComments(
            try String(contentsOf: root.appendingPathComponent("Packages/AAClientCore/Sources/AAClientCore/Auth/AccountLifecycleEngine.swift"), encoding: .utf8)
        )
        let observedCoreNotificationUsage = notifEngineText.contains("notificationService.watchPushToken(")
            && notifEngineText.contains("notificationService.deliverLocal(")
            && notifEngineText.contains("notificationService.syncLiveActivity(")
            && notifEngineText.contains("notificationService.dismissLiveActivity(")
            && accountEngineText.contains("notificationService.setBadgeCount(0)")

        #expect(observedDriver, "Guard must observe AgentsAnywhere/App/IOSNotificationService.swift")
        #expect(observedAssemblyMount, "Guard must observe AppShellAssembly.swift mounting IOSNotificationService and LiveActivitySyncBinding")
        #expect(observedCoreNotificationUsage, "Guard must observe Core NotificationPolicyEngine & AccountLifecycleEngine routing via NotificationService")
        #expect(observedAssemblyOrStoreFileCount >= 5, "Guard must observe AppShellAssembly.swift + 4 AgentsAnywhere/Stores/*.swift files (non-vacuous check)")
        #expect(observedAuditedViewCount == auditedViews.count, "Guard must observe audited notification settings views")
        #expect(
            violations.isEmpty,
            "iOS Wave B-2 NotificationService boundary violated:\n\(violations.joined(separator: "\n"))"
        )
    }

    /// Gate 5 (AppKernel Assembly & Permanent `AppModel` Retirement Gate — Wave C-4b-1):
    /// - `Packages/AAClientCore/Sources/AAClientCore/Kernel/AppKernel.swift` MUST exist in
    ///   `AAClientCore` and be the SOLE production owner calling `mountPeripheralServices(...)`
    ///   and `mountCoreDomainServices(...)`.
    /// - `AgentsAnywhere/**` app shell files MUST NEVER directly instantiate Core services/engines.
    /// - `AgentsAnywhere/App/AppModel.swift` and all 7 `AppModel+*.swift` extensions MUST NOT EXIST,
    ///   and no production Swift file may declare or reference `AppModel`.
    /// - `AgentsAnywhere/App/AppShellAssembly.swift` MUST exist, construct `AppKernel(drivers:)`,
    ///   MUST NOT be `@Observable`, and MUST remain ≤ 240 lines.
    /// - All 4 Core UI Store files (+ 2 extensions) remain ≤ 500 lines and all 4 Shell Store
    ///   extensions remain ≤ 400 lines.
    @Test("Gate 5: iOS AppKernel assembly boundary, permanent AppModel retirement, and thin store ratchets hold")
    func appKernelAssemblyBoundaryHolds() throws {
        let root = Self.iosProjectRoot()
        let fm = FileManager.default
        let kernelRel = "Packages/AAClientCore/Sources/AAClientCore/Kernel/AppKernel.swift"
        let snapshotHubRel = "Packages/AAClientCore/Sources/AAClientCore/Scope/ScopedSnapshotHub.swift"
        let lanEngineRel = "Packages/AAClientCore/Sources/AAClientCore/Topology/LanTopologyEngine.swift"
        let workspaceEngineRel = "Packages/AAClientCore/Sources/AAClientCore/Sync/WorkspaceSyncEngine.swift"
        let accountLifecycleEngineRel = "Packages/AAClientCore/Sources/AAClientCore/Auth/AccountLifecycleEngine.swift"
        let notificationEngineRel = "Packages/AAClientCore/Sources/AAClientCore/Push/NotificationPolicyEngine.swift"
        let assemblyRel = "AgentsAnywhere/App/AppShellAssembly.swift"
        let requiredCoreStores = [
            "Packages/AAClientCore/Sources/AAClientCore/Stores/NavigationStore.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Stores/SettingsStore.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Stores/ConversationStore.swift",
        ]
        let requiredCoreStoreExtensions = [
            "Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore+LanActions.swift",
            "Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore+DeviceTrust.swift",
        ]
        let requiredShellStores = [
            "AgentsAnywhere/Stores/NavigationStore.swift",
            "AgentsAnywhere/Stores/WorkspaceStore.swift",
            "AgentsAnywhere/Stores/SettingsStore.swift",
            "AgentsAnywhere/Stores/ConversationStore.swift",
        ]
        let retiredAppModelFiles = [
            "AgentsAnywhere/App/AppModel.swift",
            "AgentsAnywhere/App/AppModel+AccountLifecycle.swift",
            "AgentsAnywhere/App/AppModel+Notifications.swift",
            "AgentsAnywhere/App/AppModel+LAN.swift",
            "AgentsAnywhere/App/AppModel+ScopedSync.swift",
            "AgentsAnywhere/App/AppModel+WorkspaceMutations.swift",
            "AgentsAnywhere/App/AppModel+Runtime.swift",
            "AgentsAnywhere/App/AppModel+Telemetry.swift",
        ]
        let kernelURL = root.appendingPathComponent(kernelRel)
        let snapshotHubURL = root.appendingPathComponent(snapshotHubRel)
        let lanEngineURL = root.appendingPathComponent(lanEngineRel)
        let workspaceEngineURL = root.appendingPathComponent(workspaceEngineRel)
        let accountLifecycleEngineURL = root.appendingPathComponent(accountLifecycleEngineRel)
        let notificationEngineURL = root.appendingPathComponent(notificationEngineRel)
        let assemblyURL = root.appendingPathComponent(assemblyRel)
        #expect(fm.fileExists(atPath: kernelURL.path), "Gate 5 requires pure Core AppKernel at \(kernelRel)")
        #expect(fm.fileExists(atPath: snapshotHubURL.path), "Gate 5 (Wave C-3a) requires shared Layer 1 ScopedSnapshotHub at \(snapshotHubRel)")
        #expect(fm.fileExists(atPath: lanEngineURL.path), "Gate 5 (Wave C-2) requires pure Core LanTopologyEngine at \(lanEngineRel)")
        #expect(fm.fileExists(atPath: workspaceEngineURL.path), "Gate 5 (Wave C-3a) requires pure Core WorkspaceSyncEngine at \(workspaceEngineRel)")
        #expect(fm.fileExists(atPath: accountLifecycleEngineURL.path), "Gate 5 (Wave C-3b) requires pure Core AccountLifecycleEngine at \(accountLifecycleEngineRel)")
        #expect(fm.fileExists(atPath: notificationEngineURL.path), "Gate 5 (Wave C-3b) requires pure Core NotificationPolicyEngine at \(notificationEngineRel)")
        #expect(fm.fileExists(atPath: assemblyURL.path), "Gate 5 (Wave C-4b-1) requires minimal composition root at \(assemblyRel)")
        for storeRel in requiredCoreStores + requiredCoreStoreExtensions {
            let storeURL = root.appendingPathComponent(storeRel)
            #expect(fm.fileExists(atPath: storeURL.path), "Gate 5 (Wave C-4b-1) requires thin Core UI Store at \(storeRel)")
            let storeLines = try String(contentsOf: storeURL, encoding: .utf8)
                .split(separator: "\n", omittingEmptySubsequences: false).count
            #expect(
                storeLines <= 500,
                "Gate 5 (Wave C-4b-1): \(storeRel) (\(storeLines) lines) exceeds thin Core UI Store ceiling of 500"
            )
        }
        for storeRel in requiredShellStores {
            let storeURL = root.appendingPathComponent(storeRel)
            #expect(fm.fileExists(atPath: storeURL.path), "Gate 5 (Wave C-4b-1) requires thin Shell Store extension at \(storeRel)")
            let storeLines = try String(contentsOf: storeURL, encoding: .utf8)
                .split(separator: "\n", omittingEmptySubsequences: false).count
            #expect(
                storeLines <= 400,
                "Gate 5 (Wave C-4b-1): \(storeRel) (\(storeLines) lines) exceeds thin Shell Store extension ceiling of 400"
            )
        }
        for retiredRel in retiredAppModelFiles {
            #expect(
                !fm.fileExists(atPath: root.appendingPathComponent(retiredRel).path),
                "Gate 5 (Wave C-4b-1): permanently retired AppModel file must not reappear: \(retiredRel)"
            )
        }

        let scanRoots = [
            "AgentsAnywhere",
            "Packages/AAClientCore/Sources",
            "LiveActivityExtension",
            "NotificationServiceExtension",
        ].map { root.appendingPathComponent($0) }

        let rootPrefix = root.standardizedFileURL.path.hasSuffix("/")
            ? root.standardizedFileURL.path
            : root.standardizedFileURL.path + "/"

        var allProdFiles: [(rel: String, url: URL)] = []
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
                guard fileURL.pathExtension == "swift" else { continue }
                let fullPath = fileURL.standardizedFileURL.path
                let rel = fullPath.hasPrefix(rootPrefix)
                    ? String(fullPath.dropFirst(rootPrefix.count))
                    : fileURL.lastPathComponent
                allProdFiles.append((rel, fileURL))
            }
        }
        allProdFiles.sort { $0.rel < $1.rel }
        #expect(allProdFiles.count > 50, "Expected > 50 Swift production files, found \(allProdFiles.count)")

        let mountCallRegex = try NSRegularExpression(
            pattern: #"\b(?:mountPeripheralServices|mountCoreDomainServices)\s*\("#
        )
        let mountDeclRegex = try NSRegularExpression(
            pattern: #"\bfunc\s+(?:mountPeripheralServices|mountCoreDomainServices)\s*\("#
        )
        let forbiddenShellDomainInstantiationRegex = try NSRegularExpression(
            pattern: #"\b(?:mountPeripheralServices|mountCoreDomainServices|AccountSessionService|DeviceTopologyService|LanTopologyEngine|WorkspaceSyncEngine|AccountLifecycleEngine|NotificationPolicyEngine|PushCoordinator|WorkspaceSyncService|ConversationSyncService|SessionMerger|DeviceProjectsStore)\s*\("#
        )
        let forbiddenShellLanCalcRegex = try NSRegularExpression(
            pattern: #"\bfunc\s+(?:computeReconciledRelayedPeers|rebuildUnifiedDevicesList)\s*\("#
        )
        let forbiddenDuplicateHubDeclRegex = try NSRegularExpression(
            pattern: #"\b(?:class|struct|actor)\s+ScopedTopologyWatcherHub\b"#
        )
        let forbiddenMainThreadShortCircuitRegex = try NSRegularExpression(
            pattern: #"\bguard\s+Thread\.isMainThread\b"#
        )
        let forbiddenAppModelDeclRegex = try NSRegularExpression(
            pattern: #"\b(?:class|struct|actor|enum|typealias)\s+AppModel\b"#
        )
        let forbiddenAppModelIdentRegex = try NSRegularExpression(
            pattern: #"\bAppModel\b"#
        )
        let forbiddenAssemblyObservableRegex = try NSRegularExpression(
            pattern: #"@Observable\b"#
        )
        let forbiddenAssemblyUnsafeConcurrencyRegex = try NSRegularExpression(
            pattern: #"\b(?:nonisolated\s*\(\s*unsafe\s*\)|MainActor\.assumeIsolated\b)"#
        )
        let forbiddenStoreHttpAuthRegex = try NSRegularExpression(
            pattern: #"\b(?:ControlHTTPClient\s*\(|validAccessToken\s*\(|ControlHTTPError\b)"#
        )

        func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
            let ns = text as NSString
            return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
        }

        var violations: [String] = []
        var observedKernelPeripheralsMount = false
        var observedKernelDomainsMount = false
        var observedKernelLanTopologyMount = false
        var observedKernelWorkspaceSyncEngineMount = false
        var observedKernelAccountLifecycleMount = false
        var observedKernelNotificationEngineMount = false
        var observedLanUsesSnapshotHub = false
        var observedWorkspaceUsesSnapshotHub = false
        var observedAccountLifecycleUsesSnapshotHub = false
        var observedNotificationUsesSnapshotHub = false
        var observedAssemblyKernelConstruction = false
        var observedLanTopologyWatch = false
        var observedWorkspaceSyncWatch = false
        var observedAccountLifecycleWatch = false
        var observedNotificationPolicyWatch = false
        var observedSettingsConfigWatchGroup = false
        var observedAuditedStoreFileCount = 0
        var observedAuditedAppMainThreadFiles = 0

        for (rel, url) in allProdFiles {
            let stripped = Self.stripSwiftComments(try String(contentsOf: url, encoding: .utf8))
            if matches(forbiddenAppModelDeclRegex, in: stripped) {
                violations.append(
                    "\(rel): forbidden AppModel type declaration — AppModel is permanently retired (use AppKernel + thin UI Stores)"
                )
            } else if matches(forbiddenAppModelIdentRegex, in: stripped) {
                violations.append(
                    "\(rel): forbidden AppModel reference in production code — inject AppKernel or thin UI Stores instead"
                )
            }
            if rel == kernelRel {
                if stripped.contains("mountPeripheralServices(") { observedKernelPeripheralsMount = true }
                if stripped.contains("mountCoreDomainServices(") { observedKernelDomainsMount = true }
                if stripped.contains("public let lanTopology: LanTopologyEngine") && stripped.contains("LanTopologyEngine(") {
                    observedKernelLanTopologyMount = true
                }
                if stripped.contains("public let workspaceSyncEngine: WorkspaceSyncEngine") && stripped.contains("WorkspaceSyncEngine(") {
                    observedKernelWorkspaceSyncEngineMount = true
                }
                if stripped.contains("public let accountLifecycle: AccountLifecycleEngine") && stripped.contains("AccountLifecycleEngine(") {
                    observedKernelAccountLifecycleMount = true
                }
                if stripped.contains("public let notificationEngine: NotificationPolicyEngine") && stripped.contains("NotificationPolicyEngine(") {
                    observedKernelNotificationEngineMount = true
                }
                continue
            }
            if rel == lanEngineRel && stripped.contains("ScopedSnapshotHub<") { observedLanUsesSnapshotHub = true }
            if rel == workspaceEngineRel && stripped.contains("ScopedSnapshotHub<") { observedWorkspaceUsesSnapshotHub = true }
            if rel == accountLifecycleEngineRel && stripped.contains("ScopedSnapshotHub<") { observedAccountLifecycleUsesSnapshotHub = true }
            if rel == notificationEngineRel && stripped.contains("ScopedSnapshotHub<") { observedNotificationUsesSnapshotHub = true }
            if rel == assemblyRel {
                if stripped.contains("AppKernel(drivers:") { observedAssemblyKernelConstruction = true }
                if matches(forbiddenAssemblyObservableRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden `@Observable` on AppShellAssembly — assembly container must stay non-observable so views subscribe only to fine-grained Stores"
                    )
                }
                if matches(forbiddenAssemblyUnsafeConcurrencyRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden `nonisolated(unsafe)` / `MainActor.assumeIsolated` in AppShellAssembly — construct drivers directly on @MainActor"
                    )
                }
            }
            if rel.hasPrefix("Packages/AAClientCore/Sources/AAClientCore/Stores/")
                || rel.hasPrefix("AgentsAnywhere/Stores/")
            {
                observedAuditedStoreFileCount += 1
                if matches(forbiddenStoreHttpAuthRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden direct ControlHTTPClient / validAccessToken / ControlHTTPError in UI Store — sink authenticated REST & auth flows into Core AuthSession"
                    )
                }
            }
            if rel == "Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore.swift" {
                if stripped.contains("kernel.workspaceSyncEngine.watch(") { observedWorkspaceSyncWatch = true }
                if stripped.contains("kernel.lanTopology.watch(") { observedLanTopologyWatch = true }
                if stripped.contains("kernel.accountLifecycle.watch(") { observedAccountLifecycleWatch = true }
            }
            if rel == "Packages/AAClientCore/Sources/AAClientCore/Stores/SettingsStore.swift" {
                if stripped.contains("kernel.notificationEngine.watch(") { observedNotificationPolicyWatch = true }
                if stripped.contains("kernel.localConfig.watchGroup(") { observedSettingsConfigWatchGroup = true }
            }

            let nsStripped = stripped as NSString
            let withoutMountDecls = mountDeclRegex.stringByReplacingMatches(
                in: stripped,
                range: NSRange(location: 0, length: nsStripped.length),
                withTemplate: ""
            )
            if matches(mountCallRegex, in: withoutMountDecls) {
                violations.append(
                    "\(rel): forbidden direct mountPeripheralServices/mountCoreDomainServices call — AppKernel.swift is the sole production assembly root"
                )
            }
            if matches(forbiddenDuplicateHubDeclRegex, in: stripped) {
                violations.append(
                    "\(rel): forbidden duplicate ScopedTopologyWatcherHub — reuse Layer 1 ScopedSnapshotHub"
                )
            }
            if rel.hasPrefix("AgentsAnywhere/") {
                if matches(forbiddenShellDomainInstantiationRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden direct Core domain/engine/store assembly inside iOS app shell — delegate to AppKernel"
                    )
                }
                if matches(forbiddenShellLanCalcRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden shell-side LAN reconciliation/projection (`computeReconciledRelayedPeers`/`rebuildUnifiedDevicesList`) — delegate to AppKernel.lanTopology"
                    )
                }
            }
            if rel.hasPrefix("AgentsAnywhere/")
                || rel.hasPrefix("Packages/AAClientCore/Sources/AAClientCore/Stores/")
            {
                observedAuditedAppMainThreadFiles += 1
                if matches(forbiddenMainThreadShortCircuitRegex, in: stripped) {
                    violations.append(
                        "\(rel): forbidden `guard Thread.isMainThread` short-circuit callback — push state into thread-safe Core setters or hop asynchronously"
                    )
                }
            }
        }

        #expect(
            Self.legacyCeilings["AgentsAnywhere/App/AppModel.swift"] == nil,
            "Gate 5 (Wave C-4b-1): permanently retired AppModel.swift must not appear in legacyCeilings"
        )
        let assemblyLines = try String(contentsOf: assemblyURL, encoding: .utf8)
            .split(separator: "\n", omittingEmptySubsequences: false).count
        if assemblyLines > 240 {
            violations.append("\(assemblyRel): \(assemblyLines) lines exceeds Wave C-4b-1 Gate 5 ceiling of 240")
        }

        #expect(
            observedKernelPeripheralsMount
                && observedKernelDomainsMount
                && observedKernelLanTopologyMount
                && observedKernelWorkspaceSyncEngineMount
                && observedKernelAccountLifecycleMount
                && observedKernelNotificationEngineMount,
            "Gate 5 must observe AppKernel.swift mounting peripherals, core domains, lanTopology, workspaceSyncEngine, accountLifecycle, and notificationEngine (non-vacuous check)"
        )
        #expect(
            observedLanUsesSnapshotHub
                && observedWorkspaceUsesSnapshotHub
                && observedAccountLifecycleUsesSnapshotHub
                && observedNotificationUsesSnapshotHub,
            "Gate 5 (Wave C-3b) must observe all 4 Core engines using shared ScopedSnapshotHub<...> (non-vacuous check)"
        )
        #expect(
            observedAssemblyKernelConstruction,
            "Gate 5 (Wave C-4b-1) must observe AppShellAssembly.swift constructing AppKernel(drivers:) (non-vacuous check)"
        )
        #expect(
            observedLanTopologyWatch
                && observedWorkspaceSyncWatch
                && observedAccountLifecycleWatch
                && observedNotificationPolicyWatch
                && observedSettingsConfigWatchGroup,
            "Gate 5 (Wave C-4b-1) must observe WorkspaceStore & SettingsStore subscribing to all 4 Core engines + localConfig.watchGroup (non-vacuous check)"
        )
        #expect(
            observedAuditedStoreFileCount >= (requiredCoreStores.count + requiredCoreStoreExtensions.count + requiredShellStores.count),
            "Gate 5 must audit all Core & Shell UI Store files for zero direct HTTP/auth logic (non-vacuous check)"
        )
        #expect(
            observedAuditedAppMainThreadFiles > 30,
            "Gate 5 must audit all AgentsAnywhere/ & Core Stores files for zero `guard Thread.isMainThread` short-circuits (non-vacuous check)"
        )
        #expect(
            violations.isEmpty,
            "iOS Gate 5 (AppKernel Assembly & Permanent AppModel Retirement Gate) violated:\n\(violations.joined(separator: "\n"))"
        )
    }
}
