// Live iOS install-channel detection using StoreKit 2 `AppTransaction.shared`.
// Lives in the platform app target so `AAClientCore` stays 100% free of `import StoreKit`.

import AAClientCore
import Foundation
import StoreKit

extension AppInstallChannel {
    /// Detects the live install channel via StoreKit 2 `AppTransaction.shared` (read-only,
    /// never triggers an Apple ID login prompt).
    nonisolated static func detectCurrentApp() async -> AppInstallChannel {
        #if targetEnvironment(simulator)
        return .direct
        #else
        do {
            let result = try await AppTransaction.shared
            switch result {
            case .verified(let tx), .unverified(let tx, _):
                return fromStoreKitEnvironment(tx.environment.rawValue)
            }
        } catch {
            return .direct
        }
        #endif
    }
}
