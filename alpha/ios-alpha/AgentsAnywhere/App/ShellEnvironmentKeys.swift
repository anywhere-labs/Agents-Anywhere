// SwiftUI `EnvironmentValues` keys for non-`@Observable` Apple platform coordinators
// assembled by `AppShellAssembly` and injected at the `WindowGroup` root.

import AAClientCore
import SwiftUI

private struct AAKernelKey: EnvironmentKey {
    static let defaultValue: AppKernel? = nil
}

private struct AAUpdateCheckerKey: EnvironmentKey {
    static let defaultValue: AppUpdateChecker? = nil
}

private struct AATelemetryKey: EnvironmentKey {
    static let defaultValue: TelemetryReporter? = nil
}

private struct AALiveActivityKey: EnvironmentKey {
    static let defaultValue: LiveActivityCoordinator? = nil
}

extension EnvironmentValues {
    var aaKernel: AppKernel? {
        get { self[AAKernelKey.self] }
        set { self[AAKernelKey.self] = newValue }
    }

    var aaUpdateChecker: AppUpdateChecker? {
        get { self[AAUpdateCheckerKey.self] }
        set { self[AAUpdateCheckerKey.self] = newValue }
    }

    var aaTelemetry: TelemetryReporter? {
        get { self[AATelemetryKey.self] }
        set { self[AATelemetryKey.self] = newValue }
    }

    var aaLiveActivity: LiveActivityCoordinator? {
        get { self[AALiveActivityKey.self] }
        set { self[AALiveActivityKey.self] = newValue }
    }
}
