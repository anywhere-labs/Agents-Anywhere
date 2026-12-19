import Foundation
import MeshCall

public enum ExportContextToolDetail: String, CaseIterable, Sendable, Hashable {
    case compact
    case summary
    case full
}

public enum ExportContextToolCategory: String, CaseIterable, Sendable, Hashable {
    case readSearch = "read_search"
    case edit = "edit"
    case execute = "execute"
    case webOther = "web_other"
    case subagent = "subagent"
}

public struct ExportContextFilters: Sendable, Hashable {
    public var includeMetadata: Bool
    public var includeUserAttachments: Bool
    public var includeThinking: Bool
    public var includePlans: Bool
    public var includeCompactions: Bool
    public var includeTools: Bool
    public var toolDetail: ExportContextToolDetail
    public var maxToolChars: Int
    public var enabledCategories: Set<ExportContextToolCategory>

    public static let defaultFilters = ExportContextFilters(
        includeMetadata: true,
        includeUserAttachments: true,
        includeThinking: false,
        includePlans: false,
        includeCompactions: false,
        includeTools: true,
        toolDetail: .compact,
        maxToolChars: 1500,
        enabledCategories: Set(ExportContextToolCategory.allCases)
    )

    public init(
        includeMetadata: Bool = true,
        includeUserAttachments: Bool = true,
        includeThinking: Bool = false,
        includePlans: Bool = false,
        includeCompactions: Bool = false,
        includeTools: Bool = true,
        toolDetail: ExportContextToolDetail = .compact,
        maxToolChars: Int = 1500,
        enabledCategories: Set<ExportContextToolCategory> = Set(ExportContextToolCategory.allCases)
    ) {
        self.includeMetadata = includeMetadata
        self.includeUserAttachments = includeUserAttachments
        self.includeThinking = includeThinking
        self.includePlans = includePlans
        self.includeCompactions = includeCompactions
        self.includeTools = includeTools
        self.toolDetail = toolDetail
        self.maxToolChars = maxToolChars
        self.enabledCategories = enabledCategories
    }

    public var isDefault: Bool {
        self == Self.defaultFilters
    }

    public func toToolCategories() -> ExportToolCategories {
        ExportToolCategories(
            readSearch: enabledCategories.contains(.readSearch),
            edit: enabledCategories.contains(.edit),
            execute: enabledCategories.contains(.execute),
            webOther: enabledCategories.contains(.webOther),
            subagent: enabledCategories.contains(.subagent)
        )
    }
}

/// Mirrors `contracts/aa-v3/export-context-stops.json` 1:1.
public enum ExportContextStops {
    public static let anchors: [Int] = [1, 2, 3, 5, 8, 10, 15, 20, 30, 40, 50, 80, 100, 150, 200, 300, 500]
    public static let maxInteriorStops = 6
    public static let fullEnumerateThreshold = 6
    public static let minTailGapRatio = 0.15
    public static let minTailGapTurns = 2

    public static func buildStops(totalTurns: Int) -> [Int] {
        let total = max(0, totalTurns)
        if total == 0 { return [] }
        if total == 1 { return [1] }
        if total <= fullEnumerateThreshold {
            return Array(1...total)
        }
        let minTailGap = max(minTailGapTurns, Int((Double(total) * minTailGapRatio).rounded()))
        let interior = anchors.filter { $0 > 1 && $0 < total && (total - $0) >= minTailGap }
        if interior.count <= maxInteriorStops {
            return [1] + interior + [total]
        }
        var picked: [Int] = []
        let denom = Double(maxInteriorStops - 1)
        for i in 0..<maxInteriorStops {
            let idx = Int((Double(i * (interior.count - 1)) / denom).rounded())
            let val = interior[idx]
            if picked.last != val {
                picked.append(val)
            }
        }
        return [1] + picked + [total]
    }

    public static func defaultStopIndex(stops: [Int]) -> Int {
        guard stops.count > 1 else { return 0 }
        return stops.count / 2
    }

    public static func closestStopIndex(stops: [Int], value: Int) -> Int {
        guard !stops.isEmpty else { return 0 }
        var bestIdx = 0
        var bestDist = abs(stops[0] - value)
        for i in 1..<stops.count {
            let dist = abs(stops[i] - value)
            if dist < bestDist {
                bestDist = dist
                bestIdx = i
            }
        }
        return bestIdx
    }
}

public enum ExportSessionContextCallResult: Sendable, Hashable {
    case supported(ExportSessionContextResponse)
    case unsupported
}

public enum ExportContextRPCError {
    /// True when an error from `aa.v3.Device/export_session_context` indicates an older Connector
    /// that does not implement backend context export (or does not yet allowlist it for collaborators / LAN peers).
    public static func isUnsupportedError(_ error: Error) -> Bool {
        if let lan = error as? LanError {
            return lan.code == .lanScopeForbidden
        }
        guard let mc = error as? MeshCallError else { return false }
        if mc.code == .methodNotFound || mc.code.rawValue == "unimplemented" {
            return true
        }
        if let reason = mc.reason,
           reason == "collaborator_forbidden" || reason == "lan_scope_forbidden" {
            return true
        }
        let msg = mc.message.lowercased()
        if msg.contains("unknown method")
            || msg.contains("unknown unary method")
            || msg.contains("unknown stream method")
            || msg.contains("method not found")
            || msg.contains("unimplemented") {
            return true
        }
        return false
    }
}

extension ExportSessionContextResponse {
    public func toArtifact() -> SessionExportArtifact {
        SessionExportArtifact(
            fileName: fileName,
            content: markdown,
            estimatedTokens: estimatedTokens,
            turnCount: includedTurns
        )
    }
}

extension DeviceTunnelPool {
    /// Export filtered conversation context Markdown directly on the device host (`aa.v3.Device/export_session_context`).
    /// Returns `.unsupported` when talking to older Connectors that do not implement backend export yet.
    public nonisolated func exportSessionContext(
        deviceID: String,
        sessionID: String,
        maxTurns: Int? = nil,
        filters: ExportContextFilters = .defaultFilters
    ) async throws -> ExportSessionContextCallResult {
        do {
            let response = try await withDeviceClient(for: deviceID) { client in
                try await client.exportSessionContext(
                    sessionID: sessionID,
                    maxTurns: maxTurns,
                    includeMetadata: filters.includeMetadata,
                    includeUserAttachments: filters.includeUserAttachments,
                    includeThinking: filters.includeThinking,
                    includePlans: filters.includePlans,
                    includeCompactions: filters.includeCompactions,
                    includeTools: filters.includeTools,
                    toolDetail: filters.toolDetail.rawValue,
                    maxToolChars: filters.maxToolChars,
                    toolCategories: filters.toToolCategories(),
                    options: CallOptions(timeout: .seconds(30))
                )
            }
            return .supported(response)
        } catch {
            if ExportContextRPCError.isUnsupportedError(error) {
                return .unsupported
            }
            throw error
        }
    }
}
