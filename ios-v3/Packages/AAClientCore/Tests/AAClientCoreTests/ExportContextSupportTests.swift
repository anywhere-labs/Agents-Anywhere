import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private struct ExportStopsVectorFile: Decodable {
    struct Vector: Decodable {
        let total_turns: Int
        let stops: [Int]
        let default_stop_index: Int
    }

    let schema_version: Int
    let vectors: [Vector]
}

private func exportContractRepoRoot() -> URL {
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // AAClientCoreTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // AAClientCore
        .deletingLastPathComponent() // Packages
        .deletingLastPathComponent() // ios-v3
        .deletingLastPathComponent() // repo root
}

@Test func exportContextStopVectorsMatchContractSSOT() throws {
    let url = exportContractRepoRoot().appendingPathComponent("contracts/aa-v3/export-context-stops.json")
    let data = try Data(contentsOf: url)
    let file = try JSONDecoder().decode(ExportStopsVectorFile.self, from: data)
    #expect(!file.vectors.isEmpty)

    for vec in file.vectors {
        let stops = ExportContextStops.buildStops(totalTurns: vec.total_turns)
        #expect(stops == vec.stops)
        #expect(stops.count <= 8)
        #expect(ExportContextStops.defaultStopIndex(stops: stops) == vec.default_stop_index)
    }
}

@Test func exportContextUnsupportedErrorClassification() {
    let methodNotFound = MeshCallError(.methodNotFound, "unknown method")
    #expect(ExportContextRPCError.isUnsupportedError(methodNotFound))

    let unimplemented = MeshCallError(ErrorCode("unimplemented"), "unimplemented")
    #expect(ExportContextRPCError.isUnsupportedError(unimplemented))

    let collabForbidden = MeshCallError(
        .permissionDenied,
        "forbidden",
        details: ["reason": .string("collaborator_forbidden")]
    )
    #expect(ExportContextRPCError.isUnsupportedError(collabForbidden))

    let missingSession = MeshCallError(ErrorCode("not_found"), "session not found")
    #expect(!ExportContextRPCError.isUnsupportedError(missingSession))

    let unavailable = MeshCallError(.unavailable, "offline")
    #expect(!ExportContextRPCError.isUnsupportedError(unavailable))
}

@Test func exportContextFiltersDefaultToCompactFilesAndToolCounts() {
    let def = ExportContextFilters.defaultFilters
    #expect(def.isDefault)
    #expect(def.includeMetadata)
    #expect(def.includeUserAttachments)
    #expect(!def.includeThinking)
    #expect(!def.includePlans)
    #expect(!def.includeCompactions)
    #expect(def.includeTools)
    #expect(def.toolDetail == .compact)
    #expect(def.enabledCategories.count == 5)
}
